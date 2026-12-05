const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { numberedName, probe, sha256 } = require('./group-copy.cjs');

const MANAGED = Object.freeze({ recent: '最近删除', favorites: '收藏' });
const unavailableHardLink = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV']);

function fileIdentity(stat) {
  return { device: String(stat.dev), inode: String(stat.ino), size: String(stat.size), modified: String(stat.mtimeNs) };
}

function sameIdentity(stored, actual) {
  return Boolean(stored && actual && ['device', 'inode', 'size', 'modified'].every((key) => stored[key] === actual[key]));
}

function identityAt(stat, stored) {
  return Boolean(stat?.isFile() && sameIdentity(stored, fileIdentity(stat)));
}

async function fingerprint(file) {
  const before = await probe(file);
  if (!before?.isFile()) throw new Error(`找不到可核验的照片：${file}`);
  const initial = fileIdentity(before);
  const hash = await sha256(file);
  if (!identityAt(await probe(file), initial)) throw new Error(`照片在核验期间发生变化：${file}`);
  return { ...initial, hash };
}

async function matchesFingerprint(file, expected) {
  if (!identityAt(await probe(file), expected)) return false;
  const current = await fingerprint(file);
  return sameIdentity(current, expected) && current.hash === expected.hash;
}

async function ensureManagedDirectory(source, type, create = false) {
  const directory = path.join(source, MANAGED[type]);
  let stats = await probe(directory);
  if (!stats && create) {
    try {
      await fs.mkdir(directory);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    stats = await probe(directory);
  }
  if (stats && !stats.isDirectory()) throw new Error(`「${MANAGED[type]}」必须是当前目录内的实际文件夹：${directory}`);
  return { directory, exists: Boolean(stats) };
}

async function availablePath(directory, filename) {
  for (let suffix = 1; ; suffix += 1) {
    const target = path.join(directory, numberedName(filename, suffix));
    if (!await probe(target)) return target;
  }
}

async function copyExclusive(from, to) {
  try {
    await fs.link(from, to);
    return 'link';
  } catch (error) {
    if (!unavailableHardLink.has(error.code)) throw error;
    await fs.copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    return 'copy';
  }
}

async function matchesLinkedIdentity(from, to, expected) {
  const [source, destination] = await Promise.all([probe(from), probe(to)]);
  return source?.ino > 0n && identityAt(source, expected) && identityAt(destination, expected);
}

module.exports = { MANAGED, availablePath, copyExclusive, ensureManagedDirectory, fileIdentity, fingerprint, identityAt,
  matchesFingerprint, matchesLinkedIdentity, sameIdentity };
