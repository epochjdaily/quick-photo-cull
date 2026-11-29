const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const { probe, unchanged } = require('./group-copy.cjs');
const { ensureSourceParent } = require('./photo-assets.cjs');

const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const xmp = 'http://ns.adobe.com/xap/1.0/';
const dc = 'http://purl.org/dc/elements/1.1/';
const defaultPacket = `<?xml version="1.0" encoding="UTF-8"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${rdf}"><rdf:Description rdf:about=""/></rdf:RDF></x:xmpmeta>\n`;

function element(parent, namespace, name) {
  return Array.from(parent.childNodes).find((child) => child.nodeType === 1 && child.namespaceURI === namespace && child.localName === name);
}

function qualified(node, namespace, preferred, name) {
  const current = node.lookupPrefix(namespace);
  if (current) return `${current}:${name}`;
  let prefix = preferred;
  for (let suffix = 1; node.lookupNamespaceURI(prefix) && node.lookupNamespaceURI(prefix) !== namespace; suffix += 1) {
    prefix = `${preferred}${suffix}`;
  }
  return `${prefix}:${name}`;
}

function updatePacket(source, rating, labels) {
  if (/<!DOCTYPE|<!ENTITY/iu.test(source)) throw new Error('XMP 包含外部声明，已保留原文件。');
  if (/^\uFEFF?<\?xml[^>]+encoding\s*=\s*['"](?!utf-8['"])/iu.test(source)) throw new Error('XMP 文件使用了未支持的编码。');
  const errors = [];
  const document = new DOMParser({ onError: (_level, message) => errors.push(message) }).parseFromString(source, 'application/xml');
  const rdfRoot = document.getElementsByTagNameNS(rdf, 'RDF').item(0);
  if (errors.length || !rdfRoot) throw new Error('现有 XMP 不是可编辑的 RDF 文档。');
  const descriptions = Array.from(rdfRoot.childNodes).filter((child) => child.nodeType === 1 &&
    child.namespaceURI === rdf && child.localName === 'Description');
  let description = descriptions.find((entry) => entry.getAttributeNS(rdf, 'about') === '') ?? descriptions[0];
  if (!description) {
    description = document.createElementNS(rdf, qualified(rdfRoot, rdf, 'rdf', 'Description'));
    description.setAttributeNS(rdf, qualified(rdfRoot, rdf, 'rdf', 'about'), '');
    rdfRoot.appendChild(description);
  }
  if (rating !== null) {
    const hasRating = descriptions.find((entry) => entry.hasAttributeNS(xmp, 'Rating') || element(entry, xmp, 'Rating')) ?? description;
    const ratingAttr = hasRating.getAttributeNodeNS(xmp, 'Rating');
    const ratingNode = element(hasRating, xmp, 'Rating');
    if (ratingAttr) ratingAttr.value = String(rating);
    else if (ratingNode) ratingNode.textContent = String(rating);
    else hasRating.setAttributeNS(xmp, qualified(hasRating, xmp, 'xmp', 'Rating'), String(rating));
  }
  if (labels.length) {
    const location = descriptions.find((entry) => entry.hasAttributeNS(dc, 'subject') || element(entry, dc, 'subject')) ?? description;
    if (location.hasAttributeNS(dc, 'subject')) throw new Error('XMP 现有关键词格式无法安全合并。');
    let subject = element(location, dc, 'subject');
    let bag;
    if (subject) {
      bag = element(subject, rdf, 'Bag');
      if (!bag) throw new Error('XMP 现有关键词格式无法安全合并。');
    } else {
      subject = document.createElementNS(dc, qualified(location, dc, 'dc', 'subject'));
      bag = document.createElementNS(rdf, qualified(location, rdf, 'rdf', 'Bag'));
      subject.appendChild(bag);
      location.appendChild(subject);
    }
    const existing = new Set(Array.from(bag.childNodes).filter((entry) => entry.nodeType === 1 && entry.namespaceURI === rdf &&
      entry.localName === 'li').map((entry) => entry.textContent));
    for (const label of labels) {
      if (existing.has(label)) continue;
      const item = document.createElementNS(rdf, qualified(location, rdf, 'rdf', 'li'));
      item.textContent = label;
      bag.appendChild(item);
      existing.add(label);
    }
  }
  return new XMLSerializer().serializeToString(document);
}

async function writePacket(target, rating, labels) {
  const before = await probe(target);
  if (before && (!before.isFile() || before.isSymbolicLink())) throw new Error('XMP 路径不是实际文件。');
  const source = before ? new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(target)) : defaultPacket;
  const updated = updatePacket(source, rating, labels);
  const temporary = path.join(path.dirname(target), `.photo-xmp-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, updated, { flag: 'wx', mode: before ? Number(before.mode & 0o777n) : 0o644, flush: true });
    if (before) {
      const current = await probe(target);
      if (!current?.isFile() || !unchanged(before, current)) throw new Error('XMP 在导出期间发生变化。');
      await fs.rename(temporary, target);
    } else {
      try {
        await fs.link(temporary, target);
      } catch (error) {
        if (!['EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(error.code)) throw error;
        await fs.copyFile(temporary, target, constants.COPYFILE_EXCL);
      }
    }
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

async function exportSidecars(folder, assets) {
  const written = [];
  const failed = [];
  const byDirectory = new Map();
  for (const { file, rating, labels } of assets) {
    const filename = `${path.parse(file).name}.xmp`;
    let target = path.join(path.dirname(file), filename);
    try {
      const directory = await ensureSourceParent(file, folder);
      if (!byDirectory.has(directory)) byDirectory.set(directory, await fs.readdir(directory));
      const names = byDirectory.get(directory);
      const matches = names.filter((name) => name.normalize('NFC').toLowerCase() === filename.normalize('NFC').toLowerCase());
      if (matches.length > 1) throw new Error('发现多个同名 XMP，已保留原文件。');
      target = path.join(directory, matches[0] ?? filename);
      await writePacket(target, rating, labels);
      if (!matches.length) names.push(filename);
      written.push(target);
    } catch (error) {
      failed.push({ path: target, name: path.basename(file), error: error.message });
    }
  }
  return { written, failed };
}

module.exports = { exportSidecars };
