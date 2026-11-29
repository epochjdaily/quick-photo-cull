const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { extractRawPreview, isRawFile } = require('./raw-preview.cjs');

const MB = 1024 * 1024;
const PREVIEW_WIDTHS = [1280, 1920, 2560];
const DEFAULT_LIMITS = {
  thumbnail: { entries: 200, bytes: 40 * MB, concurrency: 6 },
  preview: { entries: 24, bytes: 120 * MB, concurrency: 4 },
};

function normalizePreviewWidth(width) {
  const requested = Number(width);
  if (!Number.isFinite(requested) || requested <= 0) return PREVIEW_WIDTHS[0];
  return PREVIEW_WIDTHS.find((candidate) => candidate >= requested) ?? PREVIEW_WIDTHS.at(-1);
}

function createPreviewCancellation() {
  const active = new Map();
  const early = new Set();
  const valid = (token) => typeof token === 'string' && /^[a-z0-9-]{6,64}$/i.test(token);
  return {
    begin(token, requestSignal) {
      if (!valid(token)) return { signal: requestSignal, close() {} };
      const controller = new AbortController();
      if (early.delete(token)) controller.abort();
      active.set(token, controller);
      return {
        signal: requestSignal ? AbortSignal.any([requestSignal, controller.signal]) : controller.signal,
        close() { if (active.get(token) === controller) active.delete(token); },
      };
    },
    cancel(token) {
      if (!valid(token)) return;
      const controller = active.get(token);
      if (controller) controller.abort();
      else {
        early.add(token);
        if (early.size > 256) early.delete(early.values().next().value);
      }
    },
  };
}

class ByteLru {
  #entries = new Map();
  #bytes = 0;

  constructor({ entries, bytes }) {
    this.entryLimit = entries;
    this.byteLimit = bytes;
  }

  get(key) {
    const value = this.#entries.get(key);
    if (!value) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, value);
    return value;
  }

  set(key, value) {
    const replaced = this.#entries.get(key);
    if (replaced) {
      this.#bytes -= replaced.length;
      this.#entries.delete(key);
    }
    if (!value?.length || value.length > this.byteLimit) return;
    this.#entries.set(key, value);
    this.#bytes += value.length;
    while (this.#entries.size > this.entryLimit || this.#bytes > this.byteLimit) {
      const oldest = this.#entries.keys().next().value;
      this.#bytes -= this.#entries.get(oldest).length;
      this.#entries.delete(oldest);
    }
  }

  get stats() { return { entries: this.#entries.size, bytes: this.#bytes }; }

  clear() {
    this.#entries.clear();
    this.#bytes = 0;
  }
}

class TaskQueue {
  #running = 0;
  #pending = [];

  constructor(limit) { this.limit = limit; }

  run(handler, signal, priority = 'normal') {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const item = { handler, signal, resolve, reject, priority };
      item.cancel = () => {
        const index = this.#pending.indexOf(item);
        if (index >= 0) this.#pending.splice(index, 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', item.cancel, { once: true });
      const position = priority === 'high' ? this.#pending.findIndex((queued) => queued.priority !== 'high') : -1;
      if (position >= 0) this.#pending.splice(position, 0, item);
      else this.#pending.push(item);
      this.#start();
    });
  }

  #start() {
    while (this.#running < this.limit && this.#pending.length) {
      const item = this.#pending.shift();
      item.signal.removeEventListener('abort', item.cancel);
      this.#running += 1;
      void Promise.resolve().then(() => {
        item.signal.throwIfAborted();
        return item.handler();
      }).then(item.resolve, item.reject).finally(() => {
        this.#running -= 1;
        this.#start();
      });
    }
  }
}

function diskThumbnails(directory, maxBytes) {
  let writes = 0;
  let pruning = false;
  async function prune() {
    if (pruning) return;
    pruning = true;
    try {
      const names = await fs.readdir(directory);
      const files = [];
      for (const name of names) {
        if (!/^[a-f0-9]{40}\.jpg$/.test(name)) continue;
        const filepath = path.join(directory, name);
        try {
          const stat = await fs.lstat(filepath);
          if (stat.isFile()) files.push({ path: filepath, size: stat.size, touched: stat.mtimeMs });
        } catch { /* Another task removed this entry. */ }
      }
      let bytes = files.reduce((total, file) => total + file.size, 0);
      files.sort((left, right) => left.touched - right.touched);
      for (const file of files) {
        if (bytes <= maxBytes) break;
        await fs.unlink(file.path).catch(() => {});
        bytes -= file.size;
      }
    } finally {
      pruning = false;
    }
  }
  return {
    async read(key, signal) {
      const cached = path.join(directory, key + '.jpg');
      try {
        const stat = await fs.lstat(cached);
        if (!stat.isFile() || stat.size > 5 * MB) return null;
        const bytes = await fs.readFile(cached, { signal });
        if (bytes[0] !== 255 || bytes[1] !== 216) return null;
        const now = new Date();
        void fs.utimes(cached, now, now).catch(() => {});
        return bytes.length ? bytes : null;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        return null;
      }
    },
    async write(key, bytes) {
      const cached = path.join(directory, key + '.jpg');
      const temporary = path.join(directory, '.' + randomUUID() + '.tmp');
      try {
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, cached);
        if (writes++ % 32 === 0) await prune();
      } finally {
        await fs.unlink(temporary).catch(() => {});
      }
    },
  };
}

