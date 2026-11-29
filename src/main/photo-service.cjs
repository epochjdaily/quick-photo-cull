const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_SHORTCUTS, defaultShortcuts, validateGroupShortcuts, validateShortcuts } = require('../shared/shortcuts.cjs');
const { normalizePreferences } = require('../shared/preferences.cjs');
const { SettingsStore, sourceSettings } = require('./settings-store.cjs');
const { copyAsset, pathKey, probe, resolveGroupDirectory, validateGroupConfig } = require('./group-copy.cjs');
const { MANAGED, fileIdentity, fingerprint, identityAt, matchesFingerprint, sameIdentity } = require('./managed-files.cjs');
const { ManagedLibrary, managedEntry, media } = require('./managed-library.cjs');
const { assetFiles, formatFor, scanAssets, verifyAsset, verifyMember } = require('./photo-assets.cjs');
const { readPhotoMetadata } = require('./photo-metadata.cjs');
const { exportSidecars } = require('./xmp-export.cjs');
const { SourceHistory, canonicalDirectory, isKnownDirectory } = require('./source-history.cjs');

const naturalOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const defaultView = { sort: 'name', direction: 'asc', filter: 'all' };

function validView({ sort, direction, filter }) {
  return ['name', 'capturedAt', 'size'].includes(sort) && ['asc', 'desc'].includes(direction) &&
    ['all', 'unprocessed', 'favorite', 'grouped'].includes(filter);
}

function compareNames(first, second) {
  return naturalOrder.compare(first, second) || (first === second ? 0 : first < second ? -1 : 1);
}

function publicPhoto(photo) {
  const { id, name, path: file, favorite, favoritePending } = photo;
  const relativeName = path.relative(photo.folder, file);
  const companions = photo.companions.map((part) => ({ path: part.path, name: part.name, ext: path.extname(part.path).toLowerCase() }));
  const format = formatFor(file, companions);
  const grouped = [...photo.grouped];
  const size = photo.identity ? Number(photo.identity.size) : null;
  const mtimeMs = photo.identity ? Number(photo.identity.mtimeNs) / 1e6 : null;
  return { id, name, path: file, relativeName, relativePath: relativeName, favorite, favoritePending,
    grouped, groupShortcuts: grouped, size, mtimeMs, modifiedAt: mtimeMs, format, formatLabel: format, companions, ...media(id) };
}

async function mapBounded(items, mapper) {
  const result = [];
  for (let index = 0; index < items.length; index += 24) result.push(...await Promise.all(items.slice(index, index + 24).map(mapper)));
  return result;
}

function fileFailure(item, error) {
  return { id: item.id, name: item.name, path: item.path, error: error.message };
}

function sameAsset(current, earlier) {
  const before = assetFiles(earlier);
  const after = assetFiles(current);
  return before.length === after.length && after.every((part, index) => (
    pathKey(part.path) === pathKey(before[index].path) && before[index].identity && identityAt(part.identity, fileIdentity(before[index].identity))
  ));
}

class PhotoService {
  #store;
  #library;
  #sourceHistory;
  #platform;
  #session;
  #openVersion = 0;
  #queues = new Map();
  #histories = new Map();

  constructor({ dataDir, trashItem, platform = process.platform }) {
    this.#platform = platform;
    this.#store = new SettingsStore(dataDir, platform);
    this.#library = new ManagedLibrary(this.#store, trashItem);
    this.#sourceHistory = new SourceHistory(this.#store);
  }

