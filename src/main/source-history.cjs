const fs = require('node:fs/promises');
const path = require('node:path');
const { pathKey } = require('./group-copy.cjs');
const { sourceSettings } = require('./settings-store.cjs');

const MAX_RECENT = 7;
const MAX_NEIGHBORS = 16;
const SAVE_DELAY = 300;

function naturalInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function relativeName(value) {
  if (typeof value !== 'string' || !value || value.length > 32767 || value.includes('\0') ||
      path.parse(value).root || value.split(path.sep).includes('..')) return undefined;
  return value;
}

function neighbors(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.slice(0, MAX_NEIGHBORS).map(relativeName).filter(Boolean))];
}

function anchor(value, isBatch = false) {
  const name = relativeName(value?.relativeName);
  if (!name) return undefined;
  const result = { relativeName: name, index: naturalInteger(value.index), next: neighbors(value.next), previous: neighbors(value.previous) };
  if (isBatch) {
    const focusRelativeName = relativeName(value.focusRelativeName);
    if (focusRelativeName) result.focusRelativeName = focusRelativeName;
    if ([4, 6].includes(value.size)) result.size = value.size;
    if (naturalInteger(value.number)) result.number = value.number;
  }
  return result;
}

function cleanResume(value) {
  const pair = anchor(value?.pair);
  const batch = anchor(value?.batch, true);
  return { ...(pair && { pair }), ...(batch && { batch }), ...(['pair', 'batch'].includes(value?.mode) && { mode: value.mode }) };
}

function resumeKey(view) {
  return view?.workspace === 'stars' ? 'starResume' : 'resume';
}

function cleanProgress(value, counts) {
  const total = counts ? Math.min(naturalInteger(value?.total ?? counts.totalCount), counts.totalCount) : naturalInteger(value?.total);
  return { index: Math.min(naturalInteger(value?.index), total), total,
    deleted: naturalInteger(counts?.deletedCount ?? value?.deleted), favorite: naturalInteger(counts?.favoriteCount ?? value?.favorite) };
}

async function canonicalDirectory(directory) {
  const resolved = await fs.realpath(directory);
  const info = await fs.lstat(resolved);
  return info.isDirectory() && !info.isSymbolicLink() ? resolved : null;
}

async function isKnownDirectory(directory) {
  try {
    const resolved = await canonicalDirectory(directory);
    return Boolean(resolved && pathKey(resolved) === pathKey(directory));
  } catch {
    return false;
  }
}

class SourceHistory {
  #store;
  #pending = new Map();
  #availability = new Map();
  #timer;
  #writes = Promise.resolve();

  constructor(store) { this.#store = store; }

  #entries(settings) {
    const entries = Array.isArray(settings.recentFolders) ? settings.recentFolders : [];
    return entries.filter((item) => typeof item?.path === 'string' && path.isAbsolute(item.path)).slice(0, MAX_RECENT);
  }

  async list({ check = false } = {}) {
    const entries = this.#entries(await this.#store.read());
    if (check) await Promise.all(entries.map(async (entry) => {
      this.#availability.set(entry.path, await isKnownDirectory(entry.path));
    }));
    return entries.map(({ path: folder, lastOpened, progress }) => ({ path: folder, lastOpened,
      progress: this.#pending.get(folder)?.progress ?? cleanProgress(progress), available: this.#availability.get(folder) ?? true }));
  }

  async status(folder) {
    if (!this.#entries(await this.#store.read()).some((entry) => entry.path === folder)) {
      throw new Error('请从最近打开的文件夹列表中选择。');
    }
    const available = await isKnownDirectory(folder);
    this.#availability.set(folder, available);
    return available;
  }

  async remove(folder) {
    await this.#store.update((settings) => {
      settings.recentFolders = this.#entries(settings).filter((entry) => entry.path !== folder);
    });
    this.#availability.delete(folder);
    return this.list();
  }

  get(folder, view) {
    const saved = this.#pending.get(folder) ?? sourceSettings(this.#store.current, folder);
    return { resume: cleanResume(saved[resumeKey(view ?? saved.view)]), view: saved.view };
  }

  async touch(folder, counts, visibleCount) {
    await this.#store.update((settings) => {
      const entries = this.#entries(settings);
      const previous = entries.find((entry) => entry.path === folder);
      const stored = sourceSettings(settings, folder);
      const { resume } = this.get(folder);
      const position = resume[resume.mode ?? 'pair'];
      const progress = previous?.progress ?? stored.progress ?? { index: counts.totalCount && (position ? position.index + 1 : 1) };
      const visibleProgress = { ...progress, total: visibleCount };
      settings.recentFolders = [{ path: folder, lastOpened: new Date().toISOString(), progress: cleanProgress(visibleProgress, counts) },
        ...entries.filter((entry) => entry.path !== folder)].slice(0, MAX_RECENT);
    });
    this.#availability.set(folder, true);
    const recent = await this.list();
    const tracked = new Set(recent.map((entry) => entry.path));
    for (const directory of this.#availability.keys()) if (!tracked.has(directory)) this.#availability.delete(directory);
    return recent;
  }

  remember(folder, input, view, counts) {
    const saved = this.#pending.get(folder) ?? sourceSettings(this.#store.current, folder);
    const key = resumeKey(view);
    const resume = { ...cleanResume(saved[key]), ...cleanResume(input) };
    const position = resume[resume.mode ?? 'pair'];
    const progress = cleanProgress(input?.progress ?? { index: counts.totalCount && (position ? position.index + 1 : 1) }, counts);
    this.#schedule(folder, { resume: cleanResume(saved.resume), starResume: cleanResume(saved.starResume), [key]: resume, view, progress });
    return this.list();
  }

  rememberView(folder, view, counts, visibleCount) {
    const saved = this.#pending.get(folder) ?? sourceSettings(this.#store.current, folder);
    const recent = this.#entries(this.#store.current).find((entry) => entry.path === folder);
    const progress = cleanProgress({ ...(saved.progress ?? recent?.progress), total: visibleCount }, counts);
    this.#schedule(folder, { resume: cleanResume(saved.resume), starResume: cleanResume(saved.starResume), view, progress });
  }

  #schedule(folder, position) {
    const earlier = this.#pending.get(folder) ?? sourceSettings(this.#store.current, folder);
    if (JSON.stringify(position) === JSON.stringify({ resume: earlier.resume, starResume: earlier.starResume, view: earlier.view, progress: earlier.progress })) return;
    this.#pending.set(folder, position);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.flush().catch(() => {}); }, SAVE_DELAY);
    this.#timer.unref();
  }

  flush() {
    clearTimeout(this.#timer);
    const write = this.#writes.then(async () => {
      if (!this.#pending.size) return;
      const pending = new Map(this.#pending);
      await this.#store.update((settings) => {
        for (const [folder, position] of pending) settings.sources[folder] = { ...sourceSettings(settings, folder), ...position };
        settings.recentFolders = this.#entries(settings).map((entry) => ({ ...entry, progress: pending.get(entry.path)?.progress ?? entry.progress }));
      });
      for (const [folder, position] of pending) if (this.#pending.get(folder) === position) this.#pending.delete(folder);
    });
    this.#writes = write.catch(() => {});
    return write;
  }
}

module.exports = { SourceHistory, canonicalDirectory, isKnownDirectory };
