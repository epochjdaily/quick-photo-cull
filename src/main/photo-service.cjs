const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_SHORTCUTS, defaultShortcuts, validateGroupShortcuts, validateShortcuts } = require('../shared/shortcuts.cjs');
const { normalizePreferences } = require('../shared/preferences.cjs');
const { DEFAULT_VIEW: defaultView, comparePhotoNames: compareNames, compareViewPhotos, matchesRating, mergeWorkspaceView: mergedView,
  sameWorkspaceView, validWorkspaceView: validView } = require('../shared/workspace-view.cjs');
const { SettingsStore, sourceSettings } = require('./settings-store.cjs');
const { copyAsset, pathKey, probe, resolveGroupDirectory, validateGroupConfig } = require('./group-copy.cjs');
const { MANAGED, fileIdentity, fingerprint, identityAt, matchesFingerprint, sameIdentity } = require('./managed-files.cjs');
const { ManagedLibrary, managedEntry, media } = require('./managed-library.cjs');
const { assetFiles, filesForFormat, formatFor, scanAssets, scanLeafAssets, verifyAsset, verifyMember } = require('./photo-assets.cjs');
const { addIndexedPhoto, applyIndexedRating, buildRatingIndex, emptyRating, hasLegacyRating, hasRatingRecords,
  memberRatings, migrateLegacyRatings, ratingKey, ratingMatchCount, removeIndexedPhoto, replaceIndexedPhotos, restoreRating, restoredMemberRatings,
  sameRating, updatedRating, validateRatingChanges } = require('./photo-ratings.cjs');
const { RatingStore } = require('./rating-store.cjs');
const { readPhotoMetadata } = require('./photo-metadata.cjs');
const { prepareOriginalExport } = require('./original-export.cjs');
const { isRawFile } = require('./raw-preview.cjs');
const { exportSidecars } = require('./xmp-export.cjs');
const { changeLimit } = require('./folder-watch.cjs');
const { SourceHistory, canonicalDirectory, isKnownDirectory } = require('./source-history.cjs');

function effectiveFormat(view) {
  return view.workspace === 'stars' ? view.format : 'all';
}

function viewForDrop(session, selectedPath) {
  const { view } = session;
  if (!selectedPath || session.managedView || view.workspace !== 'stars') return view;
  const photo = session.photos.values().find((asset) => asset.path === selectedPath ||
    asset.companions.some((member) => member.path === selectedPath));
  if (!photo) return view;

  let format = view.format;
  if (filesForFormat(photo, format)[0]?.path !== selectedPath) {
    if (isRawFile(selectedPath)) format = 'raw';
    else format = filesForFormat(photo, 'jpg')[0]?.path === selectedPath ? 'jpg' : 'all';
  }
  return matchesRating(photo, view) ? { ...view, format } : { ...view, format, stage: 'all', ratingFilter: 'all' };
}

/**
 * @typedef {{id: string, name: string, path: string, relativeName: string, relativePath: string,
 *   favorite: boolean, favoritePending: boolean, grouped: string[], groupShortcuts: string[],
 *   size: number|null, mtimeMs: number|null, modifiedAt: number|null, format: string, formatLabel: string,
 *   companions: {path: string, name: string, ext: string}[], memberFormats: string[], previewName: string,
 *   previewFormat: string, embeddedPreview: boolean, rating: 0|1|2|3, skipped: boolean,
 *   reviewed: {first: boolean, second: boolean, third: boolean}, ratingConflict: boolean,
 *   url: string, previewUrl: string, thumbnailUrl: string}} PhotoDTO
 */

