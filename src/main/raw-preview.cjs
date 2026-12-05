const fs = require('node:fs/promises');
const path = require('node:path');

const RAW_EXTENSIONS = new Set(['.arw', '.cr2', '.cr3', '.nef', '.raf', '.dng', '.orf', '.rw2']);
const MAX_JPEG_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_BYTES = 192 * 1024 * 1024;
const SCAN_CHUNK = 512 * 1024;
const HEADER_LIMIT = 256 * 1024;
const jpegStart = Buffer.from([0xff, 0xd8, 0xff]);
const jpegEnd = Buffer.from([0xff, 0xd9]);
const cache = new Map();
const pending = new Map();
let cachedBytes = 0;

function isRawFile(file) {
  return typeof file === 'string' && RAW_EXTENSIONS.has(path.extname(file).toLowerCase());
}

function jpegHeader(bytes) {
  if (bytes.length < 4 || !bytes.subarray(0, 3).equals(jpegStart)) return null;
  let start = 2;
  let width = 0;
  let height = 0;
  while (start + 3 < bytes.length) {
    if (bytes[start++] !== 0xff) return null;
    while (bytes[start] === 0xff) start += 1;
    const marker = bytes[start++];
    if (marker === 0xd9 || start + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(start);
    const segmentEnd = start + length;
    if (length < 2 || segmentEnd > bytes.length) return null;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8 && bytes[start + 2] === 8) {
      height = bytes.readUInt16BE(start + 3);
      width = bytes.readUInt16BE(start + 5);
    }
    if (marker === 0xda) return width && height ? { width, height, scanStart: segmentEnd } : null;
    start = segmentEnd;
  }
  return null;
}

async function readAt(file, position, length) {
  const target = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(target, filled, length - filled, position + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return target.subarray(0, filled);
}

async function tiffPreviews(file, header, fileSize, signal) {
  const order = header.toString('ascii', 0, 2);
  if (order !== 'II' && order !== 'MM') return [];
  const little = order === 'II';
  const read16 = (bytes, offset) => little ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset);
  const read32 = (bytes, offset) => little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
  const magic = read16(header, 2);
  if (![42, 0x55, 0x4f52, 0x5352].includes(magic)) return [];
  const pending = [read32(header, 4)];
  const visited = new Set();
  const candidates = [];

  async function values(entry) {
    const type = read16(entry, 2);
    const count = read32(entry, 4);
    if (![3, 4, 13].includes(type) || !count || count > 32) return [];
    const width = type === 3 ? 2 : 4;
    const length = width * count;
    const bytes = length <= 4 ? entry.subarray(8) : await readAt(file, read32(entry, 8), length);
    if (bytes.length < length) return [];
    const read = width === 2 ? read16 : read32;
    return Array.from({ length: count }, (_, index) => read(bytes, index * width));
  }

  while (pending.length && visited.size < 32) {
    signal?.throwIfAborted();
    const offset = pending.shift();
    if (offset < 8 || offset + 2 > fileSize || visited.has(offset)) continue;
    visited.add(offset);
    const countBytes = await readAt(file, offset, 2);
    if (countBytes.length < 2) continue;
    const count = read16(countBytes, 0);
    if (count > 512) continue;
    const directory = await readAt(file, offset + 2, count * 12 + 4);
    if (directory.length < count * 12 + 4) continue;
    const useful = new Map();
    for (let index = 0; index < count; index += 1) {
      const entry = directory.subarray(index * 12, (index + 1) * 12);
      const tag = read16(entry, 0);
      if ([259, 273, 279, 324, 325, 330, 513, 514, 34665].includes(tag)) useful.set(tag, await values(entry));
    }
    pending.push(read32(directory, count * 12), ...(useful.get(330) ?? []), ...(useful.get(34665) ?? []));
    const locations = [[513, 514]];
    if ([6, 7].includes(useful.get(259)?.[0])) locations.push([273, 279], [324, 325]);
    for (const [offsetTag, lengthTag] of locations) {
      const offsets = useful.get(offsetTag) ?? [];
      const lengths = useful.get(lengthTag) ?? [];
      for (let index = 0; index < Math.min(offsets.length, lengths.length); index += 1) {
        candidates.push({ offset: offsets[index], length: lengths[index] });
      }
    }
  }
  return candidates;
}

async function takeBestAt(file, candidates, fileSize, signal) {
  let best = null;
  for (const { offset, length } of candidates) {
    signal?.throwIfAborted();
    if (offset < 0 || length < 32 || length > MAX_JPEG_BYTES || offset + length > fileSize) continue;
    const header = jpegHeader(await readAt(file, offset, Math.min(HEADER_LIMIT, length)));
    const area = header?.width * header?.height;
    if (!area || (best && area <= best.area)) continue;
    const bytes = await readAt(file, offset, length);
    const end = bytes.indexOf(jpegEnd, header.scanStart);
    if (end >= 0) best = { bytes: bytes.subarray(0, end + 2), area, ...header };
  }
  return best;
}

