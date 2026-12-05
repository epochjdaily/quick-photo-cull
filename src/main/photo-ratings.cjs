const path = require('node:path');
const { pathKey } = require('./group-copy.cjs');
const { fileIdentity, identityAt, sameIdentity } = require('./managed-files.cjs');
const { assetFiles, filesForFormat, relativeIn } = require('./photo-assets.cjs');
const { EMPTY_STAR_COUNTS, STAR_STAGES: stages } = require('../shared/workspace-view.cjs');

function emptyRating() {
  return { rating: 0, skipped: false, reviewed: { first: false, second: false, third: false } };
}

const grades = ['unrated', 'one', 'two', 'three'];

function countRating(counts, photo, change) {
  counts.all += change;
  if (photo.skipped) {
    counts.skipped += change;
    return;
  }
  counts[grades[photo.rating]] += change;
  const stage = stages[photo.rating];
  if (stage && !photo.reviewed[stage]) counts[stage] += change;
}

function ratingMatchCount(counts, { stage, ratingFilter }) {
  if (stage !== 'all') return counts[stage];
  if (['all', 'unrated', 'skipped'].includes(ratingFilter)) return counts[ratingFilter];
  const rating = Number(ratingFilter[0]);
  return ratingFilter.endsWith('+') ? grades.slice(rating).reduce((total, grade) => total + counts[grade], 0) : counts[grades[rating]];
}

function countInFormats(index, photo, state, change) {
  countRating(index.counts.all, state, change);
  for (const format of ['raw', 'jpg']) {
    if (filesForFormat(photo, format).length) countRating(index.counts[format], state, change);
  }
}

function buildRatingIndex(photos) {
  const index = {
    byMember: new Map(),
    counts: { all: { ...EMPTY_STAR_COUNTS }, raw: { ...EMPTY_STAR_COUNTS }, jpg: { ...EMPTY_STAR_COUNTS } },
  };
  for (const photo of photos) addIndexedPhoto(index, photo);
  return index;
}

function replaceIndexedPhotos(previous, removed, added) {
  const { all, raw, jpg } = previous.counts;
  const next = { byMember: new Map(previous.byMember), counts: { all: { ...all }, raw: { ...raw }, jpg: { ...jpg } } };
  for (const photo of removed) removeIndexedPhoto(next, photo);
  for (const photo of added) addIndexedPhoto(next, photo);
  return next;
}

function addIndexedPhoto(index, photo) {
  for (const key of memberRatingKeys(photo)) index.byMember.set(key, photo.id);
  countInFormats(index, photo, photo, 1);
}

function removeIndexedPhoto(index, photo) {
  for (const key of memberRatingKeys(photo)) index.byMember.delete(key);
  countInFormats(index, photo, photo, -1);
}

function applyIndexedRating(index, photo, state) {
  if (!sameRating(photo, state)) {
    countInFormats(index, photo, photo, -1);
    countInFormats(index, photo, state, 1);
  }
  Object.assign(photo, state);
}

function validateRatingChanges(request) {
  const changes = request?.changes;
  if (!Array.isArray(changes) || !changes.length || new Set(changes.map((change) => change?.id)).size !== changes.length ||
      changes.some((change) => !validChange(change))) throw new Error('无效的星级操作。');
  return changes;
}

function validChange(change) {
  return typeof change?.id === 'string' && change.id &&
    (change.rating !== undefined || change.skip !== undefined || change.reviewed !== undefined) &&
    (change.rating === undefined || [0, 1, 2, 3].includes(change.rating)) &&
    (change.skip === undefined || typeof change.skip === 'boolean') &&
    (change.reviewed === undefined || stages.includes(change.reviewed));
}

function updatedRating(photo, change) {
  const { rating, skipped, reviewed } = photo;
  const next = change.rating === 0 ? emptyRating() : { rating, skipped, reviewed: { ...reviewed } };
  if (change.rating > 0) {
    next.rating = change.rating;
    next.skipped = false;
    if (next.rating !== rating) for (const [index, stage] of stages.entries()) next.reviewed[stage] = index < next.rating;
  }
  if (change.skip !== undefined) next.skipped = change.skip;
  if (change.reviewed !== undefined) next.reviewed[change.reviewed] = true;
  return next;
}