  async getShortcuts() {
    return { ...(await this.#store.read()).shortcuts };
  }

  async getPreferences() {
    return normalizePreferences((await this.#store.read()).preferences);
  }

  async savePreferences(patch) {
    return this.#store.update((settings) => {
      const current = normalizePreferences(settings.preferences);
      settings.preferences = normalizePreferences({ ...current, ...patch });
      return { ...settings.preferences };
    });
  }

  getSessionPhotos() {
    return [...this.#currentSession().photos.values()].map(publicPhoto)
      .sort((left, right) => compareNames(left.relativeName, right.relativeName));
  }

  async setView(options) {
    const folder = this.#currentSession().path;
    return this.#enqueue(folder, async () => {
      const session = this.#currentSession();
      if (session.path !== folder) throw new Error('文件夹已切换。');
      const { sort, direction, filter } = { ...session.view, ...options };
      const view = { sort, direction, filter };
      if (!validView(view)) throw new Error('排序或筛选选项无效。');
      const photos = await this.#projectPhotos(session, view, normalizePreferences(this.#store.current.preferences));
      if (session !== this.#session) throw new Error('文件夹已切换。');
      const counts = this.#counts(session);
      if (sort !== session.view.sort || direction !== session.view.direction || filter !== session.view.filter) {
        this.#sourceHistory.rememberView(folder, view, counts, photos.length);
      }
      session.view = view;
      return { photos, view: { ...view }, ...counts };
    });
  }

  async #projectPhotos(session, view, preferences, selectedPath) {
    const filters = { favorite: (photo) => photo.favorite, grouped: (photo) => photo.grouped.length > 0,
      unprocessed: (photo) => !photo.favorite && !photo.grouped.length };
    const filter = preferences.hideProcessed && view.filter === 'all' ? 'unprocessed' : view.filter;
    const matches = filters[filter];
    const photos = [...session.photos.values()].map(publicPhoto).filter((photo) => !matches || matches(photo) ||
      photo.path === selectedPath || photo.companions.some((part) => part.path === selectedPath));
    if (view.sort === 'capturedAt') await mapBounded(photos, async (photo) => {
      const source = session.photos.get(photo.id);
      if (source.capturedAt === undefined) {
        const metadata = await verifyMember(source).then(() => readPhotoMetadata(source.path, { includeDimensions: false })).catch(() => null);
        source.capturedAt = metadata?.capturedAt ?? null;
      }
      photo.capturedAt = source.capturedAt;
    });
    const value = (photo) => view.sort === 'size' ? photo.size ?? 0 : Date.parse(photo.capturedAt) || photo.mtimeMs || 0;
    const direction = view.direction === 'asc' ? 1 : -1;
    photos.sort((left, right) => direction * ((view.sort === 'name' ? 0 : value(left) - value(right)) ||
      compareNames(left.relativeName, right.relativeName)));
    return photos;
  }

  #counts(session) {
    const { recent, favorites, favoriteCopies } = this.#library.source(session.path);
    return { totalCount: session.photos.size, deletedCount: recent.length, favoriteCount: favorites.length + favoriteCopies.length };
  }

  listRecentFolders() {
    return this.#sourceHistory.list({ check: true });
  }

  recentFolderStatus(folder) {
    return this.#sourceHistory.status(folder);
  }

  removeRecentFolder(folder) {
    return this.#sourceHistory.remove(folder);
  }

  rememberPosition(input) {
    const session = this.#session;
    if (!session || input?.path !== session.path) return this.#sourceHistory.list();
    return this.#sourceHistory.remember(session.path, input, session.view, this.#counts(session));
  }

  flushPositions() {
    return this.#sourceHistory.flush();
  }

  getStageIdentity(id) {
    const photo = this.#findPhoto(id);
    const files = assetFiles(photo).map((part) => {
      if (!part.identity) throw new Error(`无法核验源照片：${part.name}`);
      return { path: part.path, identity: fileIdentity(part.identity) };
    });
    return { id, relativeName: path.relative(photo.folder, photo.path), files, favorite: photo.favorite, groups: [...photo.grouped] };
  }

