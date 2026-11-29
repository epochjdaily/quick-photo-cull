const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_SHORTCUTS, defaultShortcuts, validateGroupShortcuts, validateShortcuts } = require('../shared/shortcuts.cjs');
const { SettingsStore, sourceSettings } = require('./settings-store.cjs');
const { copyOriginal, pathKey, probe, resolveGroupDirectory, unchanged, validateGroupConfig } = require('./group-copy.cjs');
const { MANAGED, fileIdentity, fingerprint, identityAt, matchesFingerprint, sameIdentity } = require('./managed-files.cjs');
const { ManagedLibrary, managedEntry, media } = require('./managed-library.cjs');

const supportedExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const naturalOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

function compareNames(first, second) {
  return naturalOrder.compare(first, second) || (first === second ? 0 : first < second ? -1 : 1);
}

function publicPhoto(photo) {
  const { id, name, path: file, favorite, favoritePending } = photo;
  return { id, name, path: file, favorite, favoritePending, ...media(id) };
}

async function verifyPhoto(photo) {
  const info = await probe(photo.path);
  if (!info?.isFile()) throw new Error(`源照片已被移动或替换：${photo.path}`);
  if (photo.identity && !unchanged(photo.identity, info)) throw new Error(`源照片已被修改，请重新打开文件夹：${photo.path}`);
  photo.identity ??= info;
  return info;
}

function fileFailure(item, error) {
  return { id: item.id, name: item.name, path: item.path, error: error.message };
}

class PhotoService {
  #store;
  #library;
  #platform;
  #session;
  #openVersion = 0;
  #queues = new Map();
  #histories = new Map();

  constructor({ dataDir, trashItem, platform = process.platform }) {
    this.#platform = platform;
    this.#store = new SettingsStore(dataDir, platform);
    this.#library = new ManagedLibrary(this.#store, trashItem);
  }