/** @returns {PhotoDTO} */
function publicPhoto(photo, formatScope = 'all') {
  const { id, name, path: file, favorite, favoritePending } = photo;
  const relativeName = path.relative(photo.folder, file);
  const companions = photo.companions.map((part) => ({ path: part.path, name: part.name, ext: path.extname(part.path).toLowerCase() }));
  const format = formatFor(file, companions);
  const grouped = [...photo.grouped];
  const representative = filesForFormat(photo, formatScope)[0] ?? photo;
  const size = representative.identity ? Number(representative.identity.size) : null;
  const mtimeMs = representative.identity ? Number(representative.identity.mtimeNs) / 1e6 : null;
  const mediaId = representative !== photo ? `${id}~${formatScope}` : id;
  return { id, name, path: file, relativeName, relativePath: relativeName, favorite, favoritePending,
    grouped, groupShortcuts: grouped, size, mtimeMs, modifiedAt: mtimeMs, format, formatLabel: format, companions,
    memberFormats: assetFiles(photo).map(({ path: member }) => formatFor(member)),
    previewName: representative.name, previewFormat: formatFor(representative.path), embeddedPreview: isRawFile(representative.path),
    rating: photo.rating, skipped: photo.skipped, reviewed: { ...photo.reviewed }, ratingConflict: Boolean(photo.ratingConflict), ...media(mediaId) };
}

/**
 * @typedef {{id: string, photo: (PhotoDTO & {capturedAt?: string|null})|null}} RatingPhotoPatch
 * @typedef {{path: string, view: ReturnType<typeof mergedView>, patches: RatingPhotoPatch[],
 *   starCounts: ReturnType<typeof buildRatingIndex>['counts']['all'], canUndoRating: boolean}} RatingDelta
 */

async function mapBounded(items, mapper, onBatch) {
  const result = [];
  for (let index = 0; index < items.length; index += 24) {
    result.push(...await Promise.all(items.slice(index, index + 24).map(mapper)));
    onBatch?.(result.length);
  }
  return result;
}

