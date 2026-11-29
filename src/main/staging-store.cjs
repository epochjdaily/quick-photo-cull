const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { pathKey } = require('./group-copy.cjs');
const { sameIdentity } = require('./managed-files.cjs');

const emptySnapshot = Object.freeze({ items: [], recovered: false, canUndo: false });

function hasIntents(item) {
  return item.markedDelete || item.favorite !== null || item.targets.length > 0;
}

function orderedTargets(targets) {
  return targets.map(({ shortcut }) => shortcut);
}

function sameTarget(left, right) {
  return left && right && left.outputRoot === right.outputRoot && left.name === right.name;
}

function keyFor(photo) {
  return photo.relativeName ?? photo.name;
}

function sameStagedPhoto(saved, current) {
  const before = saved?.files ?? saved;
  const after = current?.files;
  return Array.isArray(before) && Array.isArray(after) && before.length === after.length && after.every((part) =>
    before.some((entry) => typeof entry?.path === 'string' && pathKey(entry.path) === pathKey(part.path) && sameIdentity(entry.identity, part.identity)));
}

class StagingStore {
  #directory;
  #service;
  #delay;
  #files = new Map();

  constructor(dataDirectory, service, { delay = 200 } = {}) {
    this.#directory = path.join(dataDirectory, 'staging');
    this.#service = service;
    this.#delay = delay;
  }