  async getShortcuts() {
    return { ...(await this.#store.read()).shortcuts };
  }

  async saveShortcuts(shortcuts) {
    const values = validateShortcuts(shortcuts, this.#platform);
    await this.#store.update((settings) => {
      for (const folder of Object.keys(settings.sources)) {
        try {
          validateGroupShortcuts(sourceSettings(settings, folder).groups, values, this.#platform);
        } catch (error) {
          throw new Error(`${error.message} 分组目录：${folder}`);
        }
      }
      settings.shortcuts = values;
    });
    return { ...values };
  }

  async openFolder(folderPath) {
    if (typeof folderPath !== 'string' || !path.isAbsolute(folderPath)) throw new Error('请选择有效的源文件夹。');
    const openVersion = ++this.#openVersion;
    const [selected] = await Promise.all([fs.realpath(folderPath), this.#store.read()]);
    const parent = path.dirname(selected);
    const parentState = this.#library.source(parent);
    const managedView = Object.entries(MANAGED).find(([type, name]) => path.basename(selected) === name &&
      (parentState.managedDirectories?.includes(type) || (type === 'recent' && (parentState.recent.length || parentState.pendingMoves.length)) ||
        (type === 'favorites' && parentState.favoriteCopies.length)))?.[0] ?? null;
    const folder = managedView ? parent : selected;

    return this.#enqueue(folder, async () => {
      const warnings = await this.#library.recover(folder);
      const entries = await fs.readdir(folder, { withFileTypes: true });
      if (openVersion !== this.#openVersion) throw new Error('文件夹切换已取消。');
      const photos = entries.filter((entry) => entry.isFile() && supportedExtensions.has(path.extname(entry.name).toLowerCase()))
        .map((entry) => entry.name).sort(compareNames).map((name) => this.#newPhoto(folder, path.join(folder, name)));
      const byName = new Map(photos.map((photo) => [photo.name, photo]));
      warnings.push(...await this.#migrateFavorites(folder, byName));
      const current = this.#library.source(folder);
      const legacy = new Set(current.favorites);
      const favoritesByPath = new Map();
      for (const favorite of current.favoriteCopies) {
        const key = pathKey(favorite.originalPath);
        const matches = favoritesByPath.get(key) ?? [];
        matches.push(favorite.originalFingerprint);
        favoritesByPath.set(key, matches);
      }
      await Promise.all(photos.filter((photo) => favoritesByPath.has(pathKey(photo.path)) || legacy.has(photo.name)).map(async (photo) => {
        const pending = legacy.has(photo.name);
        const fingerprints = favoritesByPath.get(pathKey(photo.path)) ?? [];
        const info = fingerprints.length ? await probe(photo.path).catch(() => null) : null;
        photo.favorite = pending || fingerprints.some((item) => identityAt(info, item));
        photo.favoritePending = pending;
      }));
      if (openVersion !== this.#openVersion) throw new Error('文件夹切换已取消。');
      this.#session = { path: folder, photos: new Map(photos.map((photo) => [photo.id, photo])) };
      const settings = this.#store.current;
      return { path: folder, photos: photos.map(publicPhoto), groups: structuredClone(current.groups), shortcuts: { ...settings.shortcuts }, managedView,
        warnings, undo: this.#undoState(folder) };
    });
  }

  async saveGroups(config) {
    const folder = this.#currentSession().path;
    return this.#enqueue(folder, async () => {
      const requested = validateGroupConfig(validateGroupShortcuts(config, this.#store.current.shortcuts, this.#platform));
      const outputRoot = requested.outputRoot && await fs.realpath(requested.outputRoot);
      if (outputRoot && !(await fs.stat(outputRoot)).isDirectory()) throw new Error('输出根目录必须是文件夹。');
      const groups = validateGroupConfig({ ...requested, outputRoot }, folder);
      const names = Object.values(groups.bindings);
      for (const name of names) await resolveGroupDirectory(outputRoot, name, folder, { create: false });
      for (const name of names) await resolveGroupDirectory(outputRoot, name, folder);
      await this.#store.update((settings) => {
        validateGroupShortcuts(groups, settings.shortcuts, this.#platform);
        settings.sources[folder] = { ...sourceSettings(settings, folder), groups };
      });
      return structuredClone(groups);
    });
  }

  async getGroupPath(shortcut) {
    const folder = this.#currentSession().path;
    return this.#enqueue(folder, async () => {
      const { outputRoot, name } = this.#groupFor(folder, shortcut);
      return resolveGroupDirectory(outputRoot, name, folder);
    });
  }

  async copyToGroup({ id, shortcut, digit }) {
    const photo = this.#findPhoto(id);
    const key = String(shortcut ?? digit);
    const { outputRoot, name } = this.#groupFor(photo.folder, key);
    return this.#operate(photo.folder, `分类 ${photo.name}`, async () => {
      try {
        const target = await resolveGroupDirectory(outputRoot, name, photo.folder);
        const copied = await copyOriginal(photo, target, verifyPhoto);
        const value = { id, shortcut: key, digit: key, ...copied };
        if (copied.status !== 'copied') return { value };
        const record = { path: copied.path, fingerprint: await fingerprint(copied.path), name: copied.name };
        return { value, action: { kind: 'copy', record, context: { photoId: id, shortcut: key, path: copied.path, sourcePath: photo.path } } };
      } catch (error) {
        throw new Error(`复制到「${name}」失败：${error.message}`, { cause: error });
      }
    });
  }

  async toggleFavorite(id) {
    const photo = this.#findPhoto(id);
    return this.#operate(photo.folder, `收藏 ${photo.name}`, async (slot) => {
      await verifyPhoto(photo);
      const earlier = await this.#library.favoriteFor(photo.folder, photo);
      if (earlier) {
        slot.label = `取消收藏 ${photo.name}`;
        await this.#library.removeFavorite(photo.folder, earlier);
        photo.favorite = false;
        return { value: { id, favorite: false }, action: { kind: 'unfavorite', items: [{ record: earlier, photo }] } };
      }
      const result = await this.#library.addFavorite(photo.folder, photo, verifyPhoto);
      photo.favorite = true;
      photo.favoritePending = false;
      const value = { id, favorite: true };
      return { value, action: result.created ? { kind: 'favorite', items: [{ record: result.record, photo }] } : null };
    });
  }

