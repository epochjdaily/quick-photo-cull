const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { copyAsset, numberedName, pathKey, probe } = require('./group-copy.cjs');
const { sourceSettings } = require('./settings-store.cjs');
const { MANAGED, availablePath, copyExclusive, ensureManagedDirectory, fingerprint, identityAt, matchesFingerprint,
  matchesLinkedIdentity, sameIdentity } = require('./managed-files.cjs');
const { assetFiles, ensureSourceParent, formatFor, relativeIn, verifyAsset, verifyMember } = require('./photo-assets.cjs');

function within(file, directory) {
  return typeof file === 'string' && path.isAbsolute(file) && pathKey(path.dirname(file)) === pathKey(directory);
}

function media(id) {
  return { url: `photo-preview://image/${id}`, previewUrl: `photo-preview://preview/${id}`, thumbnailUrl: `photo-preview://thumbnail/${id}` };
}

const recordParts = (record) => record.members ?? [record];
const moveParts = (entry) => entry.members ?? [entry];

async function availablePaths(directories, names) {
  if (names.length === 1) return [await availablePath(directories[0], names[0])];
  for (let suffix = 1; ; suffix += 1) {
    const candidates = names.map((name, index) => path.join(directories[index], numberedName(name, suffix)));
    if (!(await Promise.all(candidates.map(probe))).some(Boolean)) return candidates;
  }
}

function managedEntry(record, type, available) {
  return {
    id: record.id, name: record.name, actualName: path.basename(record.path), path: record.path,
    originalPath: record.originalPath, movedAt: record.movedAt, createdAt: record.createdAt,
    format: record.format ?? formatFor(record.path), companions: record.members?.slice(1).map((part) => ({ path: part.path, name: path.basename(part.path) })) ?? [],
    available: Boolean(available), type, ...media(record.id),
  };
}

function failure(error, filename, originalPath, targetPath) {
  const locations = [originalPath, targetPath].filter(Boolean).join(' → ');
  return new Error(`${filename} 处理失败${locations ? `（${locations}）` : ''}：${error.message}`, { cause: error });
}

class ManagedLibrary {
  #store;
  #trashItem;

  constructor(store, trashItem) {
    this.#store = store;
    this.#trashItem = trashItem;
  }