  async snapshot(folder, refreshIds = false) {
    if (!folder) return emptySnapshot;
    return this.#enqueue(folder, async (state) => {
      if (refreshIds) state.ids = undefined;
      return this.#snapshot(state);
    });
  }

  async recover(folder) {
    return this.#enqueue(folder, async (state) => {
      state.recovered = false;
      return this.#snapshot(state);
    });
  }

  async discard(folder) {
    return this.#enqueue(folder, async (state) => {
      const items = state.items;
      const history = state.history;
      const recovered = state.recovered;
      state.items = new Map();
      state.history = [];
      state.recovered = false;
      try {
        await this.#flush(state);
      } catch (error) {
        state.items = items;
        state.history = history;
        state.recovered = recovered;
        throw error;
      }
      return this.#snapshot(state);
    });
  }

  async mark(folder, request) {
    return this.#enqueue(folder, async (state) => {
      this.#requireRecoveryChoice(state);
      const actions = await this.#actions(request);
      const changes = [];
      for (const { identity } of actions) {
        const previous = state.items.get(identity.relativeName);
        if (previous && !sameStagedPhoto(previous.identity, identity)) {
          throw new Error(`暂存期间源照片已改变：${identity.relativeName}。请先撤销或丢弃旧标记。`);
        }
      }
      for (const { identity, action, target, force } of actions) {
        const key = identity.relativeName;
        state.ids?.set(key, identity.id);
        const before = state.items.get(key);
        const next = before ? { ...before, targets: [...before.targets] } : {
          identity, relativeName: key, markedDelete: false, favorite: null, targets: [],
        };
        if (action === 'delete') next.markedDelete = force ?? !next.markedDelete;
        if (action === 'favorite') {
          const original = Boolean(next.identity.favorite);
          const desired = force || !(next.favorite ?? original);
          next.favorite = desired === original ? null : desired;
        }
        if (action === 'group') {
          const existing = next.targets.findIndex(({ shortcut }) => shortcut === target.shortcut);
          if (existing >= 0) next.targets.splice(existing, 1);
          else next.targets.push(target);
        }
        if (!before && !hasIntents(next)) continue;
        if (before && before.markedDelete === next.markedDelete && before.favorite === next.favorite &&
          before.targets.length === next.targets.length && before.targets.every((entry, index) => entry === next.targets[index])) continue;
        changes.push({ key, before: before ?? null });
        next.updatedAt = Date.now();
        this.#set(state, key, next);
      }
      if (changes.length) {
        state.history.push(changes);
        this.#schedule(state);
      }
      return this.#snapshot(state);
    });
  }

  async undo(folder) {
    return this.#enqueue(folder, async (state) => {
      this.#requireRecoveryChoice(state);
      const changes = state.history.pop();
      if (changes) {
        for (const { key, before } of changes) this.#set(state, key, before);
        this.#schedule(state);
      }
      return this.#snapshot(state);
    });
  }

  async keep(folder) {
    if (!folder) return;
    return this.#enqueue(folder, (state) => this.#flush(state));
  }

  async commit(folder, onProgress = () => {}) {
    return this.#enqueue(folder, async (state) => {
      const entries = [...state.items.values()];
      const result = { removed: [], favorites: [], copies: [], failed: [], warnings: [] };
      if (entries.length) {
        // Preserve the full pending state before touching photos. Save residual state after each asset.
        await this.#flush(state);
        state.recovered = false;
        state.history = [];
      }
      onProgress({ done: 0, total: entries.length });
      for (const [index, original] of entries.entries()) {
        const item = { ...original, targets: [...original.targets] };
        try {
          const photo = await this.#service.resolveStagedPhoto(item.relativeName, item.identity);
          for (const target of [...item.targets]) {
            const current = await this.#service.getStageGroupTarget(target.shortcut);
            if (!sameTarget(current, target)) throw new Error(`分组 ${target.shortcut} 的目标已经修改。`);
            result.copies.push(await this.#service.copyToGroup({ id: photo.id, shortcut: target.shortcut }));
            item.targets = item.targets.filter((entry) => entry !== target);
          }
          if (item.favorite !== null) {
            if (Boolean(photo.favorite) !== item.favorite) {
              result.favorites.push(await this.#service.toggleFavorite(photo.id));
            }
            item.favorite = null;
          }
          if (item.markedDelete) {
            const moved = await this.#service.deletePhoto(photo.id);
            if (moved.warning) result.warnings.push(moved.warning);
            result.removed.push(photo.id);
            item.markedDelete = false;
          }
        } catch (error) {
          result.failed.push({ name: item.relativeName, error: error.message });
        }
        this.#set(state, item.relativeName, item);
        try {
          await this.#flush(state);
        } catch (error) {
          result.warnings.push(error.message);
        }
        onProgress({ done: index + 1, total: entries.length });
      }
      return { ...result, stage: this.#snapshot(state) };
    });
  }

  async #actions({ id, action, shortcut, ids, keepIds, batchAction } = {}) {
    if (action === 'batch') {
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 6 || new Set(ids).size !== ids.length ||
          !Array.isArray(keepIds) || keepIds.length === 0 || keepIds.some((key) => !ids.includes(key)) ||
          !['move', 'favorite'].includes(batchAction)) throw new Error('请先勾选本组要保留的照片。');
      const keep = new Set(keepIds);
      const favorite = batchAction === 'favorite';
      const targets = favorite ? ids.filter((key) => keep.has(key)) : ids;
      return Promise.all(targets.map(async (key) => ({
        identity: await this.#service.getStageIdentity(key), force: favorite || !keep.has(key),
        action: favorite ? 'favorite' : 'delete',
      })));
    }
    if (!['delete', 'favorite', 'group'].includes(action)) throw new Error('无法识别这项暂存操作。');
    const [identity, target] = await Promise.all([
      this.#service.getStageIdentity(id), action === 'group' ? this.#service.getStageGroupTarget(shortcut) : null,
    ]);
    return [{ identity, action, target: target && { ...target, shortcut } }];
  }

  #requireRecoveryChoice(state) {
    if (state.recovered) throw new Error('请选择恢复或丢弃上次的暂存标记。');
  }

  #set(state, key, item) {
    if (item && hasIntents(item)) state.items.set(key, item);
    else state.items.delete(key);
  }

  #snapshot(state) {
    const ids = state.ids ??= new Map(this.#service.getSessionPhotos().map((photo) => [keyFor(photo), photo.id]));
    return {
      items: [...state.items.values()].map((item) => {
        const id = ids.get(item.relativeName);
        let matching = false;
        if (id) {
          try { matching = sameStagedPhoto(item.identity, this.#service.getStageIdentity(id)); } catch { /* Missing or changed during the scan. */ }
        }
        return { id: matching ? id : item.identity.id, relativeName: item.relativeName, markedDelete: item.markedDelete,
          markedFavorite: item.favorite === true, favorite: item.favorite, groups: orderedTargets(item.targets), updatedAt: item.updatedAt };
      }),
      recovered: state.recovered,
      canUndo: state.history.length > 0,
      warning: state.warning,
    };
  }

  async #file(folder) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new Error('请先打开照片文件夹。');
    if (!this.#files.has(folder)) this.#files.set(folder, this.#load(folder));
    return this.#files.get(folder);
  }

  async #load(folder) {
    const file = path.join(this.#directory, `${createHash('sha256').update(folder).digest('hex')}.json`);
    const state = { folder, file, items: new Map(), history: [], recovered: false, queue: Promise.resolve(), writes: Promise.resolve() };
    try {
      const saved = JSON.parse(await fs.readFile(file, 'utf8'));
      if (saved.folder !== folder || !Array.isArray(saved.items) || !saved.items.every((item) =>
        typeof item?.relativeName === 'string' && item.identity && Array.isArray(item.targets))) throw new Error('暂存日志格式有误。');
      state.items = new Map(saved.items.map((item) => [item.relativeName, item]));
      state.history = Array.isArray(saved.history) ? saved.history : [];
      state.recovered = state.items.size > 0;
    } catch (error) {
      if (error.code !== 'ENOENT') state.warning = `无法读取暂存日志：${error.message}`;
    }
    return state;
  }

  async #enqueue(folder, work) {
    const state = await this.#file(folder);
    const job = state.queue.then(() => work(state));
    state.queue = job.catch(() => {});
    return job;
  }

  #schedule(state) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => { void this.#flush(state).catch(() => {}); }, this.#delay);
    state.timer.unref();
  }

  #flush(state) {
    clearTimeout(state.timer);
    const writing = state.writes.then(async () => {
      if (!state.items.size) {
        await fs.unlink(state.file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        return;
      }
      const temporary = `${state.file}.${randomUUID()}.tmp`;
      await fs.mkdir(this.#directory, { recursive: true });
      try {
        const journal = { folder: state.folder, items: [...state.items.values()], history: state.history };
        await fs.writeFile(temporary, `${JSON.stringify(journal)}\n`, { flag: 'wx', mode: 0o600, flush: true });
        await fs.rename(temporary, state.file);
      } finally {
        await fs.unlink(temporary).catch(() => {});
      }
    });
    state.writes = writing.then(() => { state.warning = undefined; }, (error) => {
      state.warning = `无法保存暂存日志：${error.message}`;
    });
    return writing;
  }
}

module.exports = { StagingStore };