  async listFavorites(options = {}) {
    const session = this.#currentSession();
    const folder = session.path;
    return this.#enqueue(folder, async () => {
      const warnings = options.retry ? await this.#migrateFavorites(folder, new Map([...session.photos.values()].map((photo) => [photo.name, photo]))) : [];
      const result = await this.#library.favorites(folder);
      return { ...result, warnings, undo: this.#undoState(folder) };
    });
  }

  async listRecent() {
    const folder = this.#currentSession().path;
    return this.#enqueue(folder, async () => {
      const warnings = await this.#library.recover(folder);
      return { ...await this.#library.recent(folder), warnings, undo: this.#undoState(folder) };
    });
  }

  async deletePhoto(id) {
    const photo = this.#findPhoto(id);
    return this.#operate(photo.folder, `删除 ${photo.name}`, async () => {
      const result = await this.#movePhoto(photo);
      return { value: { id, entry: managedEntry(result.record, 'recent', true), warning: result.warning },
        action: { kind: 'delete', items: [{ record: result.record, photoId: id }] } };
    });
  }

  async restoreRecent({ ids } = {}) {
    const folder = this.#currentSession().path;
    if (ids != null && (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string'))) throw new Error('请选择要恢复的照片。');
    const requested = ids == null ? null : new Set(ids);
    return this.#operate(folder, '恢复照片', async (slot) => {
      await this.#library.recover(folder);
      const records = this.#library.source(folder).recent.filter(({ id }) => !requested || requested.has(id));
      const result = await this.#restoreItems(folder, records.map((record) => ({ record })));
      if (result.restored.length === 1) slot.label = `恢复 ${result.restored[0].name}`;
      else if (result.restored.length > 1) slot.label = `恢复 ${result.restored.length} 张照片`;
      const value = { restored: result.restored, failed: result.failed };
      return { value, action: result.items.length ? { kind: 'restore', items: result.items } : null };
    });
  }

  async clearRecent() {
    const folder = this.#currentSession().path;
    return this.#enqueue(folder, async () => {
      await this.#library.recover(folder);
      const records = new Map(this.#library.source(folder).recent.map((record) => [record.id, record]));
      const result = await this.#library.clear(folder);
      const cleared = new Set(result.cleared);
      const lineages = new Set(result.cleared.map((id) => records.get(id)?.lineageId ?? id));
      const clearedOrigins = result.cleared.map((id) => records.get(id)?.originalFingerprint).filter(Boolean);
      const history = this.#history(folder);
      for (const slot of [...history]) {
        if (!['delete', 'batch', 'restore'].includes(slot.action?.kind)) continue;
        slot.action.items = slot.action.items.filter(({ record, restoredFingerprint }) =>
          !cleared.has(record.id) && !lineages.has(record.lineageId ?? record.id) &&
          !clearedOrigins.some((identity) => sameIdentity(identity, restoredFingerprint)));
        if (!slot.action.items.length) this.#removeSlot(folder, slot);
      }
      return { ...result, undo: this.#undoState(folder) };
    });
  }

  async commitBatch({ ids, keepIds, action, context }, onProgress = () => {}) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 6 || new Set(ids).size !== ids.length || !Array.isArray(keepIds) || !keepIds.length ||
        keepIds.some((id) => !ids.includes(id)) || !['move', 'favorite'].includes(action)) {
      throw new Error('请选择本组中至少一张要保留的照片。');
    }
    const folder = this.#currentSession().path;
    const photos = ids.map((id) => this.#findPhoto(id));
    const selected = new Set(keepIds);
    const targets = photos.filter((photo) => action === 'favorite' ? selected.has(photo.id) : !selected.has(photo.id));
    return this.#operate(folder, action === 'favorite' ? '仅收藏所选' : '确认多图精选', async () => {
      const items = [];
      const moved = [];
      const favorited = [];
      const failed = [];
      const warnings = [];
      let done = 0;
      onProgress({ done, total: targets.length });
      for (const photo of targets) {
        try {
          if (action === 'move') {
            const result = await this.#movePhoto(photo);
            items.push({ record: result.record, photoId: photo.id });
            moved.push(photo.id);
            if (result.warning) warnings.push(result.warning);
          } else {
            const result = await this.#library.addFavorite(folder, photo, verifyPhoto);
            photo.favorite = true;
            photo.favoritePending = false;
            favorited.push(photo.id);
            if (result.created) items.push({ record: result.record, photo });
          }
        } catch (error) {
          failed.push(fileFailure(photo, error));
        }
        done += 1;
        onProgress({ done, total: targets.length });
      }
      return { value: { moved, favorited, failed, warnings }, action: items.length ? { kind: action === 'move' ? 'batch' : 'batchFavorite', items, context } : null };
    });
  }

  async recordDraft(context) {
    const session = this.#currentSession();
    const photo = session.photos.get(context?.photoId) ?? [...session.photos.values()].find((item) => item.path === context?.photoKey);
    const label = photo ? `修改 ${photo.name} 的勾选` : '修改多图精选勾选';
    return this.#operate(session.path, label, async () => ({ value: {}, action: { kind: 'draft', context } }));
  }

  async undo() {
    const folder = this.#currentSession().path;
    const slot = this.#history(folder).findLast((entry) => !entry.reserved);
    if (!slot) return { ...this.#emptyUndo(), undo: null };
    slot.reserved = true;
    return this.#enqueue(folder, async () => {
      const result = { ...this.#emptyUndo(), label: slot.label };
      try {
        if (slot.action && this.#history(folder).includes(slot)) {
          const action = slot.action;
          result.kind = action.kind;
          result.context = action.context;
          const remaining = await this.#reverse(folder, action, result);
          if (!remaining.length) this.#removeSlot(folder, slot);
          else action.items = remaining;
        } else {
          result.message = '刚才的操作没有可撤销的文件变更。';
        }
      } finally {
        slot.reserved = false;
      }
      return { ...result, undo: this.#undoState(folder) };
    });
  }

  getUndo() {
    return this.#session ? this.#undoState(this.#session.path) : null;
  }

  async getPreviewPath(id) {
    const session = this.#currentSession();
    const photo = session.photos.get(id);
    if (!photo) return this.#library.preview(session.path, id);
    await verifyPhoto(photo);
    return photo.path;
  }

  #newPhoto(folder, file, id = randomUUID()) {
    return { id, name: path.basename(file), folder, path: file, favorite: false, favoritePending: false };
  }

  #currentSession() {
    if (!this.#session) throw new Error('请先打开图片文件夹。');
    return this.#session;
  }

  #findPhoto(id) {
    const photo = this.#currentSession().photos.get(id);
    if (!photo) throw new Error('找不到当前照片，请重新打开文件夹。');
    return photo;
  }

  #groupFor(folder, shortcut) {
    const { outputRoot, bindings } = this.#library.source(folder).groups;
    const name = Object.hasOwn(bindings, shortcut) && bindings[shortcut];
    if (!outputRoot || !name) throw new Error(`请先在左侧目录栏设置 ${shortcut} 对应的分组。`);
    if (pathKey(outputRoot) === pathKey(folder) && Object.values(MANAGED).includes(name)) throw new Error(`「${name}」保留给应用管理功能。`);
    return { outputRoot, name };
  }

  #history(folder) {
    if (!this.#histories.has(folder)) this.#histories.set(folder, []);
    return this.#histories.get(folder);
  }

  #undoState(folder) {
    const last = this.#history(folder).at(-1);
    return last ? { label: last.label, pending: last.pending } : null;
  }

  #removeSlot(folder, slot) {
    const history = this.#history(folder);
    const index = history.indexOf(slot);
    if (index >= 0) history.splice(index, 1);
  }

  #enqueue(folder, run) {
    const previous = this.#queues.get(folder) ?? Promise.resolve();
    const pending = previous.then(run, run);
    this.#queues.set(folder, pending);
    const cleanup = () => { if (this.#queues.get(folder) === pending) this.#queues.delete(folder); };
    void pending.then(cleanup, cleanup);
    return pending;
  }

  #operate(folder, label, run) {
    const slot = { label, pending: true, action: null };
    this.#history(folder).push(slot);
    return this.#enqueue(folder, async () => {
      let outcome;
      try {
        outcome = await run(slot);
        slot.action = outcome.action;
      } finally {
        slot.pending = false;
        if (!slot.action) this.#removeSlot(folder, slot);
      }
      return { ...outcome.value, undo: this.#undoState(folder) };
    });
  }

  #emptyUndo() {
    return { kind: null, label: null, restored: [], removed: [], favorites: [], failed: [] };
  }

  async #migrateFavorites(folder, photosByName) {
    const warnings = [];
    for (const name of [...this.#library.source(folder).favorites]) {
      try {
        const photo = photosByName.get(name);
        if (!photo) throw new Error('原照片暂时找不到。');
        const result = await this.#library.addFavorite(folder, photo, verifyPhoto);
        if (!result.created) await this.#library.edit(folder, (settings) => { settings.favorites = settings.favorites.filter((value) => value !== name); });
        photo.favorite = true;
        photo.favoritePending = false;
      } catch (error) {
        warnings.push(`收藏副本待同步「${name}」：${error.message}`);
      }
    }
    return warnings;
  }

  async #movePhoto(photo, previous) {
    const info = await verifyPhoto(photo);
    if (!photo.lineageId) {
      const existing = this.#history(photo.folder).flatMap((slot) => slot.action?.kind === 'restore' ? slot.action.items : [])
        .find((item) => pathKey(item.photo.path) === pathKey(photo.path) && sameIdentity(fileIdentity(info), item.restoredFingerprint));
      if (existing) photo.lineageId = existing.record.lineageId ?? existing.record.id;
    }
    const result = await this.#library.moveToRecent(photo.folder, photo, previous);
    if (this.#session?.path === photo.folder) {
      for (const current of this.#session.photos.values()) {
        if (pathKey(current.path) === pathKey(photo.path)) this.#session.photos.delete(current.id);
      }
    }
    return result;
  }

  async #restoreItems(folder, items) {
    const result = { restored: [], failed: [], items: [], remaining: [] };
    for (const { record, photoId } of items) {
      try {
        const moved = await this.#library.restore(folder, record);
        const photo = this.#newPhoto(folder, moved.path, photoId);
        photo.lineageId = record.lineageId ?? record.id;
        photo.favorite = Boolean(await this.#library.favoriteFor(folder, photo));
        if (this.#session?.path === folder) this.#session.photos.set(photo.id, photo);
        this.#updateRestoredReferences(folder, record.originalFingerprint, photo, moved.fingerprint);
        const dto = publicPhoto(photo);
        result.restored.push({ id: record.id, name: dto.name, photo: dto, warning: moved.warning });
        result.items.push({ record, photo, restoredFingerprint: moved.fingerprint });
      } catch (error) {
        result.failed.push(fileFailure(record, error));
        result.remaining.push({ record, photoId });
      }
    }
    return result;
  }

  #updateRestoredReferences(folder, previous, photo, actual) {
    for (const slot of this.#history(folder)) {
      if (slot.action?.kind === 'restore') {
        for (const item of slot.action.items) {
          if (!sameIdentity(item.restoredFingerprint, previous)) continue;
          item.photo = photo;
          item.restoredFingerprint = actual;
        }
      } else if (slot.action?.kind === 'unfavorite') {
        for (const item of slot.action.items) {
          if (!sameIdentity(item.record.originalFingerprint, previous)) continue;
          item.photo = photo;
          item.record = { ...item.record, originalPath: photo.path, originalFingerprint: actual };
        }
      }
    }
  }

  async #reverse(folder, action, result) {
    if (action.kind === 'draft') return [];
    if (['delete', 'batch'].includes(action.kind)) {
      await this.#library.recover(folder);
      const active = new Map(this.#library.source(folder).recent.map((record) => [record.id, record]));
      const recovered = await this.#restoreItems(folder, action.items.map((item) => ({ ...item, record: active.get(item.record.id) ?? item.record })));
      result.restored = recovered.restored.map(({ photo }) => photo);
      result.failed = recovered.failed;
      return recovered.remaining;
    }
    if (action.kind === 'copy') {
      const { record } = action;
      try {
        const directory = path.dirname(record.path);
        if (pathKey(await fs.realpath(directory)) !== pathKey(directory) || !await matchesFingerprint(record.path, record.fingerprint)) {
          throw new Error(`分类副本已被替换或改写，请检查：${record.path}`);
        }
        await this.#library.recycle(record.path);
        return [];
      } catch (error) {
        result.failed.push(fileFailure(record, error));
        return [record];
      }
    }

    const remaining = [];
    for (const item of action.items) {
      const { record, photo } = item;
      try {
        const favoriteRecord = this.#library.source(folder).favoriteCopies.find(({ id }) => id === record.id);
        const expected = favoriteRecord?.originalPath ?? photo.path;
        const current = this.#session?.path === folder && [...this.#session.photos.values()].find((candidate) => pathKey(candidate.path) === pathKey(expected));
        if (action.kind === 'restore') {
          if (!await matchesFingerprint(photo.path, item.restoredFingerprint)) throw new Error(`恢复后的原图已被替换或改写：${photo.path}`);
          await this.#movePhoto(current || photo, record);
          result.removed.push((current || photo).id);
        } else {
          const enable = action.kind === 'unfavorite';
          if (enable) {
            if (!await matchesFingerprint(photo.path, record.originalFingerprint)) throw new Error(`原照片已被替换或改写：${photo.path}`);
            const recreated = await this.#library.addFavorite(folder, current || photo, verifyPhoto);
            for (const slot of this.#history(folder)) {
              if (!['favorite', 'batchFavorite'].includes(slot.action?.kind)) continue;
              for (const earlier of slot.action.items) if (earlier.record.id === record.id) earlier.record = recreated.record;
            }
          } else {
            await this.#library.removeFavorite(folder, favoriteRecord ?? record);
          }
          if (current) { current.favorite = enable; current.favoritePending = false; }
          result.favorites.push({ id: (current || photo).id, favorite: enable });
        }
      } catch (error) {
        result.failed.push(fileFailure(record, error));
        remaining.push(item);
      }
    }
    return remaining;
  }
}

module.exports = { DEFAULT_SHORTCUTS, PhotoService, defaultShortcuts };