  source(folder) {
    return sourceSettings(this.#store.current, folder);
  }

  edit(folder, update) {
    return this.#store.update((settings) => {
      const current = sourceSettings(settings, folder);
      const result = update(current);
      settings.sources[folder] = current;
      return result;
    });
  }

  async recycle(file) {
    if (typeof this.#trashItem !== 'function') throw new Error('当前系统无法使用回收站或废纸篓。');
    await this.#trashItem(file);
  }

  async recycleTogether(parts) {
    if (parts.length === 1) return this.recycle(parts[0].path);
    const directory = await fs.mkdtemp(path.join(path.dirname(parts[0].path), '.photo-trash-'));
    const members = parts.map((part) => ({ from: part.path, to: path.join(directory, path.basename(part.path)), originalFingerprint: part.fingerprint }));
    try {
      await this.#relocate(members);
      await this.recycle(directory);
    } catch (error) {
      const rollback = await this.#rollback(members);
      await fs.rmdir(directory).catch(() => {});
      const reported = rollback.length ? new AggregateError([error, ...rollback], `成组回收未完成，请检查：${directory}`) : error;
      reported.recoveredFingerprints = members.filter((part, index) => !sameIdentity(parts[index].fingerprint, part.originalFingerprint))
        .map((part) => ({ path: part.from, fingerprint: part.originalFingerprint }));
      throw reported;
    }
  }

  async favoriteFor(folder, photo) {
    const original = pathKey(photo.path);
    const matches = this.source(folder).favoriteCopies.filter((record) => pathKey(record.originalPath) === original);
    if (!matches.length) return null;
    const stat = await probe(photo.path);
    return matches.find((record) => identityAt(stat, record.originalFingerprint)) ?? null;
  }

  async favorites(folder) {
    const { directory, exists } = await ensureManagedDirectory(folder, 'favorites');
    const settings = this.source(folder);
    const entries = await Promise.all(settings.favoriteCopies.map(async (record) => this.#entry(record, directory, 'favorites', exists)));
    return { path: directory, exists, entries, pending: settings.favorites.map((name) => ({ name, path: path.join(folder, name) })) };
  }

  async recent(folder) {
    const { directory, exists } = await ensureManagedDirectory(folder, 'recent');
    const records = this.source(folder).recent;
    const entries = await Promise.all(records.map(async (record) => this.#entry(record, directory, 'recent', exists)));
    return { path: directory, exists, entries: entries.sort((left, right) => String(right.movedAt).localeCompare(String(left.movedAt))) };
  }

  async preview(folder, id) {
    for (const [type, records] of [['recent', this.source(folder).recent], ['favorites', this.source(folder).favoriteCopies]]) {
      const record = records.find((entry) => entry.id === id);
      if (!record) continue;
      const { directory, exists } = await ensureManagedDirectory(folder, type);
      if (exists && within(record.path, directory) && identityAt(await probe(record.path), record.fingerprint)) return record.path;
      break;
    }
    throw new Error('找不到可核验的管理照片。');
  }

  async addFavorite(folder, photo, { rawCopyScope = 'both', copyStrategy = 'copy' } = {}) {
    const existing = await this.favoriteFor(folder, photo);
    if (existing) {
      await this.#requireVerified(existing, folder, 'favorites');
      return { record: existing, created: false };
    }
    await verifyAsset(photo);
    const originalFingerprint = await fingerprint(photo.path);
    const sources = assetFiles(photo, rawCopyScope);
    const fingerprints = new Map(await Promise.all(sources.map(async (part) => [part.path,
      part.path === photo.path ? originalFingerprint : await fingerprint(part.path)])));
    const { directory } = await ensureManagedDirectory(folder, 'favorites', true);
    const copied = await copyAsset(sources, directory, verifyMember, { reuseExisting: false, strategy: copyStrategy });
    const members = await Promise.all(copied.files.map(async (part) => ({ path: part.path, originalPath: part.originalPath,
      originalFingerprint: fingerprints.get(part.originalPath), fingerprint: await fingerprint(part.path) })));
    const record = {
      id: randomUUID(), name: photo.name, originalPath: photo.path, originalFingerprint,
      path: copied.path, fingerprint: members[0].fingerprint, createdAt: new Date().toISOString(), rawCopyScope, copyStrategy,
      format: formatFor(copied.path, members.slice(1)), ...(members.length > 1 ? { members } : {}),
    };
    try {
      if (members.some((part) => part.fingerprint.hash !== part.originalFingerprint.hash || part.fingerprint.size !== part.originalFingerprint.size)) {
        throw new Error('收藏副本的内容发生变化。');
      }
      await this.edit(folder, (settings) => {
        settings.favoriteCopies.push(record);
        settings.favorites = settings.favorites.filter((name) => name !== photo.name);
        settings.managedDirectories = [...new Set([...(settings.managedDirectories ?? []), 'favorites'])];
      });
    } catch (error) {
      await Promise.all(members.map(async (part) => {
        if (await matchesFingerprint(part.path, part.fingerprint).catch(() => false)) await fs.unlink(part.path).catch(() => {});
      }));
      throw failure(error, photo.name, photo.path, copied.path);
    }
    return { record, created: true };
  }

  async removeFavorite(folder, record) {
    await this.#requireVerified(record, folder, 'favorites');
    try {
      await this.recycleTogether(recordParts(record));
    } catch (error) {
      await this.#refreshRecycled(folder, 'favoriteCopies', record.id, error.recoveredFingerprints);
      throw error;
    }
    await this.edit(folder, (settings) => {
      settings.favoriteCopies = settings.favoriteCopies.filter(({ id }) => id !== record.id);
    });
  }

  async moveToRecent(folder, photo, previous) {
    const { directory } = await ensureManagedDirectory(folder, 'recent', true);
    const files = assetFiles(photo);
    const targets = await availablePaths(files.map(() => directory), files.map((part) => part.name));
    const members = await Promise.all(files.map(async (part, index) => ({ from: part.path, to: targets[index], originalFingerprint: await fingerprint(part.path) })));
    const [primary] = members;
    const favorite = await this.favoriteFor(folder, photo);
    const id = previous?.id ?? randomUUID();
    const originalPath = previous?.originalPath ?? photo.path;
    const record = {
      id, lineageId: previous?.lineageId ?? photo.lineageId ?? id, name: previous?.name ?? photo.name,
      originalPath, originalFingerprint: primary.originalFingerprint,
      ...(originalPath !== photo.path && { lastOriginalPath: photo.path }),
      favoriteId: favorite?.id ?? previous?.favoriteId,
      movedAt: previous?.movedAt ?? new Date().toISOString(),
      path: primary.to, format: formatFor(photo.path, files.slice(1)),
    };
    const result = await this.#move(folder, { kind: 'delete', ...primary, record,
      ...(members.length > 1 ? { members: members.map((part, index) => ({ ...part, originalPath: previous?.members?.[index]?.originalPath ?? part.from })) } : {}) });
    return {
      record: this.source(folder).recent.find(({ id }) => id === record.id) ?? result.record,
      warning: result.warning,
    };
  }

  async restore(folder, record) {
    await this.#requireVerified(record, folder, 'recent');
    const sources = recordParts(record);
    const directories = await Promise.all(sources.map((part) => ensureSourceParent(part.originalPath, folder, { create: true })));
    const targets = await availablePaths(directories, sources.map((part) => path.basename(part.originalPath)));
    const members = sources.map((part, index) => ({ from: part.path, to: targets[index], originalFingerprint: part.fingerprint,
      originalPath: part.originalPath }));
    const [primary] = members;
    const result = await this.#move(folder, { kind: 'restore', ...primary, record, ...(members.length > 1 ? { members } : {}) });
    return { path: primary.to, fingerprint: result.fingerprint, members: result.members, warning: result.warning };
  }

  async recover(folder) {
    const journal = [...this.source(folder).pendingMoves];
    const warnings = [];
    for (const entry of journal) {
      try {
        const { directory } = await ensureManagedDirectory(folder, 'recent');
        const movingIn = entry.kind === 'delete';
        const members = moveParts(entry);
        for (const part of members) {
          const sourceSide = movingIn ? part.from : part.to;
          const managedSide = movingIn ? part.to : part.from;
          if (!relativeIn(sourceSide, folder) || !within(managedSide, directory)) throw new Error('记录路径超出照片目录。');
          await ensureSourceParent(sourceSide, folder);
        }
        const complete = await Promise.all(members.map(async (part) => !await probe(part.from) && part.fingerprint &&
          await matchesFingerprint(part.to, part.fingerprint)));
        if (complete.every(Boolean)) {
          await this.#finalize(folder, entry);
        } else {
          const rollback = await this.#rollback(members);
          if (rollback.length) throw new AggregateError(rollback, rollback.map((error) => error.message).join('。'));
          await this.#discard(folder, entry.id);
        }
      } catch (error) {
        warnings.push(failure(error, entry.record?.name ?? '照片', entry.from, entry.to).message);
      }
    }
    return warnings;
  }

  async clear(folder) {
    const { directory, exists } = await ensureManagedDirectory(folder, 'recent');
    const cleared = [];
    const failed = [];
    if (!exists) return { cleared, failed, retained: 0 };
    const listed = await fs.readdir(directory);
    const candidates = [];
    for (const record of this.source(folder).recent) {
      try {
        const good = await Promise.all(recordParts(record).map(async (part) => within(part.path, directory) &&
          await matchesFingerprint(part.path, part.fingerprint)));
        if (good.every(Boolean)) candidates.push(record);
      } catch (error) {
        failed.push({ id: record.id, name: record.name, error: error.message });
      }
    }

    const filesToClear = candidates.flatMap(recordParts);
    const tracked = new Set(filesToClear.map((part) => pathKey(path.basename(part.path))));
    const now = await fs.readdir(directory);
    const previouslyVerified = await Promise.all(filesToClear.map(async (part) => identityAt(await probe(part.path), part.fingerprint)));
    const wholeDirectory = now.length > 0 && listed.length === now.length
      && now.every((name) => tracked.has(pathKey(name))) && previouslyVerified.every(Boolean);
    if (wholeDirectory) {
      try {
        await this.recycle(directory);
        cleared.push(...candidates.map(({ id }) => id));
      } catch (error) {
        failed.push({ name: MANAGED.recent, error: error.message });
      }
    } else {
      for (const record of candidates) {
        try {
          await this.#requireVerified(record, folder, 'recent');
          await this.recycleTogether(recordParts(record));
          cleared.push(record.id);
        } catch (error) {
          await this.#refreshRecycled(folder, 'recent', record.id, error.recoveredFingerprints);
          failed.push({ id: record.id, name: record.name, error: error.message });
        }
      }
    }
    const files = (await probe(directory))?.isDirectory() ? await fs.readdir(directory) : [];
    if (files.length === 0 && await probe(directory)) await fs.rmdir(directory).catch(() => {});
    if (cleared.length) await this.edit(folder, (settings) => {
      const removed = new Set(cleared);
      settings.recent = settings.recent.filter(({ id }) => !removed.has(id));
    });
    return { cleared, failed, retained: files.length };
  }

  async #entry(record, directory, type, exists) {
    const active = exists && (await Promise.all(recordParts(record).map(async (part) => within(part.path, directory) &&
      identityAt(await probe(part.path), part.fingerprint)))).every(Boolean);
    return managedEntry(record, type, active);
  }

  async #refreshRecycled(folder, collection, recordId, files) {
    if (!files?.length) return;
    const replacements = new Map(files.map((part) => [pathKey(part.path), part.fingerprint]));
    const updated = (part) => ({ ...part, fingerprint: replacements.get(pathKey(part.path)) ?? part.fingerprint });
    await this.edit(folder, (settings) => {
      settings[collection] = settings[collection].map((record) => record.id !== recordId ? record : {
        ...updated(record), ...(record.members && { members: record.members.map(updated) }),
      });
    });
  }

  async #requireVerified(record, folder, type) {
    const { directory, exists } = await ensureManagedDirectory(folder, type);
    if (!exists || !(await Promise.all(recordParts(record).map(async (part) => within(part.path, directory) &&
      await matchesFingerprint(part.path, part.fingerprint)))).every(Boolean)) {
      throw new Error(`无法核验「${record.name}」的归属或内容，请检查：${record.path}`);
    }
  }

  async #move(folder, details) {
    const entry = { ...details, id: randomUUID() };
    await this.edit(folder, (settings) => { settings.pendingMoves.push(structuredClone(entry)); });
    const members = moveParts(entry);
    try {
      await this.#relocate(members, async () => {
        entry.fingerprint = members[0].fingerprint;
        await this.edit(folder, (settings) => {
          settings.pendingMoves = settings.pendingMoves.map((pending) => pending.id === entry.id ? structuredClone(entry) : pending);
        });
      });
    } catch (error) {
      const rollback = await this.#rollback(members);
      if (!rollback.length) await this.#discard(folder, entry.id).catch(() => {});
      else if (members.some((part) => part.fingerprint)) await this.edit(folder, (settings) => {
        settings.pendingMoves = settings.pendingMoves.map((pending) => pending.id === entry.id ? structuredClone(entry) : pending);
      }).catch(() => {});
      const details = rollback.length ? new AggregateError([error, ...rollback], `${error.message}。${rollback.map((item) => item.message).join('。')}`) : error;
      throw failure(details, entry.record.name, entry.from, entry.to);
    }
    try {
      await this.#finalize(folder, entry);
    } catch (error) {
      return { ...entry, record: this.#movedRecord(entry), warning: failure(error, entry.record.name, entry.from, entry.to).message };
    }
    return entry;
  }

  async #relocate(parts, journal = async () => {}) {
    for (const part of parts) {
      const method = await copyExclusive(part.from, part.to);
      const sameFile = method === 'link' && await matchesLinkedIdentity(part.from, part.to, part.originalFingerprint);
      part.fingerprint = sameFile ? part.originalFingerprint : await fingerprint(part.to);
      if (part.fingerprint.hash !== part.originalFingerprint.hash || part.fingerprint.size !== part.originalFingerprint.size) {
        throw new Error(`目标内容与原照片不一致：${part.to}`);
      }
      await journal();
    }
    for (const part of parts) {
      if (!await matchesFingerprint(part.from, part.originalFingerprint)) throw new Error(`原照片在移动期间发生变化：${part.from}`);
    }
    for (const part of parts) await fs.unlink(part.from);
  }

  async #rollback(parts) {
    const failures = [];
    for (const part of parts) {
      try {
        const destinationOwned = part.fingerprint && await matchesFingerprint(part.to, part.fingerprint);
        const sourceExists = await probe(part.from);
        if (!sourceExists && destinationOwned) {
          await copyExclusive(part.to, part.from);
          const restored = await fingerprint(part.from);
          if (restored.hash !== part.originalFingerprint.hash || restored.size !== part.originalFingerprint.size) {
            throw new Error(`无法验证已回滚的原照片：${part.from}`);
          }
          part.originalFingerprint = restored;
        } else if (!sourceExists || !await matchesFingerprint(part.from, part.originalFingerprint)) {
          throw new Error(`原照片路径已占用或无法核验，保留候选文件：${part.from}`);
        }
        if (destinationOwned) await fs.unlink(part.to);
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  async #discard(folder, id) {
    await this.edit(folder, (settings) => { settings.pendingMoves = settings.pendingMoves.filter((entry) => entry.id !== id); });
  }

  #movedRecord(entry) {
    const record = { ...entry.record, fingerprint: entry.fingerprint };
    if (entry.members) record.members = entry.members.map((part) => {
      const originalPath = part.originalPath ?? part.from;
      return { path: part.to, originalPath, fingerprint: part.fingerprint, originalFingerprint: part.originalFingerprint,
        ...(originalPath !== part.from && { lastOriginalPath: part.from }) };
    });
    return record;
  }

  async #finalize(folder, entry) {
    await this.edit(folder, (settings) => {
      settings.pendingMoves = settings.pendingMoves.filter(({ id }) => id !== entry.id);
      const previous = settings.recent.filter(({ id }) => id !== entry.record.id);
      settings.recent = entry.kind === 'delete' ? [...previous, this.#movedRecord(entry)] : previous;
      if (entry.kind === 'delete') settings.managedDirectories = [...new Set([...(settings.managedDirectories ?? []), 'recent'])];
      if (entry.kind === 'restore' && entry.record.favoriteId) {
        settings.favoriteCopies = settings.favoriteCopies.map((record) => record.id === entry.record.favoriteId
          ? { ...record, originalPath: entry.to, originalFingerprint: entry.fingerprint, ...(record.members && { members: record.members.map((member) => {
            const restored = moveParts(entry).find((part) => pathKey(part.originalPath ?? entry.record.originalPath) === pathKey(member.originalPath));
            return restored ? { ...member, originalPath: restored.to, originalFingerprint: restored.fingerprint } : member;
          }) }) }
          : record);
      }
      if (entry.kind === 'restore') {
        settings.groupCopies = (settings.groupCopies ?? []).map((record) =>
          pathKey(record.originalPath) === pathKey(entry.record.originalPath) &&
          ['device', 'inode', 'size', 'modified'].every((key) => record.originalFingerprint?.[key] === entry.record.originalFingerprint?.[key])
            ? { ...record, originalPath: entry.to, originalFingerprint: entry.fingerprint } : record);
      }
    });
  }
}

module.exports = { ManagedLibrary, managedEntry, media };