  async resolveStagedPhoto(relativeName, snapshot) {
    const session = this.#currentSession();
    const stored = snapshot?.files ?? snapshot;
    const photo = [...session.photos.values()].find((item) => pathKey(path.relative(item.folder, item.path)) === pathKey(relativeName));
    if (!photo || !Array.isArray(stored)) throw new Error(`暂存照片已不在目录中：${relativeName}`);
    const files = assetFiles(photo);
    if (stored.length !== files.length) throw new Error(`暂存照片的配对文件已改变：${relativeName}`);
    await Promise.all(files.map(async (part) => {
      const old = stored.find((item) => item?.path && pathKey(item.path) === pathKey(part.path));
      if (!old || !identityAt(await verifyMember(part), old.identity)) throw new Error(`暂存期间源照片已改变：${part.name}`);
    }));
    return publicPhoto(photo);
  }

  getStageGroupTarget(shortcut) {
    return this.#groupFor(this.#currentSession().path, String(shortcut));
  }

  async exportXmp(stagedItems = []) {
    const session = this.#currentSession();
    return this.#enqueue(session.path, async () => {
      const stored = this.#library.source(session.path);
      const staged = new Map(stagedItems.map((item) => [pathKey(item.relativeName), item]));
      const marked = new Map();
      function mark(file, rating, labels = []) {
        if (rating === null && !labels.length) return;
        const key = path.join(path.dirname(file), path.parse(file).name.normalize('NFC').toLowerCase());
        const previous = marked.get(pathKey(key));
        if (!previous) marked.set(pathKey(key), { file, rating, labels: [...new Set(labels)] });
        else {
          if (rating === -1 || previous.rating === null) previous.rating = rating;
          previous.labels = [...new Set([...previous.labels, ...labels])];
        }
      }
      for (const photo of session.photos.values()) {
        const item = staged.get(pathKey(path.relative(session.path, photo.path)));
        const favorite = item?.favorite ?? photo.favorite;
        const labels = [...photo.grouped, ...(item?.groups ?? [])].map((shortcut) => stored.groups.bindings[shortcut]).filter(Boolean);
        mark(photo.path, item?.markedDelete ? -1 : favorite ? 5 : null, labels);
      }
      for (const record of stored.recent) mark(record.originalPath, -1);
      return exportSidecars(session.path, marked.values());
    });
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

  async openFolder(folderPath, { known = false, selectedPath } = {}) {
    if (typeof folderPath !== 'string' || !path.isAbsolute(folderPath)) throw new Error('请选择有效的源文件夹。');
    const openVersion = ++this.#openVersion;
    const [selected] = await Promise.all([canonicalDirectory(folderPath), this.#store.read(), this.flushPositions()]);
    if (!selected || (known && pathKey(selected) !== pathKey(folderPath))) throw new Error('原文件夹已不可用，请重新选择。');
    const parent = path.dirname(selected);
    const parentState = this.#library.source(parent);
    const managedView = Object.entries(MANAGED).find(([type, name]) => path.basename(selected) === name &&
      (parentState.managedDirectories?.includes(type) || (type === 'recent' && (parentState.recent.length || parentState.pendingMoves.length)) ||
        (type === 'favorites' && parentState.favoriteCopies.length)))?.[0] ?? null;
    const folder = managedView ? parent : selected;

    return this.#enqueue(folder, async () => {
      if (openVersion !== this.#openVersion) throw new Error('文件夹切换已取消。');
      const previous = this.#session?.path === folder ? this.#session : undefined;
      const { snapshot, session } = await this.#scanFolder(folder, { previous, managedView, selectedPath });
      if (openVersion !== this.#openVersion) throw new Error('文件夹切换已取消。');
      const recentFolders = await this.#sourceHistory.touch(folder, snapshot, snapshot.photos.length);
      if (openVersion !== this.#openVersion) throw new Error('文件夹切换已取消。');
      this.#session = session;
      return { ...snapshot, recentFolders };
    });
  }

  async refreshFolder() {
    const previous = this.#currentSession();
    return this.#enqueue(previous.path, async () => {
      if (previous !== this.#session) throw new Error('文件夹已切换。');
      if (!await isKnownDirectory(previous.path)) throw new Error('原文件夹已不可用，请重新选择。');
      const { snapshot, session } = await this.#scanFolder(previous.path, { previous, managedView: previous.managedView });
      const recentFolders = await this.#sourceHistory.list();
      if (previous !== this.#session) throw new Error('文件夹已切换。');
      this.#session = session;
      return { ...snapshot, recentFolders };
    });
  }

  closeFolder() {
    this.#openVersion++;
    this.#session = undefined;
  }

  #scanOptions(preferences, groups) {
    const exclude = groups.outputRoot ? Object.values(groups.bindings).map((name) => path.join(groups.outputRoot, name)) : [];
    return { ...preferences, exclude };
  }

  getWatchOptions() {
    if (!this.#session) return null;
    const preferences = normalizePreferences(this.#store.current.preferences);
    if (!preferences.watchFolder) return null;
    return this.#scanOptions(preferences, this.#library.source(this.#session.path).groups);
  }

  async #scanFolder(folder, { previous, managedView, selectedPath }) {
    const warnings = await this.#library.recover(folder);
    const preferences = normalizePreferences(this.#store.current.preferences);
    const groups = this.#library.source(folder).groups;
    const assets = await scanAssets(folder, this.#scanOptions(preferences, groups), compareNames);
    const previousByPath = new Map([...(previous?.photos.values() ?? [])].map((photo) => [pathKey(photo.path), photo]));
    const photos = await mapBounded(assets, async ({ file, companions }) => {
      const photo = this.#newPhoto(folder, file, undefined, companions);
      await verifyAsset(photo).catch(() => {});
      const earlier = previousByPath.get(pathKey(file));
      if (earlier && sameAsset(photo, earlier)) {
        photo.id = earlier.id;
        photo.lineageId = earlier.lineageId;
        photo.capturedAt = earlier.capturedAt;
      }
      return photo;
    });
    const byName = new Map(photos.map((photo) => [path.relative(folder, photo.path), photo]));
    warnings.push(...await this.#migrateFavorites(folder, byName));
    const current = this.#library.source(folder);
    const legacy = new Set(current.favorites);
    const favoritesByPath = new Map();
    for (const favorite of current.favoriteCopies) {
      const key = pathKey(favorite.originalPath);
      if (!favoritesByPath.has(key)) favoritesByPath.set(key, []);
      favoritesByPath.get(key).push(favorite.originalFingerprint);
    }
    for (const [name, photo] of byName) {
      const pending = legacy.has(name);
      const fingerprints = favoritesByPath.get(pathKey(photo.path)) ?? [];
      photo.favorite = pending || fingerprints.some((item) => identityAt(photo.identity, item));
      photo.favoritePending = pending;
    }
    const copiesByPath = new Map();
    for (const copy of current.groupCopies ?? []) {
      const key = pathKey(copy.originalPath);
      if (!copiesByPath.has(key)) copiesByPath.set(key, []);
      copiesByPath.get(key).push(copy);
    }
    await mapBounded(photos.filter((photo) => copiesByPath.has(pathKey(photo.path))), async (photo) => {
      const candidates = copiesByPath.get(pathKey(photo.path));
      for (const copy of candidates) {
        const groupMatches = copy.outputRoot === current.groups.outputRoot && copy.name === current.groups.bindings[copy.shortcut];
        if (groupMatches && identityAt(photo.identity, copy.originalFingerprint) &&
            (await Promise.all(copy.files.map(async (entry) => identityAt(await probe(entry.path).catch(() => null), entry.fingerprint)))).every(Boolean)) {
          photo.grouped.add(copy.shortcut);
        }
      }
    });

    const saved = this.#sourceHistory.get(folder);
    const view = previous?.view ?? { ...defaultView, ...saved.view };
    const session = { path: folder, photos: new Map(photos.map((photo) => [photo.id, photo])),
      view: validView(view) ? view : { ...defaultView }, managedView };
    const projection = await this.#projectPhotos(session, session.view, preferences, selectedPath);
    const snapshot = { path: folder, photos: projection, groups: structuredClone(current.groups), shortcuts: { ...this.#store.current.shortcuts },
      preferences, view: { ...session.view }, resume: saved.resume, managedView, warnings, undo: this.#undoState(folder),
      ...this.#counts(session) };
    return { snapshot, session };
  }

  async saveGroups(config) {
    const folder = this.#currentSession().path;
    return this.#enqueue(folder, async () => {
      const previousGroups = this.#library.source(folder).groups;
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
      if (this.#session?.path === folder) {
        for (const photo of this.#session.photos.values()) {
          photo.grouped = new Set([...photo.grouped].filter((key) => previousGroups.outputRoot === groups.outputRoot &&
            previousGroups.bindings[key] === groups.bindings[key]));
        }
      }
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
        const preferences = normalizePreferences(this.#store.current.preferences);
        await verifyAsset(photo);
        const target = await resolveGroupDirectory(outputRoot, name, photo.folder);
        const copied = await copyAsset(assetFiles(photo, preferences.rawCopyScope), target, verifyMember, { strategy: preferences.copyStrategy });
        const files = await Promise.all(copied.files.map(async (file) => ({ ...file, fingerprint: await fingerprint(file.path) })));
        const groupRecord = { id: randomUUID(), shortcut: key, name, outputRoot, originalPath: photo.path,
          originalFingerprint: fileIdentity(photo.identity), files };
        photo.grouped.add(key);
        const value = { id, shortcut: key, digit: key, ...copied, grouped: [...photo.grouped] };
        try {
          await this.#library.edit(photo.folder, (settings) => {
            settings.groupCopies = [...(settings.groupCopies ?? []).filter((entry) =>
              !(entry.shortcut === key && pathKey(entry.originalPath) === pathKey(photo.path))), groupRecord];
          });
        } catch (error) {
          value.warning = `文件已复制，分组标记未保存：${error.message}`;
        }
        const created = files.filter((part) => part.status === 'copied');
        if (!created.length) return { value };
        return { value, action: { kind: 'copy', files: created, groupRecord, context: { photoId: id, shortcut: key, path: copied.path, sourcePath: photo.path } } };
      } catch (error) {
        throw new Error(`复制到「${name}」失败：${error.message}`, { cause: error });
      }
    });
  }

  async toggleFavorite(id) {
    const photo = this.#findPhoto(id);
    return this.#operate(photo.folder, `收藏 ${photo.name}`, async (slot) => {
      await verifyAsset(photo);
      const earlier = await this.#library.favoriteFor(photo.folder, photo);
      if (earlier) {
        slot.label = `取消收藏 ${photo.name}`;
        await this.#library.removeFavorite(photo.folder, earlier);
        photo.favorite = false;
        return { value: { id, favorite: false }, action: { kind: 'unfavorite', items: [{ record: earlier, photo }] } };
      }
      const result = await this.#library.addFavorite(photo.folder, photo, normalizePreferences(this.#store.current.preferences));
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
      const warnings = options.retry ? await this.#migrateFavorites(folder, new Map([...session.photos.values()].map((photo) => [path.relative(folder, photo.path), photo]))) : [];
      const result = await this.#library.favorites(folder);
      return { ...result, warnings, undo: this.#undoState(folder), ...this.#counts(session) };
    });
  }

  async listRecent() {
    const session = this.#currentSession();
    const folder = session.path;
    return this.#enqueue(folder, async () => {
      const warnings = await this.#library.recover(folder);
      return { ...await this.#library.recent(folder), warnings, undo: this.#undoState(folder), ...this.#counts(session) };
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
    const session = this.#currentSession();
    const folder = session.path;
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
      return { ...result, undo: this.#undoState(folder), ...this.#counts(session) };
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
            const result = await this.#library.addFavorite(folder, photo, normalizePreferences(this.#store.current.preferences));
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
    const session = this.#currentSession();
    const folder = session.path;
    const slot = this.#history(folder).findLast((entry) => !entry.reserved);
    if (!slot) return { ...this.#emptyUndo(), undo: null, ...this.#counts(session) };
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
      return { ...result, undo: this.#undoState(folder), ...this.#counts(session) };
    });
  }

  getUndo() {
    return this.#session ? this.#undoState(this.#session.path) : null;
  }

  async getPreviewPath(id) {
    const session = this.#currentSession();
    const photo = session.photos.get(id);
    if (!photo) return this.#library.preview(session.path, id);
    await verifyMember(photo);
    return photo.path;
  }

  async getExternalPhotoPath(id) {
    const session = this.#currentSession();
    if (!await isKnownDirectory(session.path)) throw new Error('原文件夹已不可用，请重新选择。');
    const file = await this.getPreviewPath(id);
    const resolved = await fs.realpath(file);
    if (session !== this.#session || pathKey(resolved) !== pathKey(file)) {
      throw new Error('照片所在的位置已改变，请重新定位照片。');
    }
    return file;
  }

  #newPhoto(folder, file, id = randomUUID(), companions = []) {
    return { id, name: path.basename(file), folder, path: file, favorite: false, favoritePending: false, grouped: new Set(),
      companions: companions.map((part) => ({ name: path.basename(part), folder, path: part })) };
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
      const counts = this.#session?.path === folder ? this.#counts(this.#session) : {};
      return { ...outcome.value, undo: this.#undoState(folder), ...counts };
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
        const result = await this.#library.addFavorite(folder, photo, normalizePreferences(this.#store.current.preferences));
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
    const info = await verifyAsset(photo);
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
        const photo = this.#newPhoto(folder, moved.path, photoId, moved.members?.slice(1).map((part) => part.to));
        await verifyAsset(photo);
        photo.lineageId = record.lineageId ?? record.id;
        photo.favorite = Boolean(await this.#library.favoriteFor(folder, photo));
        const { groups, groupCopies = [] } = this.#library.source(folder);
        for (const copy of groupCopies) {
          if (pathKey(copy.originalPath) === pathKey(photo.path) && copy.outputRoot === groups.outputRoot && copy.name === groups.bindings[copy.shortcut] &&
              identityAt(photo.identity, copy.originalFingerprint)) photo.grouped.add(copy.shortcut);
        }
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
      try {
        for (const record of action.files) {
          const directory = path.dirname(record.path);
          if (pathKey(await fs.realpath(directory)) !== pathKey(directory) || !await matchesFingerprint(record.path, record.fingerprint)) {
            throw new Error(`分类副本已被替换或改写，请检查：${record.path}`);
          }
        }
        await this.#library.recycleTogether(action.files);
        const { groupRecord } = action;
        await this.#library.edit(folder, (settings) => { settings.groupCopies = (settings.groupCopies ?? []).filter((entry) => entry.id !== groupRecord.id); });
        if (this.#session?.path === folder) {
          const photo = [...this.#session.photos.values()].find((item) => pathKey(item.path) === pathKey(groupRecord.originalPath));
          photo?.grouped.delete(groupRecord.shortcut);
        }
        return [];
      } catch (error) {
        if (error.recoveredFingerprints?.length) {
          const recovered = new Map(error.recoveredFingerprints.map((part) => [pathKey(part.path), part.fingerprint]));
          for (const file of action.files) file.fingerprint = recovered.get(pathKey(file.path)) ?? file.fingerprint;
          await this.#library.edit(folder, (settings) => {
            settings.groupCopies = (settings.groupCopies ?? []).map((entry) => entry.id !== action.groupRecord.id ? entry : {
              ...entry, files: entry.files.map((file) => ({ ...file, fingerprint: recovered.get(pathKey(file.path)) ?? file.fingerprint })),
            });
          }).catch(() => {});
        }
        result.failed.push(fileFailure(action.files[0], error));
        return action.files;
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
            const preferences = normalizePreferences(this.#store.current.preferences);
            const recreated = await this.#library.addFavorite(folder, current || photo, { ...preferences,
              rawCopyScope: record.rawCopyScope ?? preferences.rawCopyScope, copyStrategy: record.copyStrategy ?? preferences.copyStrategy });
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
