const fs = require('node:fs/promises');
const { constants, createReadStream } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const windowsReservedName = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu;
const unsupportedHardLink = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV']);

function foldedName(value) {
  return value.normalize('NFC').toLowerCase();
}

function pathKey(value) {
  const normalized = path.normalize(value);
  return process.platform === 'win32' ? foldedName(normalized) : normalized;
}

function sameInode(first, second) {
  return first.ino !== 0n && first.dev === second.dev && first.ino === second.ino;
}

function reusableTarget(target, source, reuseLinkedTargets) {
  return target?.isFile() && (reuseLinkedTargets || (target.nlink === 1n && !sameInode(source, target)));
}

function validateGroupConfig(config, sourceFolder) {
  const outputRoot = config?.outputRoot ?? '';
  if (typeof outputRoot !== 'string' || (outputRoot && !path.isAbsolute(outputRoot))) {
    throw new Error('请选择有效的输出根目录。');
  }

  const values = config?.bindings ?? {};
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('数字分组配置无效。');
  }

  const bindings = {};
  const names = new Set();
  for (const [shortcut, value] of Object.entries(values)) {
    if (!shortcut || typeof value !== 'string') {
      throw new Error('分组需要有效快捷键和文件夹名。');
    }
    if (!value.trim()) continue;
    if (value.length > 255 || /[<>:"/\\|?*\x00-\x1F]/u.test(value) || /[. ]$/u.test(value) || windowsReservedName.test(value)) {
      throw new Error(`分组 ${shortcut} 的文件夹名无效：${value}`);
    }
    const key = foldedName(value);
    if (names.has(key)) throw new Error(`每个分组需要不同的文件夹名：${value}`);
    if (sourceFolder && outputRoot && pathKey(outputRoot) === pathKey(sourceFolder) && ['最近删除', '收藏'].includes(key)) {
      throw new Error(`「${value}」保留给应用管理功能。`);
    }
    names.add(key);
    bindings[shortcut] = value;
  }
  if (names.size && !outputRoot) throw new Error('请先选择输出根目录。');
  return { outputRoot, bindings, order: config?.order };
}