async function findEnd(file, start, fileSize, signal) {
  const limit = Math.min(fileSize, start + MAX_JPEG_BYTES);
  let offset = start;
  while (offset < limit) {
    signal?.throwIfAborted();
    const bytes = await readAt(file, offset, Math.min(SCAN_CHUNK, limit - offset));
    const end = bytes.indexOf(jpegEnd);
    if (end >= 0) return offset + end + 2;
    if (bytes.length < 2) break;
    offset += bytes.length - 1;
  }
  return -1;
}

async function scanJpegs(file, fileSize, initial, signal) {
  let best = initial;
  let inspected = 0;
  const ranges = fileSize <= MAX_SCAN_BYTES ? [[0, fileSize]] : [[0, MAX_SCAN_BYTES / 2], [fileSize - MAX_SCAN_BYTES / 2, fileSize]];
  for (const [start, limit] of ranges) {
    let offset = start;
    while (offset + 2 < limit && inspected < 1024) {
      signal?.throwIfAborted();
      const bytes = await readAt(file, offset, Math.min(SCAN_CHUNK, limit - offset));
      if (bytes.length < 3) break;
      let resume = offset + bytes.length - 2;
      for (let index = bytes.indexOf(jpegStart); index >= 0; index = bytes.indexOf(jpegStart, index + 3)) {
        inspected += 1;
        const position = offset + index;
        const candidate = jpegHeader(await readAt(file, position, Math.min(HEADER_LIMIT, fileSize - position)));
        const area = candidate?.width * candidate?.height;
        if (area && (!best || area > best.area)) {
          const end = await findEnd(file, position + candidate.scanStart, fileSize, signal);
          if (end > position && end - position <= MAX_JPEG_BYTES) {
            best = { bytes: await readAt(file, position, end - position), area, ...candidate };
            if (end > resume) {
              resume = end;
              break;
            }
            index = end - offset - 3;
          }
        }
        if (inspected >= 1024) break;
      }
      offset = resume;
    }
  }
  return best?.bytes ?? null;
}

function remember(key, bytes) {
  if (cache.has(key)) {
    cachedBytes -= cache.get(key)?.length ?? 0;
    cache.delete(key);
  }
  cache.set(key, bytes);
  cachedBytes += bytes?.length ?? 0;
  while (cache.size > 6 || cachedBytes > 96 * 1024 * 1024) {
    const oldest = cache.keys().next().value;
    cachedBytes -= cache.get(oldest)?.length ?? 0;
    cache.delete(oldest);
  }
}

function fingerprint(file, stat) {
  return JSON.stringify([file, String(stat.dev), String(stat.ino), String(stat.mtimeNs), String(stat.size)]);
}

async function extractFromFile(file, expected, signal) {
  signal.throwIfAborted();
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    const fileSize = Number(stat.size);
    if (fingerprint(file, stat) !== expected) return null;
    const head = await readAt(handle, 0, Math.min(96, fileSize));
    const pointers = await tiffPreviews(handle, head, fileSize, signal);
    if (head.length >= 92 && head.toString('ascii', 0, 16) === 'FUJIFILMCCD-RAW ') {
      pointers.unshift({ offset: head.readUInt32BE(84), length: head.readUInt32BE(88) });
    }
    const direct = await takeBestAt(handle, pointers, fileSize, signal);
    const preview = direct && Math.max(direct.width, direct.height) >= 1920
      ? direct.bytes
      : await scanJpegs(handle, fileSize, direct, signal);
    signal.throwIfAborted();
    return preview;
  } finally {
    await handle.close();
  }
}

// Keep the subscriber cancellation contract aligned with preview-media.js. Only the last
// active subscriber may abort shared work, and it removes the pending entry before aborting.
function subscribe(key, work, signal) {
  return new Promise((resolve, reject) => {
    let listening = true;
    work.users += 1;
    function done() {
      if (!listening) return false;
      listening = false;
      signal?.removeEventListener('abort', stop);
      work.users -= 1;
      return true;
    }
    function stop() {
      if (!done()) return;
      reject(signal.reason);
      if (!work.users && pending.get(key) === work) {
        pending.delete(key);
        work.controller.abort();
      }
    }
    work.promise.then(
      (result) => { if (done()) resolve(result); },
      (error) => { if (done()) reject(error); },
    );
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

async function extractRawPreview(file, { signal } = {}) {
  if (!isRawFile(file)) return null;
  signal?.throwIfAborted();
  const stat = await fs.stat(file, { bigint: true });
  const fileSize = Number(stat.size);
  if (!stat.isFile() || !Number.isSafeInteger(fileSize) || fileSize < 32) return null;
  const key = fingerprint(file, stat);
  signal?.throwIfAborted();
  if (cache.has(key)) {
    const saved = cache.get(key);
    cache.delete(key);
    cache.set(key, saved);
    return saved;
  }
  let work = pending.get(key);
  if (!work) {
    const controller = new AbortController();
    work = { controller, users: 0 };
    work.promise = extractFromFile(file, key, controller.signal).then((preview) => {
      controller.signal.throwIfAborted();
      remember(key, preview);
      return preview;
    }).finally(() => {
      if (pending.get(key) === work) pending.delete(key);
    });
    pending.set(key, work);
  }
  return subscribe(key, work, signal);
}

module.exports = { RAW_EXTENSIONS, isRawFile, extractRawPreview, jpegHeader };
