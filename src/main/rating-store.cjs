const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { STAR_STAGES } = require('../shared/workspace-view.cjs');

const identityFields = ['device', 'inode', 'size', 'modified'];

function validateRecords(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('星级记录格式无效。');
  for (const record of Object.values(value)) {
    const { identity, state } = record ?? {};
    if (!identityFields.every((key) => typeof identity?.[key] === 'string') || ![0, 1, 2, 3].includes(state?.rating) ||
      typeof state.skipped !== 'boolean' || !STAR_STAGES.every((stage) => typeof state.reviewed?.[stage] === 'boolean')) {
      throw new Error('有星级记录无法核验。');
    }
  }
  return value;
}

async function readRecords(file, folder) {
  let content;
  try {
    content = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const document = JSON.parse(content);
  if (document?.version !== 1 || document.source !== folder) {
    throw new Error('星级文件的版本或源目录不匹配。');
  }
  return validateRecords(document.ratings);
}

async function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function writeRecords(file, folder, ratings) {
  const content = `${JSON.stringify({ version: 1, source: folder, ratings })}\n`;
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.photo-ratings-${randomUUID()}.tmp`);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await syncDirectory(path.dirname(directory));
  try {
    await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(temporary, file);
    await syncDirectory(directory);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

class RatingStore {
  #directory;
  #settings;
  #delay;
  #maxDelay;
  #retryDelay;
  #onSaveError;
  #entries = new Map();

  constructor(dataDir, settings, { delay = 200, maxDelay = 1000, retryDelay = 1000, onSaveError = () => {} } = {}) {
    this.#directory = path.join(dataDir, 'ratings');
    this.#settings = settings;
    this.#delay = delay;
    this.#maxDelay = maxDelay;
    this.#retryDelay = retryDelay;
    this.#onSaveError = onSaveError;
  }

  async read(folder) {
    return (await this.#entry(folder)).records;
  }

  async update(folder, changes) {
    const entry = await this.#entry(folder);
    const earlier = [];
    const updates = new Map(changes.map(({ key, record }) => [key, record]));
    for (const [key, record] of updates) {
      const previous = entry.records.get(key);
      if (isDeepStrictEqual(previous, record)) continue;
      earlier.push({ key, record: previous });
      if (record) entry.records.set(key, record);
      else entry.records.delete(key);
    }
    if (earlier.length) {
      entry.revision++;
      this.#schedule(entry);
    }
    return { ratings: entry.records, earlier };
  }

  async flush(folder) {
    const entries = folder === undefined ? [...this.#entries.values()] : [this.#entries.get(folder)];
    const results = await Promise.allSettled(entries.filter(Boolean).map(async (loading) => {
      const entry = await loading;
      while (entry.savedRevision !== entry.revision) await this.#write(entry);
    }));
    const failed = results.find(({ status }) => status === 'rejected');
    if (failed) throw failed.reason;
  }

  #entry(folder) {
    if (!this.#entries.has(folder)) {
      const filename = `${createHash('sha256').update(folder).digest('hex')}.json`;
      const loading = this.#load(folder, path.join(this.#directory, filename)).catch((error) => {
        this.#entries.delete(folder);
        throw new Error(`无法读取「${path.basename(folder) || folder}」的星级：${error.message}`, { cause: error });
      });
      this.#entries.set(folder, loading);
    }
    return this.#entries.get(folder);
  }

  async #load(folder, file) {
    const saved = await readRecords(file, folder);
    const legacy = (await this.#settings.read()).sources[folder]?.ratings;
    const old = legacy === undefined ? {} : validateRecords(legacy);
    if (Object.keys(old).length) {
      if (saved && !isDeepStrictEqual(saved, old)) throw new Error('旧设置和独立星级文件的内容不同，已保留两份记录。');
      if (saved) {
        await syncDirectory(path.dirname(this.#directory));
        await syncDirectory(this.#directory);
      } else await writeRecords(file, folder, old);
      await this.#settings.update((settings) => {
        const source = settings.sources[folder];
        if (!isDeepStrictEqual(source?.ratings, old)) throw new Error('迁移期间旧星级发生了变化，已保留两份记录。');
        delete source.ratings;
      });
    }
    return { folder, file, records: new Map(Object.entries(saved ?? old)), revision: 0, savedRevision: 0, writes: Promise.resolve() };
  }

  #schedule(entry) {
    const now = performance.now();
    entry.dirtySince ??= now;
    clearTimeout(entry.timer);
    const delay = Math.min(this.#delay, Math.max(0, this.#maxDelay - (now - entry.dirtySince)));
    entry.timer = setTimeout(() => this.#writeInBackground(entry, true), delay);
    entry.timer.unref();
  }

  #writeInBackground(entry, canRetry) {
    void this.#write(entry).catch((error) => {
      if (canRetry && !entry.timer && entry.savedRevision !== entry.revision) {
        entry.timer = setTimeout(() => this.#writeInBackground(entry, false), this.#retryDelay);
        entry.timer.unref();
      }
      if (entry.errorReported) return;
      entry.errorReported = true;
      this.#onSaveError(error);
    });
  }

  #write(entry) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    if (entry.nextWrite) return entry.nextWrite;
    const attempt = entry.writes.then(async () => {
      entry.nextWrite = undefined;
      if (entry.savedRevision === entry.revision) return;
      const revision = entry.revision;
      entry.dirtySince = undefined;
      try {
        await writeRecords(entry.file, entry.folder, Object.fromEntries(entry.records));
        entry.savedRevision = revision;
        entry.errorReported = false;
      } catch (error) {
        throw new Error(`无法保存「${path.basename(entry.folder) || entry.folder}」的星级：${error.message}`, { cause: error });
      }
    });
    entry.nextWrite = attempt;
    entry.writes = attempt.catch(() => {});
    return attempt;
  }
}

module.exports = { RatingStore };