async function resolveGroupDirectory(outputRoot, name, sourceFolder, { create = true } = {}) {
  const expected = path.join(outputRoot, name);
  if (pathKey(expected) === pathKey(sourceFolder)) throw new Error('分组文件夹不能是当前源文件夹。');
  const root = await fs.realpath(outputRoot);
  if (pathKey(root) !== pathKey(outputRoot)) throw new Error('输出根目录的位置已改变，请重新选择。');

  let directoryInfo = await probe(expected);
  if (!directoryInfo && create) {
    try {
      await fs.mkdir(expected);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    directoryInfo = await fs.lstat(expected, { bigint: true });
  }
  if (!directoryInfo) return expected;
  if (!directoryInfo.isDirectory()) throw new Error(`分组位置必须是实际文件夹：${name}`);

  const sourceInfo = await fs.stat(sourceFolder, { bigint: true });
  if (sameInode(directoryInfo, sourceInfo)) throw new Error('分组文件夹不能是当前源文件夹。');
  return expected;
}

async function probe(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function unchanged(previous, current) {
  return previous.dev === current.dev && previous.ino === current.ino && previous.size === current.size
    && previous.mtimeNs === current.mtimeNs && previous.ctimeNs === current.ctimeNs;
}

async function publish(file, destination) {
  try {
    await fs.link(file, destination);
  } catch (error) {
    if (!unsupportedHardLink.has(error.code)) throw error;
    // Removable filesystems such as exFAT may not offer hard links.
    // Exclusive copying still protects existing files and cleans up on failure.
    await fs.copyFile(file, destination, constants.COPYFILE_EXCL);
  }
}

function numberedName(photoName, index) {
  if (index === 1) return photoName;
  const { name, ext } = path.parse(photoName);
  const suffix = ` (${index})${ext}`;
  const encoding = process.platform === 'win32' ? 'utf16le' : 'utf8';
  const limit = (encoding === 'utf16le' ? 510 : 255) - Buffer.byteLength(suffix, encoding);
  if (Buffer.byteLength(name, encoding) <= limit) return `${name}${suffix}`;

  let shortened = '';
  let length = 0;
  for (const character of name) {
    length += Buffer.byteLength(character, encoding);
    if (length > limit) break;
    shortened += character;
  }
  return `${shortened}${suffix}`;
}

async function linkOriginal(photo, destination, verifySource) {
  const before = await verifySource(photo);
  await fs.link(photo.path, destination);
  const linked = await probe(destination);
  if (!linked?.isFile() || !sameInode(before, linked) || before.size !== linked.size || before.mtimeNs !== linked.mtimeNs) {
    throw new Error(`硬链接来源在操作期间发生变化，请检查：${destination}`);
  }
}

function numberedCopies(filename, entries) {
  const indexedSuffixes = new Map();
  const extension = path.extname(filename);
  for (const entry of entries) {
    if (entry === filename) continue;
    const { name, ext } = path.parse(entry);
    const match = / \(([1-9]\d*)\)$/u.exec(name);
    if (!match || pathKey(ext) !== pathKey(extension)) continue;
    const index = Number(match[1]);
    if (index >= 2 && Number.isSafeInteger(index) && pathKey(numberedName(filename, index)) === pathKey(entry)) {
      indexedSuffixes.set(index, entry);
    }
  }
  return indexedSuffixes;
}

async function copyOriginal(photo, target, verifySource, {
  reuseExisting = true, reuseLinkedTargets = true, strategy = 'copy', avoidTargets = () => false, existingTargetNames,
} = {}) {
  const before = await verifySource(photo);
  const indexedSuffixes = numberedCopies(photo.name, existingTargetNames ?? await fs.readdir(target));

  let sourceHash;
  let hashPath = photo.path;
  const canReuse = async (candidate) => {
    if (!reuseExisting || avoidTargets(candidate)) return false;
    const info = await probe(candidate);
    if (!reusableTarget(info, before, reuseLinkedTargets) || info.size !== before.size) return false;
    sourceHash ??= await sha256(hashPath);
    let candidateHash;
    try {
      candidateHash = await sha256(candidate);
    } catch (error) {
      if (['ENOENT', 'EPERM', 'EACCES'].includes(error.code)) return false;
      throw error;
    }
    if (candidateHash !== sourceHash) return false;
    const after = await probe(candidate);
    return reusableTarget(after, before, reuseLinkedTargets) && unchanged(info, after);
  };

  // Check all known numbered variants before filling a gap in the sequence.
  const sortedSuffixes = [...indexedSuffixes].sort(([first], [second]) => first - second).map(([, filename]) => filename);
  for (const filename of [photo.name, ...sortedSuffixes]) {
    const candidate = path.join(target, filename);
    if (await canReuse(candidate)) {
      await verifySource(photo);
      return { status: 'exists', path: candidate, name: filename };
    }
  }

  if (strategy === 'hardlink') {
    for (let index = 1; ; index += 1) {
      if (indexedSuffixes.has(index)) continue;
      const filename = numberedName(photo.name, index);
      const candidate = path.join(target, filename);
      if (avoidTargets(candidate)) continue;
      try {
        await linkOriginal(photo, candidate, verifySource);
        return { status: 'copied', path: candidate, name: filename, method: 'hardlink' };
      } catch (error) {
        if (unsupportedHardLink.has(error.code)) break;
        if (error.code !== 'EEXIST') throw error;
        if (await canReuse(candidate)) return { status: 'exists', path: candidate, name: filename };
      }
    }
  }

  const staged = path.join(target, `.photo-copy-${randomUUID()}.tmp`);
  try {
    await fs.copyFile(photo.path, staged, constants.COPYFILE_EXCL);
    if (!unchanged(before, await verifySource(photo))) throw new Error('源照片在复制期间发生变化，请重新打开文件夹。');
    hashPath = staged;

    for (let index = 1; ; index += 1) {
      if (indexedSuffixes.has(index)) continue;
      const filename = numberedName(photo.name, index);
      const candidate = path.join(target, filename);
      if (avoidTargets(candidate)) continue;
      try {
        await publish(staged, candidate);
        return { status: 'copied', path: candidate, name: filename, ...(strategy === 'hardlink' ? { method: 'copy' } : {}) };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (await canReuse(candidate)) return { status: 'exists', path: candidate, name: filename };
      }
    }
  } finally {
    await fs.unlink(staged).catch(() => {});
  }
}

async function sameContents(source, target, sourceInfo, targetInfo, reuseLinkedTargets) {
  if (!reusableTarget(targetInfo, sourceInfo, reuseLinkedTargets) || sourceInfo.size !== targetInfo.size ||
      await sha256(source) !== await sha256(target)) return false;
  const current = await probe(target);
  return reusableTarget(current, sourceInfo, reuseLinkedTargets) && unchanged(targetInfo, current);
}

async function sameTarget(target, previous, source, reuseLinkedTargets) {
  const current = await probe(target);
  return reusableTarget(current, source, reuseLinkedTargets) && unchanged(previous, current);
}

async function findCompleteCopy(photos, directory, baseline, verifySource, {
  existingTargetNames, reuseLinkedTargets, avoidTargets,
}) {
  const suffixes = [...numberedCopies(photos[0].name, existingTargetNames).keys()].sort((a, b) => a - b);
  if (!suffixes.length) return null;
  // Try complete matching sets before an earlier vacant name can split a repeat export across suffixes.
  for (const suffix of [1, ...suffixes]) {
    const targets = photos.map((photo) => path.join(directory, numberedName(photo.name, suffix)));
    if (targets.some(avoidTargets)) continue;
    const existing = await Promise.all(targets.map(probe));
    if (!existing.every(Boolean)) continue;
    const contents = await Promise.all(photos.map((photo, member) =>
      sameContents(photo.path, targets[member], baseline[member], existing[member], reuseLinkedTargets)));
    if (!contents.every(Boolean)) continue;
    await Promise.all(photos.map(verifySource));
    const stable = await Promise.all(targets.map((target, member) =>
      sameTarget(target, existing[member], baseline[member], reuseLinkedTargets)));
    if (!stable.every(Boolean)) continue;
    const files = targets.map((target, member) => ({ status: 'exists', path: target, name: path.basename(target), originalPath: photos[member].path }));
    return { ...files[0], files };
  }
  return null;
}

async function copyExact(photo, destination, before, verifySource, strategy) {
  if (strategy === 'hardlink') {
    try {
      await linkOriginal(photo, destination, verifySource);
      return 'hardlink';
    } catch (error) {
      if (!unsupportedHardLink.has(error.code)) throw error;
    }
  }
  const staged = path.join(path.dirname(destination), `.photo-copy-${randomUUID()}.tmp`);
  try {
    await fs.copyFile(photo.path, staged, constants.COPYFILE_EXCL);
    if (!unchanged(before, await verifySource(photo))) throw new Error('源照片在复制期间发生变化，请重新打开文件夹。');
    await publish(staged, destination);
    return 'copy';
  } finally {
    await fs.unlink(staged).catch(() => {});
  }
}

async function removeCreatedCopy({ path: file, identity }) {
  const current = await probe(file);
  if (!current) return;
  if (current.dev !== identity.dev || current.ino !== identity.ino || current.size !== identity.size || current.mtimeNs !== identity.mtimeNs) {
    throw new Error(`保留已改变的目标文件：${file}`);
  }
  await fs.unlink(file);
}

async function copyAsset(photos, directory, verifySource, {
  reuseExisting = true, reuseLinkedTargets = true, strategy = 'copy', avoidTargets = () => false, existingTargetNames,
} = {}) {
  if (photos.length === 1) {
    const result = await copyOriginal(photos[0], directory, verifySource, {
      reuseExisting, reuseLinkedTargets, strategy, avoidTargets, existingTargetNames,
    });
    return { ...result, files: [{ ...result, originalPath: photos[0].path }] };
  }
  const baseline = await Promise.all(photos.map(verifySource));
  if (reuseExisting && existingTargetNames) {
    const complete = await findCompleteCopy(photos, directory, baseline, verifySource, { existingTargetNames, reuseLinkedTargets, avoidTargets });
    if (complete) return complete;
  }
  for (let index = 1; ; index += 1) {
    const targets = photos.map((photo) => path.join(directory, numberedName(photo.name, index)));
    if (targets.some(avoidTargets)) continue;
    const existing = await Promise.all(targets.map(probe));
    const reusable = await Promise.all(existing.map((info, member) => info && reuseExisting &&
      sameContents(photos[member].path, targets[member], baseline[member], info, reuseLinkedTargets)));
    if (existing.some((info, member) => info && !reusable[member])) continue;

    const files = [];
    const written = [];
    try {
      for (const [member, photo] of photos.entries()) {
        const target = targets[member];
        const name = path.basename(target);
        if (reusable[member]) {
          await verifySource(photo);
          files.push({ status: 'exists', path: target, name, originalPath: photo.path });
          continue;
        }
        const method = await copyExact(photo, target, baseline[member], verifySource, strategy);
        written.push({ path: target, identity: await probe(target) });
        files.push({ status: 'copied', path: target, name, originalPath: photo.path, method });
      }
      if (!reuseLinkedTargets) await Promise.all(files.map(async ({ status, path: target }, member) => {
        if (status !== 'exists') return;
        if (!await sameTarget(target, existing[member], baseline[member], reuseLinkedTargets)) {
          throw Object.assign(new Error(`已有导出文件在复制期间发生变化：${target}`), { code: 'EEXIST' });
        }
      }));
      return { ...files[0], status: written.length ? 'copied' : 'exists', files };
    } catch (error) {
      const rollback = await Promise.allSettled(written.map(removeCreatedCopy));
      if (rollback.some(({ status }) => status === 'rejected')) throw new AggregateError(
        [error, ...rollback.filter(({ status }) => status === 'rejected').map(({ reason }) => reason)], '成组复制失败，部分新文件无法安全回滚。');
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

module.exports = { copyAsset, copyOriginal, numberedName, pathKey, probe, resolveGroupDirectory, sha256, unchanged, validateGroupConfig };