function optionalSharp() {
  try { return require('sharp'); } catch { return null; }
}

function nativeJpeg(image, width, quality) {
  if (!image || image.isEmpty()) return null;
  const size = image.getSize();
  const dimension = size.width >= size.height ? 'width' : 'height';
  if (size[dimension] > width) image = image.resize({ [dimension]: width, quality: 'better' });
  return image.toJPEG(quality);
}

function createImageCache({
  sharp = optionalSharp(), nativeImage, diskCacheDirectory,
  diskThumbnailsEnabled = false, diskLimit = 500 * MB, limits = DEFAULT_LIMITS,
  decode,
} = {}) {
  const kinds = Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([name, defaults]) => {
    const settings = { ...defaults, ...limits[name] };
    return [name, { lru: new ByteLru(settings), queue: new TaskQueue(settings.concurrency), running: new Map() }];
  }));
  const disk = diskCacheDirectory ? diskThumbnails(diskCacheDirectory, diskLimit) : null;
  // libvips jobs share the Node worker pool. Reserve room for the screen
  // while the independently queued thumbnail rail catches up.
  const nativeSlots = new TaskQueue(4);
  const thumbnailSlots = new TaskQueue(2);
  sharp?.cache?.({ memory: 32, files: 0, items: 48 });

  async function generate(file, { width, quality, signal }) {
    const raw = isRawFile(file);
    const input = raw ? await extractRawPreview(file, { signal }) : file;
    if (!input) return null;
    if (sharp) {
      try {
        const pipeline = sharp(input, { failOn: 'error' })
          .autoOrient()
          .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#15171a' })
          .jpeg({ quality });
        // Cancelling after libvips starts only discards its response. The queue
        // retains the slot until native work actually ends.
        const bytes = await pipeline.toBuffer();
        signal.throwIfAborted();
        return bytes;
      } catch {
        signal.throwIfAborted();
      }
    }
    if (!nativeImage) return null;
    try {
      const image = raw
        ? nativeImage.createFromBuffer(input)
        : await nativeImage.createThumbnailFromPath(file, { width, height: width });
      signal.throwIfAborted();
      return nativeJpeg(image, width, quality);
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }

  function consume(state, key, job, signal) {
    return new Promise((resolve, reject) => {
      let active = true;
      job.waiters += 1;
      function release() {
        if (!active) return false;
        active = false;
        signal?.removeEventListener('abort', canceled);
        job.waiters -= 1;
        return true;
      }
      function canceled() {
        if (!release()) return;
        reject(signal.reason);
        if (!job.waiters && !job.settled) {
          if (state.running.get(key) === job) state.running.delete(key);
          job.controller.abort();
        }
      }
      job.promise.then(
        (value) => { if (release()) resolve(value); },
        (error) => { if (release()) reject(error); },
      );
      if (signal?.aborted) canceled();
      else signal?.addEventListener('abort', canceled, { once: true });
    });
  }

  async function render(file, { kind = 'preview', width, signal, priority = 'normal' } = {}) {
    signal?.throwIfAborted();
    const state = kinds[kind];
    if (!state?.lru) throw new TypeError('Unknown image tier');
    const dimensions = kind === 'thumbnail' ? 384 : normalizePreviewWidth(width);
    const quality = kind === 'thumbnail' ? 82 : 88;
    const stat = await fs.stat(file, { bigint: true });
    signal?.throwIfAborted();
    if (!stat.isFile()) return null;
    const key = createHash('sha1').update(JSON.stringify([
      file, String(stat.dev), String(stat.ino), String(stat.mtimeNs), String(stat.size), dimensions, quality,
    ])).digest('hex');
    const cached = state.lru.get(key);
    if (cached) return cached;
    let job = state.running.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, waiters: 0, settled: false };
      job.promise = state.queue.run(async () => {
        const ownSignal = controller.signal;
        const useDisk = kind === 'thumbnail' && diskThumbnailsEnabled && disk;
        const stored = useDisk && await disk.read(key, ownSignal);
        const processImage = () => nativeSlots.run(
          () => (decode ?? generate)(file, { width: dimensions, quality, signal: ownSignal }),
          ownSignal, priority,
        );
        const value = stored || await (kind === 'thumbnail'
          ? thumbnailSlots.run(processImage, ownSignal)
          : processImage());
        ownSignal.throwIfAborted();
        if (!value) return null;
        state.lru.set(key, value);
        if (useDisk && !stored) void disk.write(key, value).catch(() => {});
        return value;
      }, controller.signal, priority).finally(() => {
        job.settled = true;
        if (state.running.get(key) === job) state.running.delete(key);
      });
      state.running.set(key, job);
    }
    return consume(state, key, job, signal);
  }
  return {
    render,
    setDiskThumbnailsEnabled(value) { diskThumbnailsEnabled = Boolean(value); },
    stats() { return Object.fromEntries(Object.entries(kinds).map(([key, value]) => [key, value.lru.stats])); },
    clear() {
      for (const state of Object.values(kinds)) {
        for (const job of state.running.values()) job.controller.abort();
        state.running.clear();
        state.lru.clear();
      }
    },
  };
}

module.exports = { createImageCache, createPreviewCancellation, normalizePreviewWidth, ByteLru };