function ratingKey(folder, file) {
  // A NUL cannot occur in an actual filename, so exact paths cannot alias old keys.
  return '\0' + path.relative(folder, file);
}

function legacyKey(folder, file) {
  return pathKey(path.relative(folder, file));
}

function memberRatingKeys(photo) {
  return assetFiles(photo).map((member) => ratingKey(photo.folder, member.path));
}

function hasRatingRecords(photo, records) {
  return assetFiles(photo).some((member) => records.has(ratingKey(photo.folder, member.path)) || records.has(legacyKey(photo.folder, member.path)));
}

function hasLegacyRating(photo, records) {
  return assetFiles(photo).some((member) => records.has(legacyKey(photo.folder, member.path)));
}

function migrateLegacyRatings(photos, records) {
  const candidates = new Map();
  for (const photo of photos) {
    for (const member of assetFiles(photo)) {
      const oldKey = legacyKey(photo.folder, member.path);
      const old = records.get(oldKey);
      if (!old) continue;
      if (!member.identity) {
        candidates.set(oldKey, null);
        continue;
      }
      if (!identityAt(member.identity, old.identity)) continue;
      const key = ratingKey(photo.folder, member.path);
      if (candidates.has(oldKey)) candidates.set(oldKey, null);
      else candidates.set(oldKey, { key, record: old });
    }
  }
  const updates = [];
  for (const [oldKey, candidate] of candidates) {
    if (!candidate) continue;
    const { key, record } = candidate;
    const exact = records.get(key);
    if (exact && !sameIdentity(exact.identity, record.identity)) continue;
    if (!exact) updates.push(candidate);
    updates.push({ key: oldKey, record: undefined });
  }
  return updates;
}

function memberRatings(photo, state) {
  return assetFiles(photo).map((member) => ({ key: ratingKey(photo.folder, member.path),
    record: { state, identity: fileIdentity(member.identity) } }));
}

function restoreRating(photo, records) {
  let state;
  const empty = { ...emptyRating(), ratingConflict: false };
  for (const member of assetFiles(photo)) {
    const record = records.get(ratingKey(photo.folder, member.path));
    if (!record) {
      if (records.has(legacyKey(photo.folder, member.path))) return empty;
      continue;
    }
    if (!identityAt(member.identity, record.identity) || ![0, 1, 2, 3].includes(record.state?.rating)) return empty;
    if (state && !sameRating(state, record.state)) return { ...empty, ratingConflict: true };
    state = record.state;
  }
  return state ? { ...state, ratingConflict: false } : empty;
}

function restoredMemberRatings(photo, record, moved, records) {
  const previous = record.members ?? [record];
  const restored = moved.members ?? [{ from: record.path, to: moved.path, fingerprint: moved.fingerprint }];
  const members = assetFiles(photo);
  if (members.length !== previous.length || members.length !== restored.length) return [];
  return members.flatMap((member, index) => {
    const old = previous[index];
    const placed = restored[index];
    const from = old.lastOriginalPath ?? old.originalPath;
    const original = old.originalFingerprint;
    if (!relativeIn(from, photo.folder) || placed.from !== old.path || placed.to !== member.path ||
        !original?.hash || old.fingerprint?.hash !== original.hash || placed.fingerprint?.hash !== original.hash ||
        original.size !== placed.fingerprint.size || !identityAt(member.identity, placed.fingerprint)) return [];
    const beforeKey = ratingKey(photo.folder, from);
    const exact = records.get(beforeKey);
    const saved = exact ?? records.get(legacyKey(photo.folder, from));
    const state = sameIdentity(saved?.identity, original) ? saved.state : undefined;
    return [{ beforeKey, beforeIdentity: original, key: ratingKey(photo.folder, member.path),
      identity: fileIdentity(member.identity), state }];
  });
}

function sameRating(first, second) {
  return first.rating === second.rating && first.skipped === second.skipped &&
    stages.every((stage) => first.reviewed?.[stage] === second.reviewed?.[stage]);
}

module.exports = { addIndexedPhoto, applyIndexedRating, buildRatingIndex, emptyRating, hasLegacyRating, hasRatingRecords,
  memberRatings, migrateLegacyRatings, ratingKey, ratingMatchCount, removeIndexedPhoto, replaceIndexedPhotos,
  restoreRating, restoredMemberRatings, sameRating, updatedRating, validateRatingChanges };