function anchorIndex(photos, anchor) {
  if (!anchor) return 0;
  const indexes = new Map(photos.map((photo, index) => [pathKey(photo.relativeName), index]));
  for (const name of [anchor.relativeName, ...anchor.next, ...anchor.previous]) {
    const index = indexes.get(pathKey(name));
    if (index !== undefined) return index;
  }
  return Math.min(anchor.index, photos.length - 1);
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

function scanScope({ includeSubdirectories, maxDepth = 5, pairRawWithJpg, exclude }) {
  return JSON.stringify([includeSubdirectories, maxDepth, pairRawWithJpg, exclude.map(pathKey).sort()]);
}

class PhotoService {
  #store;
  #ratings;
  #library;
  #sourceHistory;
  #platform;
  #session;
  #openVersion = 0;
  #queues = new Map();
  #histories = new Map();
  #batchScopes = new Map();
  #previewVerifications = new WeakMap();
  #ratingHistories = new Map();

  constructor({ dataDir, trashItem, platform = process.platform, onRatingSaveError }) {
    this.#platform = platform;
    this.#store = new SettingsStore(dataDir, platform);
    this.#ratings = new RatingStore(dataDir, this.#store, { onSaveError: onRatingSaveError });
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
    return [...this.#currentSession().photos.values()].map((photo) => publicPhoto(photo))
      .sort((left, right) => compareNames(left.relativeName, right.relativeName));
  }

  async setView(options, { onCaptureProgress } = {}) {
    const session = this.#currentSession();
    return this.#enqueue(session.path, async () => {
      if (session !== this.#session) throw new Error('文件夹已切换。');
      const view = mergedView(session.view, options);
      if (!validView(view)) throw new Error('排序或筛选选项无效。');
      const snapshot = await this.#viewSnapshot(session, view, undefined, onCaptureProgress);
      if (session !== this.#session) throw new Error('文件夹已切换。');
      if (!sameWorkspaceView(view, session.view)) {
        this.#sourceHistory.rememberView(session.path, view, snapshot, snapshot.photos.length);
      }
      session.view = view;
      return snapshot;
    });
  }

  ratePhotos(request) {
    const changes = validateRatingChanges(request);
    return this.#inRatingWorkspace(request, async (session) => {
      const targets = changes.map((change) => {
        const photo = this.#findPhoto(change.id);
        if (!filesForFormat(photo, session.view.format).length) throw new Error(`照片不在当前格式中：${photo.name}`);
        return { photo, state: updatedRating(photo, change) };
      }).filter(({ photo, state }) => photo.ratingConflict || !sameRating(photo, state));
      if (!targets.length) return { ...await this.#ratingDelta(session, []), changedRatingIds: [] };
      if (!await isKnownDirectory(session.path)) throw new Error('原文件夹已不可用，请重新选择。');
      await mapBounded(targets, ({ photo }) => this.#verifyReadyAsset(photo));
      const records = targets.flatMap(({ photo, state }) => memberRatings(photo, state));
      const { ratings, earlier } = await this.#ratings.update(session.path, records);
      if (!earlier.length) return { ...await this.#ratingDelta(session, []), changedRatingIds: [] };
      const changedRatingIds = this.#applySavedRatings(session, ratings, records);
      const history = this.#ratingHistories.get(session.path) ?? [];
      const updated = new Map(records.map(({ key, record }) => [key, record.identity]));
      history.push(earlier.map((entry) => ({ ...entry, identity: updated.get(entry.key) })));
      this.#ratingHistories.set(session.path, history);
      return { ...await this.#ratingDelta(session, changedRatingIds), changedRatingIds };
    });
  }

  undoRating(request) {
    return this.#inRatingWorkspace(request, async (session) => {
      const history = this.#ratingHistories.get(session.path);
      const earlier = history?.at(-1);
      if (!earlier) return { ...await this.#ratingDelta(session, []), ratingUndoIds: [] };
      const { ratings } = await this.#ratings.update(session.path, earlier);
      history.pop();
      const ratingUndoIds = this.#applySavedRatings(session, ratings, earlier);
      return { ...await this.#ratingDelta(session, ratingUndoIds), ratingUndoIds };
    });
  }

  prepareOriginalExport(request) {
    return this.#inRatingWorkspace(request, (session) => prepareOriginalExport({ ...request,
      sourceFolder: session.path, photos: session.photos.values() }));
  }

  #inRatingWorkspace(request, perform) {
    const session = this.#currentSession();
    return this.#enqueue(session.path, async () => {
      if (session !== this.#session || (request?.path !== undefined && request.path !== session.path)) throw new Error('文件夹已切换。');
      if (session.view.workspace !== 'stars' || session.managedView) throw new Error('请先进入星级选片工作区。');
      return perform(session);
    });
  }

  #applySavedRatings(session, ratings, records) {
    const index = session.ratingIndex;
    const ids = new Set(records.map(({ key }) => index.byMember.get(key)).filter(Boolean));
    for (const id of ids) {
      const photo = session.photos.get(id);
      applyIndexedRating(index, photo, restoreRating(photo, ratings));
    }
    return [...ids];
  }

  #viewCounts(session, view) {
    const { all, raw, jpg } = session.ratingIndex.counts;
    return { ...this.#counts(session), starCounts: { ...session.ratingIndex.counts[view.format] },
      canUndoRating: Boolean(this.#ratingHistories.get(session.path)?.length),
      formatCounts: { all: all.all, raw: raw.all, jpg: jpg.all }, unfilteredStarMatches: ratingMatchCount(all, view) };
  }

  /** @returns {Promise<RatingDelta>} */
  async #ratingDelta(session, ids) {
    const view = session.view;
    const matchesFormat = (photo) => view.format === 'all' || filesForFormat(photo, view.format).length > 0;
    const affected = ids.map((id) => session.photos.get(id)).filter(matchesFormat);
    const visible = await this.#projectPhotos(affected, view, normalizePreferences(this.#store.current.preferences));
    const byId = new Map(visible.map((photo) => [photo.id, photo]));
    return { path: session.path, view: { ...view }, patches: ids.map((id) => ({ id, photo: byId.get(id) ?? null })),
      ...this.#viewCounts(session, view) };
  }

  async #viewSnapshot(session, view = session.view, selectedPath, onCaptureProgress) {
    const format = effectiveFormat(view);
    const formatPhotos = [...session.photos.values()].filter((photo) => format === 'all' || filesForFormat(photo, format).length);
    const photos = await this.#projectPhotos(formatPhotos, { ...view, format }, normalizePreferences(this.#store.current.preferences), selectedPath, onCaptureProgress);
    return { path: session.path, photos, view: { ...view }, ...this.#viewCounts(session, view),
      resume: this.#sourceHistory.get(session.path, view).resume };
  }

  async #projectPhotos(formatPhotos, view, preferences, selectedPath, onCaptureProgress) {
    const filters = { favorite: (photo) => photo.favorite, grouped: (photo) => photo.grouped.size > 0,
      unprocessed: (photo) => !photo.favorite && !photo.grouped.size };
    const filter = preferences.hideProcessed && view.filter === 'all' ? 'unprocessed' : view.filter;
    const matches = view.workspace === 'stars' ? (photo) => matchesRating(photo, view) : filters[filter];
    const visible = formatPhotos.filter((photo) => !matches || matches(photo) || (view.workspace === 'files' &&
      (photo.path === selectedPath || photo.companions.some((part) => part.path === selectedPath))));
    if (view.sort === 'capturedAt') {
      const uncached = visible.map((photo) => filesForFormat(photo, view.format)[0]).filter((member) => member.capturedAt === undefined);
      const report = (done) => onCaptureProgress?.({ done, total: uncached.length });
      if (uncached.length) report(0);
      await mapBounded(uncached, async (member) => {
        const metadata = await verifyMember(member).then(() => readPhotoMetadata(member.path, { includeDimensions: false })).catch(() => null);
        member.capturedAt = metadata?.capturedAt ?? null;
      }, report);
    }
    const describe = (source) => publicPhoto(source, view.format);
    const photos = view.sort === 'size' ? await mapBounded(visible, async (source) => {
      const member = filesForFormat(source, view.format)[0];
      if (!member.identity) await verifyMember(member).catch(() => {});
      return describe(source);
    }) : visible.map((source) => view.sort === 'capturedAt'
      ? { ...describe(source), capturedAt: filesForFormat(source, view.format)[0].capturedAt }
      : describe(source));
    photos.sort((left, right) => compareViewPhotos(left, right, view));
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

  flushRatings() {
    return this.#ratings.flush();
  }

  getStageIdentity(id) {
    const photo = this.#findPhoto(id);
    const files = assetFiles(photo).map((part) => {
      if (!part.identity) throw new Error(`无法核验源照片：${part.name}`);
      return { path: part.path, identity: fileIdentity(part.identity) };
    });
    return { id, relativeName: path.relative(photo.folder, photo.path), files, favorite: photo.favorite, groups: [...photo.grouped] };
  }

  async verifyStageIdentity(id) {
    const photo = this.#findPhoto(id);
    if (assetFiles(photo).some((part) => !part.identity)) {
      const pending = this.#previewVerifications.get(photo);
      if (pending) await pending;
    }
    return this.getStageIdentity(id);
  }

  async resolveStagedPhoto(relativeName, snapshot, id) {
    const session = this.#currentSession();
    const stored = snapshot?.files ?? snapshot;
    const nameKey = pathKey(relativeName);
    const matches = (item) => item && pathKey(path.relative(item.folder, item.path)) === nameKey;
    const hinted = session.photos.get(id);
    const photo = matches(hinted) ? hinted : [...session.photos.values()].find(matches);
    if (!photo || !Array.isArray(stored)) throw new Error(`暂存照片已不在目录中：${relativeName}`);
    const files = assetFiles(photo);
    if (stored.length !== files.length) throw new Error(`暂存照片的配对文件已改变：${relativeName}`);
    await Promise.all(files.map(async (part) => {
      const old = stored.find((item) => item?.path && pathKey(item.path) === pathKey(part.path));
      if (!old?.identity) throw new Error(`暂存期间源照片已改变：${part.name}`);
      await verifyMember(part, { expectedIdentity: old.identity });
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
    const previousFolder = this.#session?.path;
    const ratingWrite = previousFolder && this.#enqueue(previousFolder, () => this.#ratings.flush(previousFolder));
    const [selected] = await Promise.all([canonicalDirectory(folderPath), this.#store.read(), this.flushPositions(), ratingWrite]);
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

  async refreshFolder(changes) {
    const previous = this.#currentSession();
    return this.#enqueue(previous.path, async () => {
      if (previous !== this.#session) throw new Error('文件夹已切换。');
      if (!await isKnownDirectory(previous.path)) throw new Error('原文件夹已不可用，请重新选择。');
      const scoped = Array.isArray(changes) ? await this.#scanLeafFolder(previous, changes) : null;
      const { snapshot, session } = scoped ?? await this.#scanFolder(previous.path, { previous, managedView: previous.managedView });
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
    const options = this.#scanOptions(preferences, groups);
    const assets = await scanAssets(folder, options, compareNames);
    const source = this.#library.source(folder);
    const savedRatings = await this.#ratings.read(folder);
    const restoredPaths = (this.#histories.get(folder) ?? []).flatMap(({ action }) =>
      action?.kind === 'restore' ? action.items.map(({ photo }) => photo.path) : []);
    const recordedPaths = new Set([...source.favorites.map((name) => path.join(folder, name)),
      ...source.favoriteCopies.map((item) => item.originalPath), ...(source.groupCopies ?? []).map((item) => item.originalPath),
      ...restoredPaths].map(pathKey));
    const photos = assets.map(({ file, companions }) => this.#newPhoto(folder, file, undefined, companions));
    const eager = previous ? photos : photos.filter((photo) => recordedPaths.has(pathKey(photo.path)) || hasRatingRecords(photo, savedRatings));
    await this.#verifyScannedPhotos(eager, previous?.photos.values() ?? [], savedRatings, folder);
    const byName = new Map(photos.map((photo) => [path.relative(folder, photo.path), photo]));
    warnings.push(...await this.#migrateFavorites(folder, byName));
    const current = this.#library.source(folder);
    await this.#loadScannedMarkers(folder, photos, current);

    const saved = this.#sourceHistory.get(folder);
    const view = previous?.view ?? mergedView(defaultView, saved.view);
    const session = { path: folder, photos: new Map(photos.map((photo) => [photo.id, photo])), ratingIndex: buildRatingIndex(photos), scanScope: scanScope(options),
      view: validView(view) ? view : { ...defaultView }, managedView };
    const snapshot = await this.#scannedSnapshot(session, current.groups, preferences, warnings, selectedPath);
    if (!previous && !managedView) await this.#warmStart(session, snapshot, selectedPath);
    return { snapshot, session };
  }

  async #scanLeafFolder(previous, changes) {
    const folder = previous.path;
    const preferences = normalizePreferences(this.#store.current.preferences);
    const source = this.#library.source(folder);
    const options = this.#scanOptions(preferences, source.groups);
    if (!options.watchFolder || previous.managedView || previous.scanScope !== scanScope(options) ||
        source.pendingMoves.length || source.favorites.length) return null;
    const changed = await scanLeafAssets(folder, { ...options, maxChanges: changeLimit }, changes, previous.photos.values(), compareNames)
      .catch(() => null);
    if (!changed || changed.affected.length + changed.assets.length > 2 * changeLimit) return null;

    const photos = changed.assets.map(({ file, companions }) => this.#newPhoto(folder, file, undefined, companions));
    const savedRatings = await this.#ratings.read(folder);
    if (photos.some((photo) => hasLegacyRating(photo, savedRatings))) return null;
    await this.#verifyScannedPhotos(photos, changed.affected, savedRatings);
    await this.#loadScannedMarkers(folder, photos, source);
    const affected = new Set(changed.affected.map((photo) => photo.id));
    const unplaced = new Map(photos.map((photo) => [photo.path, photo]));
    const all = [];
    for (const before of previous.photos.values()) {
      if (!affected.has(before.id)) {
        all.push(before);
      } else if (unplaced.has(before.path)) {
        all.push(unplaced.get(before.path));
        unplaced.delete(before.path);
      }
    }
    if (unplaced.size) {
      all.push(...unplaced.values());
      all.sort((first, second) => compareNames(path.relative(folder, first.path), path.relative(folder, second.path)));
    }
    const ratingIndex = replaceIndexedPhotos(previous.ratingIndex, changed.affected, photos);
    const session = { ...previous, photos: new Map(all.map((photo) => [photo.id, photo])), ratingIndex };
    const view = session.view;
    const format = effectiveFormat(view);
    const candidates = photos.filter((photo) => format === 'all' || filesForFormat(photo, format).length);
    const visible = await this.#projectPhotos(candidates, { ...view, format }, preferences);
    const patches = new Map([...affected].map((id) => [id, null]));
    for (const photo of visible) patches.set(photo.id, photo);
    const snapshot = { path: folder, view: { ...view }, patches: [...patches].map(([id, photo]) => ({ id, photo })),
      ...this.#viewCounts(session, view) };
    return { snapshot, session };
  }

  async #verifyScannedPhotos(photos, previous, savedRatings, migrationFolder) {
    const previousByPath = new Map([...previous].map((photo) => [photo.path, photo]));
    await mapBounded(photos, async (photo) => {
      await verifyAsset(photo).catch(() => {});
      const earlier = previousByPath.get(photo.path);
      if (earlier && sameAsset(photo, earlier)) {
        photo.id = earlier.id;
        photo.lineageId = earlier.lineageId;
        const oldParts = assetFiles(earlier);
        for (const [index, part] of assetFiles(photo).entries()) part.capturedAt = oldParts[index].capturedAt;
      }
    });
    if (migrationFolder && [...savedRatings.keys()].some((key) => !key.startsWith('\0'))) {
      const migrated = migrateLegacyRatings(photos, savedRatings);
      if (migrated.length) await this.#ratings.update(migrationFolder, migrated);
    }
    for (const photo of photos) Object.assign(photo, restoreRating(photo, savedRatings));
  }

  async #loadScannedMarkers(folder, photos, current) {
    const legacy = new Set(current.favorites);
    const favoritesByPath = new Map();
    for (const favorite of current.favoriteCopies) {
      const key = pathKey(favorite.originalPath);
      if (!favoritesByPath.has(key)) favoritesByPath.set(key, []);
      favoritesByPath.get(key).push(favorite.originalFingerprint);
    }
    for (const photo of photos) {
      const pending = legacy.has(path.relative(folder, photo.path));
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
  }

  async #scannedSnapshot(session, groups, preferences, warnings, selectedPath) {
    session.view = viewForDrop(session, selectedPath);
    return { ...await this.#viewSnapshot(session, session.view, selectedPath), groups: structuredClone(groups),
      shortcuts: { ...this.#store.current.shortcuts }, preferences, managedView: session.managedView, warnings,
      undo: this.#undoState(session.path) };
  }

  async #warmStart(session, { photos, resume, view }, selectedPath) {
    if (!photos.length) return;
    const mode = resume.mode ?? 'pair';
    const selected = selectedPath && photos.findIndex((photo) =>
      photo.path === selectedPath || photo.companions.some((part) => part.path === selectedPath));
    const anchors = new Set();
    if (typeof selected === 'number' && selected >= 0) anchors.add(selected);
    if (!anchors.size || mode === 'batch') anchors.add(anchorIndex(photos, resume[mode]));
    const visible = new Set([...anchors].flatMap((center) => photos.slice(Math.max(0, center - 1), center + 7)));
    await mapBounded([...visible], async (dto) => {
      const photo = session.photos.get(dto.id);
      if (assetFiles(photo).some((part) => !part.identity)) await verifyAsset(photo).catch(() => {});
      Object.assign(dto, publicPhoto(photo, effectiveFormat(view)));
    });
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
        await this.#verifyReadyAsset(photo);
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
      await this.#verifyReadyAsset(photo);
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
    const undoContext = this.#resolveBatchScope(folder, context);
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
            items.push({ record: result.record, photoId: photo.id, photoPath: photo.path });
            moved.push(photo.id);
            if (result.warning) warnings.push(result.warning);
          } else {
            await this.#verifyReadyAsset(photo);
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
      return { value: { moved, favorited, failed, warnings }, action: items.length ? { kind: action === 'move' ? 'batch' : 'batchFavorite', items, context: undoContext } : null };
    });
  }

  #resolveBatchScope(folder, context) {
    const { scopeId, scopeKeys } = context?.batch ?? {};
    if (!scopeId) return context;
    const latest = this.#batchScopes.get(folder);
    const earlier = latest?.scopeId === scopeId ? latest : this.#history(folder)
      .findLast((slot) => slot.action?.context?.batch?.scopeId === scopeId)?.action.context.batch;
    const sharedKeys = earlier?.scopeKeys ?? scopeKeys;
    if (!Array.isArray(sharedKeys)) throw new Error('无法恢复本组照片范围。');
    this.#batchScopes.set(folder, { scopeId, scopeKeys: sharedKeys });
    // IPC clones each request. History slots share the same immutable scope after the first request.
    return { ...context, batch: { ...context.batch, scopeKeys: sharedKeys } };
  }

  async recordDraft(context) {
    const session = this.#currentSession();
    const photo = session.photos.get(context?.photoId) ?? [...session.photos.values()].find((item) => item.path === context?.photoKey);
    const label = photo ? `修改 ${photo.name} 的勾选` : '修改多图精选勾选';
    const undoContext = this.#resolveBatchScope(session.path, context);
    return this.#operate(session.path, label, async () => ({ value: {}, action: { kind: 'draft', context: undoContext } }));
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

  async getPreviewPath(id, format = 'all') {
    const session = this.#currentSession();
    const photo = session.photos.get(id);
    if (!photo && format === 'all') return this.#library.preview(session.path, id);
    const member = photo && filesForFormat(photo, format)[0];
    if (!member) throw new Error('找不到预览原片。');
    const parts = assetFiles(photo);
    let pending = this.#previewVerifications.get(photo);
    if (!pending && parts.some((part) => !part.identity)) {
      pending = Promise.allSettled(parts.map((part) => verifyMember(part)));
      this.#previewVerifications.set(photo, pending);
      void pending.then(() => { this.#previewVerifications.delete(photo); });
    }
    if (pending) {
      const verified = (await pending)[parts.indexOf(member)];
      if (verified.status === 'rejected') throw verified.reason;
    } else {
      await verifyMember(member);
    }
    return member.path;
  }

  async #verifyReadyAsset(photo) {
    const pending = this.#previewVerifications.get(photo);
    if (pending) await pending;
    return verifyAsset(photo, { requireIdentity: true });
  }

  getViewedPreviewPath(id) {
    const session = this.#currentSession();
    return this.getPreviewPath(id, session.photos.has(id) ? effectiveFormat(session.view) : 'all');
  }

  async getEditorSource({ id, member: name } = {}) {
    const session = this.#currentSession();
    const photo = this.#findPhoto(id);
    const member = name === undefined ? (filesForFormat(photo, effectiveFormat(session.view))[0] ?? photo)
      : assetFiles(photo).find((part) => part.name === name);
    if (!member) throw new Error('找不到指定的原片成员。');
    const file = await this.#verifiedPath(session, async () => {
      await verifyMember(member);
      return member.path;
    });
    return { id, path: file, name: member.name, format: formatFor(file), rating: photo.rating };
  }

  getExternalPhotoPath(id) {
    const session = this.#currentSession();
    return this.#verifiedPath(session, () => this.getViewedPreviewPath(id));
  }

  async #verifiedPath(session, getFile) {
    if (!await isKnownDirectory(session.path)) throw new Error('原文件夹已不可用，请重新选择。');
    if (session !== this.#session) throw new Error('文件夹已切换。');
    const file = await getFile();
    const resolved = await fs.realpath(file);
    if (session !== this.#session || pathKey(resolved) !== pathKey(file)) {
      throw new Error('照片所在的位置已改变，请重新定位照片。');
    }
    return file;
  }

  #newPhoto(folder, file, id = randomUUID(), companions = []) {
    return { id, name: path.basename(file), folder, path: file, favorite: false, favoritePending: false, grouped: new Set(),
      ...emptyRating(), companions: companions.map((part) => ({ name: path.basename(part), folder, path: part })) };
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
    const info = await this.#verifyReadyAsset(photo);
    if (!photo.lineageId) {
      const existing = this.#history(photo.folder).flatMap((slot) => slot.action?.kind === 'restore' ? slot.action.items : [])
        .find((item) => pathKey(item.photo.path) === pathKey(photo.path) && sameIdentity(fileIdentity(info), item.restoredFingerprint));
      if (existing) photo.lineageId = existing.record.lineageId ?? existing.record.id;
    }
    const result = await this.#library.moveToRecent(photo.folder, photo, previous);
    const session = this.#session;
    if (session?.path === photo.folder) {
      const id = session.ratingIndex.byMember.get(ratingKey(photo.folder, photo.path));
      const current = session.photos.get(id);
      if (current) {
        removeIndexedPhoto(session.ratingIndex, current);
        session.photos.delete(id);
      }
    }
    return result;
  }

  async #restoreItems(folder, items) {
    const result = { restored: [], failed: [], items: [], remaining: [] };
    const savedRatings = await this.#ratings.read(folder);
    for (const { record, photoId } of items) {
      try {
        const moved = await this.#library.restore(folder, record);
        const photo = this.#newPhoto(folder, moved.path, photoId, moved.members?.slice(1).map((part) => part.to));
        await verifyAsset(photo);
        await this.#transferRestoredRatings(folder, restoredMemberRatings(photo, record, moved, savedRatings), savedRatings);
        Object.assign(photo, restoreRating(photo, savedRatings));
        photo.lineageId = record.lineageId ?? record.id;
        photo.favorite = Boolean(await this.#library.favoriteFor(folder, photo));
        const { groups, groupCopies = [] } = this.#library.source(folder);
        for (const copy of groupCopies) {
          if (pathKey(copy.originalPath) === pathKey(photo.path) && copy.outputRoot === groups.outputRoot && copy.name === groups.bindings[copy.shortcut] &&
              identityAt(photo.identity, copy.originalFingerprint)) photo.grouped.add(copy.shortcut);
        }
        const session = this.#session;
        if (session?.path === folder) {
          const previous = session.photos.get(photo.id);
          if (previous) removeIndexedPhoto(session.ratingIndex, previous);
          session.photos.set(photo.id, photo);
          addIndexedPhoto(session.ratingIndex, photo);
        }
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

  async #transferRestoredRatings(folder, restored, saved) {
    if (!restored.length) return;
    const updates = [];
    for (const { beforeKey, beforeIdentity, key, identity, state } of restored) {
      if (!state) continue;
      if (beforeKey !== key && sameIdentity(saved.get(beforeKey)?.identity, beforeIdentity)) updates.push({ key: beforeKey, record: undefined });
      updates.push({ key, record: { identity, state } });
    }
    if (updates.length) await this.#ratings.update(folder, updates);
    const byKey = new Map(restored.map((move) => [move.beforeKey, move]));
    for (const action of this.#ratingHistories.get(folder) ?? []) for (const entry of action) {
      const move = byKey.get(entry.key);
      if (!move || !sameIdentity(entry.identity, move.beforeIdentity)) continue;
      const earlier = entry.record;
      if (sameIdentity(earlier?.identity, move.beforeIdentity)) entry.record = { ...earlier, identity: move.identity };
      else if (move.key !== entry.key) entry.record = undefined;
      entry.key = move.key;
      entry.identity = move.identity;
    }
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
      if (action.kind === 'batch') {
        const earlierPaths = new Map(action.items.map(({ record, photoPath }) => [record.id, photoPath ?? record.originalPath]));
        result.restoredKeys = Object.fromEntries(recovered.restored.filter(({ id, photo }) => earlierPaths.get(id) !== photo.path)
          .map(({ id, photo }) => [earlierPaths.get(id), photo.path]));
      }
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
