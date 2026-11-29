const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { copyOriginal, pathKey, probe } = require('./group-copy.cjs');
const { sourceSettings } = require('./settings-store.cjs');
const { MANAGED, availablePath, copyExclusive, ensureManagedDirectory, fingerprint, identityAt, matchesFingerprint } = require('./managed-files.cjs');

function within(file, directory) {
  return typeof file === 'string' && path.isAbsolute(file) && pathKey(path.dirname(file)) === pathKey(directory);
}

function media(id) {
  return { url: `photo-preview://image/${id}`, thumbnailUrl: `photo-preview://thumbnail/${id}` };
}

function managedEntry(record, type, available) {
  return {
    id: record.id, name: record.name, actualName: path.basename(record.path), path: record.path,
    originalPath: record.originalPath, movedAt: record.movedAt, createdAt: record.createdAt,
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

  async addFavorite(folder, photo, verifyPhoto) {
    const existing = await this.favoriteFor(folder, photo);
    if (existing) {
      await this.#requireVerified(existing, folder, 'favorites');
      return { record: existing, created: false };
    }
    await verifyPhoto(photo);
    const originalFingerprint = await fingerprint(photo.path);
    const { directory } = await ensureManagedDirectory(folder, 'favorites', true);
    const copied = await copyOriginal(photo, directory, verifyPhoto, { reuseExisting: false });
    const copiedFingerprint = await fingerprint(copied.path);
    if (copiedFingerprint.hash !== originalFingerprint.hash || copiedFingerprint.size !== originalFingerprint.size) {
      throw failure(new Error('收藏副本的内容发生变化。'), photo.name, photo.path, copied.path);
    }
    const record = {
      id: randomUUID(), name: photo.name, originalPath: photo.path, originalFingerprint,
      path: copied.path, fingerprint: copiedFingerprint, createdAt: new Date().toISOString(),
    };
    try {
      await this.edit(folder, (settings) => {
        settings.favoriteCopies.push(record);
        settings.favorites = settings.favorites.filter((name) => name !== photo.name);
        settings.managedDirectories = [...new Set([...(settings.managedDirectories ?? []), 'favorites'])];
      });
    } catch (error) {
      if (await matchesFingerprint(copied.path, copiedFingerprint).catch(() => false)) {
        await fs.unlink(copied.path).catch(() => {});
      }
      throw failure(error, photo.name, photo.path, copied.path);
    }
    return { record, created: true };
  }

  async removeFavorite(folder, record) {
    await this.#requireVerified(record, folder, 'favorites');
    await this.recycle(record.path);
    await this.edit(folder, (settings) => {
      settings.favoriteCopies = settings.favoriteCopies.filter(({ id }) => id !== record.id);
    });
  }

  async moveToRecent(folder, photo, previous) {
    const { directory } = await ensureManagedDirectory(folder, 'recent', true);
    const target = await availablePath(directory, photo.name);
    const originalFingerprint = await fingerprint(photo.path);
    const favorite = await this.favoriteFor(folder, photo);
    const id = previous?.id ?? randomUUID();
    const record = {
      id, lineageId: previous?.lineageId ?? photo.lineageId ?? id, name: previous?.name ?? photo.name,
      originalPath: previous?.originalPath ?? photo.path, originalFingerprint,
      favoriteId: favorite?.id ?? previous?.favoriteId,
      movedAt: previous?.movedAt ?? new Date().toISOString(),
      path: target,
    };
    const result = await this.#move(folder, { kind: 'delete', from: photo.path, to: target, originalFingerprint, record });
    return {
      record: this.source(folder).recent.find(({ id }) => id === record.id) ?? result.record,
      warning: result.warning,
    };
  }

  async restore(folder, record) {
    if (!within(record.originalPath, folder)) throw new Error('原路径不在当前目录内。');
    await this.#requireVerified(record, folder, 'recent');
    const target = await availablePath(folder, path.basename(record.originalPath));
    const result = await this.#move(folder, { kind: 'restore', from: record.path, to: target, originalFingerprint: record.fingerprint, record });
    return { path: target, fingerprint: result.fingerprint, warning: result.warning };
  }

  async recover(folder) {
    const journal = [...this.source(folder).pendingMoves];
    const warnings = [];
    for (const entry of journal) {
      try {
        const { directory } = await ensureManagedDirectory(folder, 'recent');
        const movingIn = entry.kind === 'delete';
        if (!within(entry.from, movingIn ? folder : directory) || !within(entry.to, movingIn ? directory : folder)) {
          throw new Error('记录路径超出照片目录。');
        }
        if (entry.fingerprint && await matchesFingerprint(entry.to, entry.fingerprint)) {
          if (await matchesFingerprint(entry.from, entry.originalFingerprint)) {
            await fs.unlink(entry.to);
            await this.#discard(folder, entry.id);
          } else {
            await this.#finalize(folder, entry);
          }
        } else {
          await this.#discard(folder, entry.id);
          if (!await matchesFingerprint(entry.from, entry.originalFingerprint)) throw new Error('原路径和目标路径都无法核验，请检查文件位置。');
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
        if (within(record.path, directory) && await matchesFingerprint(record.path, record.fingerprint)) candidates.push(record);
      } catch (error) {
        failed.push({ id: record.id, name: record.name, error: error.message });
      }
    }

    const tracked = new Set(candidates.map((record) => pathKey(path.basename(record.path))));
    const now = await fs.readdir(directory);
    const previouslyVerified = await Promise.all(candidates.map(async (record) => identityAt(await probe(record.path), record.fingerprint)));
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
          await this.recycle(record.path);
          cleared.push(record.id);
        } catch (error) {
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
    const active = exists && within(record.path, directory) && identityAt(await probe(record.path), record.fingerprint);
    return managedEntry(record, type, active);
  }

  async #requireVerified(record, folder, type) {
    const { directory, exists } = await ensureManagedDirectory(folder, type);
    if (!exists || !within(record.path, directory) || !await matchesFingerprint(record.path, record.fingerprint)) {
      throw new Error(`无法核验「${record.name}」的归属或内容，请检查：${record.path}`);
    }
  }

  async #move(folder, details) {
    const entry = { ...details, id: randomUUID() };
    await this.edit(folder, (settings) => { settings.pendingMoves.push(structuredClone(entry)); });
    let moved = false;
    let destinationCreated = false;
    try {
      const { from, to, originalFingerprint } = entry;
      await copyExclusive(from, to);
      destinationCreated = true;
      entry.fingerprint = await fingerprint(to);
      if (entry.fingerprint.hash !== originalFingerprint.hash || entry.fingerprint.size !== originalFingerprint.size) {
        throw new Error('目标内容与原照片不一致。');
      }
      await this.edit(folder, (settings) => {
        settings.pendingMoves = settings.pendingMoves.map((pending) => pending.id === entry.id ? structuredClone(entry) : pending);
      });
      if (!await matchesFingerprint(from, originalFingerprint)) throw new Error('原照片在移动期间发生变化。');
      await fs.unlink(from);
      moved = true;
      try {
        await this.#finalize(folder, entry);
      } catch (error) {
        return { ...entry, record: { ...entry.record, fingerprint: entry.fingerprint }, warning: failure(error, entry.record.name, from, to).message };
      }
      return entry;
    } catch (error) {
      if (!moved) {
        const ownedDestination = destinationCreated && entry.fingerprint && await matchesFingerprint(entry.to, entry.fingerprint).catch(() => false);
        if (ownedDestination) await fs.unlink(entry.to).catch(() => {});
        await this.#discard(folder, entry.id).catch(() => {});
      }
      throw failure(error, entry.record.name, entry.from, entry.to);
    }
  }

  async #discard(folder, id) {
    await this.edit(folder, (settings) => { settings.pendingMoves = settings.pendingMoves.filter((entry) => entry.id !== id); });
  }

  async #finalize(folder, entry) {
    await this.edit(folder, (settings) => {
      settings.pendingMoves = settings.pendingMoves.filter(({ id }) => id !== entry.id);
      const previous = settings.recent.filter(({ id }) => id !== entry.record.id);
      settings.recent = entry.kind === 'delete' ? [...previous, { ...entry.record, fingerprint: entry.fingerprint }] : previous;
      if (entry.kind === 'delete') settings.managedDirectories = [...new Set([...(settings.managedDirectories ?? []), 'recent'])];
      if (entry.kind === 'restore' && entry.record.favoriteId) {
        settings.favoriteCopies = settings.favoriteCopies.map((record) => record.id === entry.record.favoriteId
          ? { ...record, originalPath: entry.to, originalFingerprint: entry.fingerprint }
          : record);
      }
    });
  }
}

module.exports = { ManagedLibrary, managedEntry, media };
