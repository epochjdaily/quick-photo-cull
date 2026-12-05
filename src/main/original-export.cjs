const fs = require('node:fs/promises');
const path = require('node:path');
const { copyAsset, numberedName, pathKey, probe } = require('./group-copy.cjs');
const { fileIdentity, identityAt } = require('./managed-files.cjs');
const { ensureSourceParent, filesForFormat, relativeIn } = require('./photo-assets.cjs');

const missingFormat = { all: '没有可导出的原件。', raw: '没有 RAW 原件。', jpg: '没有 JPG 原件。' };
const previewBatchSize = 24;

function portableName(name) {
  return name.normalize('NFC').toLowerCase();
}

async function verifyDirectory(directory, previous, message) {
  const current = await probe(directory);
  if (!current?.isDirectory() || pathKey(await fs.realpath(directory)) !== pathKey(directory) ||
      (previous && (current.dev !== previous.dev || current.ino !== previous.ino || current.birthtimeNs !== previous.birthtimeNs))) {
    throw new Error(message);
  }
  return current;
}

async function verifySourceFile(file, sourceFolder, identity, ctimeNs) {
  await ensureSourceParent(file, sourceFolder);
  const current = await probe(file);
  if (!identityAt(current, identity) || (ctimeNs !== undefined && current.ctimeNs !== ctimeNs)) {
    throw new Error(`原件已移动或改变：${path.basename(file)}`);
  }
  return current;
}

async function snapshotMembers(members, sourceFolder) {
  const names = new Set();
  const files = [];
  for (const member of members) {
    const originalName = path.basename(member.path);
    if (!member.identity) throw new Error(`无法核验原件：${originalName}`);
    const identity = fileIdentity(member.identity);
    const current = await verifySourceFile(member.path, sourceFolder, identity);
    let name = originalName;
    // Case variants in one group also need to work on case-insensitive output volumes.
    for (let suffix = 2; names.has(portableName(name)); suffix += 1) name = numberedName(originalName, suffix);
    names.add(portableName(name));
    files.push({ name, path: member.path, identity, ctimeNs: current.ctimeNs });
  }
  return files;
}

async function snapshotPhoto(photo, sourceFolder, format) {
  const details = { id: photo.id, name: photo.name, path: photo.path, rating: photo.rating };
  const members = filesForFormat(photo, format);
  if (!members.length) return { ...details, reason: missingFormat[format] };
  try {
    return { ...details, files: await snapshotMembers(members, sourceFolder) };
  } catch (error) {
    return { ...details, reason: error.message };
  }
}

async function prepareOriginalExport({ sourceFolder, photos, condition, rating, format }) {
  if (!['exact', 'at-least'].includes(condition) || ![1, 2, 3].includes(rating) || !Object.hasOwn(missingFormat, format)) {
    throw new Error('请选择有效的导出星级与文件格式。');
  }
  const sourceIdentity = await verifyDirectory(sourceFolder, null, '原照片文件夹已不可用，请重新打开。');
  const matching = [...photos].filter((photo) => !photo.skipped && [1, 2, 3].includes(photo.rating) &&
    (condition === 'exact' ? photo.rating === rating : photo.rating >= rating));
  const items = [];
  const skipped = [];
  let fileCount = 0;
  for (let index = 0; index < matching.length; index += previewBatchSize) {
    const batch = matching.slice(index, index + previewBatchSize);
    const snapshots = await Promise.all(batch.map((photo) => snapshotPhoto(photo, sourceFolder, format)));
    for (const snapshot of snapshots) {
      if (snapshot.files) {
        items.push(snapshot);
        fileCount += snapshot.files.length;
      } else {
        skipped.push(snapshot);
      }
    }
  }
  return {
    plan: { sourceFolder, sourceIdentity, items, skipped },
    preview: {
      matchedCount: items.length + skipped.length, photoCount: items.length, fileCount,
      items: items.map((item) => ({ ...item, files: item.files.map(({ path: file }) => ({ name: path.basename(file), path: file })) })), skipped,
    },
  };
}

async function runOriginalExport(plan, destination, { onProgress = () => {}, signal } = {}) {
  if (typeof destination !== 'string' || !path.isAbsolute(destination)) throw new Error('请选择有效的导出文件夹。');
  const { sourceFolder, sourceIdentity, items, skipped } = plan;
  await verifyDirectory(sourceFolder, sourceIdentity, '原照片文件夹已改变，请重新预览导出。');
  const outputFolder = await fs.realpath(destination);
  if (pathKey(sourceFolder) === pathKey(outputFolder) || relativeIn(outputFolder, sourceFolder)) {
    throw new Error('请选择源照片文件夹之外的导出位置。');
  }
  const outputMessage = '导出文件夹已移动或替换，请重新选择。';
  const outputIdentity = await verifyDirectory(outputFolder, null, outputMessage);
  const existingTargetNames = await fs.readdir(outputFolder);
  const verifySource = async (file) => {
    await verifyDirectory(outputFolder, outputIdentity, outputMessage);
    await verifyDirectory(sourceFolder, sourceIdentity, '原照片文件夹已改变，请重新预览导出。');
    return verifySourceFile(file.path, sourceFolder, file.identity, file.ctimeNs);
  };

  const claimed = new Set();
  const completed = [];
  const failed = [];
  let copiedCount = 0;
  let reusedCount = 0;
  onProgress({ current: 0, done: 0, total: items.length, name: '' });
  for (const [index, { files, ...details }] of items.entries()) {
    if (signal?.aborted) break;
    try {
      const copy = await copyAsset(files, outputFolder, verifySource, {
        reuseLinkedTargets: false,
        existingTargetNames,
        avoidTargets: (file) => claimed.has(portableName(path.basename(file))),
      });
      for (const file of copy.files) {
        claimed.add(portableName(file.name));
        if (file.status === 'copied') copiedCount += 1;
        else reusedCount += 1;
      }
      completed.push({ ...details, files: copy.files });
    } catch (error) {
      failed.push({ ...details, error: error.message });
    }
    onProgress({ current: index + 1, done: index + 1, total: items.length, name: details.name });
  }
  return {
    outputFolder, completedCount: completed.length, fileCount: copiedCount + reusedCount, copiedCount, reusedCount,
    completed, skipped, failed, canceled: Boolean(signal?.aborted && completed.length + failed.length < items.length),
  };
}

module.exports = { prepareOriginalExport, runOriginalExport };
