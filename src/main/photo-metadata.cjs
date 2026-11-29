const fs = require('node:fs/promises');
const path = require('node:path');
const { extractRawPreview, isRawFile, jpegHeader } = require('./raw-preview.cjs');

const EXIF_TAGS = [
  'DateTimeOriginal', 'CreateDate', 'OffsetTimeOriginal', 'OffsetTimeDigitized',
  'ExposureTime', 'FNumber', 'ISO', 'ISOSpeed', 'FocalLength', 'FocalLengthIn35mmFormat',
  'FocalLengthIn35mmFilm', 'ExifImageWidth', 'ExifImageHeight', 'ImageWidth', 'ImageHeight', 'Orientation',
];
const SMALL_HEADER = 256 * 1024;
const cache = new Map();

function optional(moduleName) {
  try { return require(moduleName); } catch { return undefined; }
}

const exifr = optional('exifr');
const sharp = optional('sharp');

function number(value) {
  const candidate = Number(Array.isArray(value) ? value[0] : value);
  return Number.isFinite(candidate) && candidate > 0 ? candidate : null;
}

function captureTime(date, offset) {
  if (date instanceof Date) return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
  if (typeof date !== 'string') return null;
  const parsed = /^(\d{4}):(\d\d):(\d\d)\s+(\d\d):(\d\d):(\d\d)(?:\.(\d+))?$/.exec(date.trim());
  if (!parsed) return null;
  const [, year, month, day, hours, minutes, seconds, fraction] = parsed;
  const time = `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${fraction ? '.' + fraction : ''}`;
  const stamp = new Date(time + (/^[+-]\d\d:\d\d$/.test(offset) ? offset : ''));
  return Number.isFinite(stamp.valueOf()) ? stamp.toISOString() : null;
}

async function readExif(input) {
  if (!exifr) return {};
  try {
    return await exifr.parse(input, {
      pick: EXIF_TAGS, gps: false, translateValues: false, reviveValues: false,
      chunked: true, chunkLimit: 5,
    }) ?? {};
  } catch {
    return {};
  }
}

function orientedDimensions(width, height, orientation) {
  return [5, 6, 7, 8].includes(Number(orientation)) ? { width: height, height: width } : { width, height };
}

async function bmpOrJpegHeader(file) {
  const handle = await fs.open(file, 'r');
  try {
    const bytes = Buffer.allocUnsafe(SMALL_HEADER);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead >= 26 && bytes.toString('ascii', 0, 2) === 'BM') {
      const dibSize = bytes.readUInt32LE(14);
      return dibSize === 12
        ? { width: bytes.readUInt16LE(18), height: bytes.readUInt16LE(20) }
        : { width: Math.abs(bytes.readInt32LE(18)), height: Math.abs(bytes.readInt32LE(22)) };
    }
    return jpegHeader(bytes.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

async function photoDimensions(file, tags, embedded) {
  const exifWidth = number(tags.ExifImageWidth ?? tags.ImageWidth);
  const exifHeight = number(tags.ExifImageHeight ?? tags.ImageHeight);
  if (isRawFile(file)) {
    if (exifWidth && exifHeight) return orientedDimensions(exifWidth, exifHeight, tags.Orientation);
    if (!embedded) return { width: null, height: null };
    if (sharp) {
      try {
        const metadata = await sharp(embedded).metadata();
        return metadata.autoOrient ?? orientedDimensions(metadata.width, metadata.height, metadata.orientation ?? tags.Orientation);
      } catch { /* JPEG header fallback below. */ }
    }
    const header = jpegHeader(embedded);
    return orientedDimensions(header?.width ?? null, header?.height ?? null, tags.Orientation);
  }
  if (sharp) {
    try {
      const metadata = await sharp(file).metadata();
      return metadata.autoOrient ?? orientedDimensions(metadata.width, metadata.height, metadata.orientation ?? tags.Orientation);
    } catch { /* Handles formats such as BMP via their dimensions below. */ }
  }
  if (exifWidth && exifHeight) return orientedDimensions(exifWidth, exifHeight, tags.Orientation);
  const header = await bmpOrJpegHeader(file).catch(() => null);
  return orientedDimensions(header?.width ?? null, header?.height ?? null, tags.Orientation);
}

async function readPhotoMetadata(file, { includeDimensions = true } = {}) {
  const stat = await fs.stat(file, { bigint: true });
  if (!stat.isFile()) throw new Error('找不到照片文件。');
  const key = JSON.stringify([file, String(stat.dev), String(stat.ino), String(stat.mtimeNs), String(stat.size), includeDimensions]);
  if (cache.has(key)) {
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
  }
  const tags = await readExif(file);
  let embedded;
  const needsCaptureTime = !tags.DateTimeOriginal && !tags.CreateDate;
  const needsResolution = includeDimensions && (!tags.ExifImageWidth || !tags.ExifImageHeight);
  if (isRawFile(file) && (needsCaptureTime || needsResolution)) {
    embedded = await extractRawPreview(file).catch(() => null);
    if (embedded) {
      const fallback = await readExif(embedded);
      for (const [name, value] of Object.entries(fallback)) if (tags[name] == null) tags[name] = value;
    }
  }
  const resolution = includeDimensions ? await photoDimensions(file, tags, embedded) : {};
  const extension = path.extname(file).slice(1).toUpperCase();
  const metadata = {
    capturedAt: captureTime(tags.DateTimeOriginal ?? tags.CreateDate, tags.OffsetTimeOriginal ?? tags.OffsetTimeDigitized),
    shutter: number(tags.ExposureTime),
    aperture: number(tags.FNumber),
    iso: number(tags.ISO ?? tags.ISOSpeed),
    focalLength: number(tags.FocalLength),
    focalLength35mm: number(tags.FocalLengthIn35mmFormat ?? tags.FocalLengthIn35mmFilm),
    width: number(resolution.width),
    height: number(resolution.height),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1e6,
    format: extension === 'JPEG' ? 'JPG' : extension,
  };
  cache.set(key, metadata);
  while (cache.size > 600) cache.delete(cache.keys().next().value);
  return metadata;
}

function clearPhotoMetadata() { cache.clear(); }

module.exports = { readPhotoMetadata, clearPhotoMetadata };
