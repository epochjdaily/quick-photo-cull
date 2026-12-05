const path = require('node:path');
const { pathKey } = require('./group-copy.cjs');
const { fileIdentity, identityAt } = require('./managed-files.cjs');
const { assetFiles } = require('./photo-assets.cjs');
const { sourceSettings } = require('./settings-store.cjs');
const { EMPTY_STAR_COUNTS, STAR_STAGES: stages } = require('../shared/workspace-view.cjs');

function emptyRating() {
  return { rating: 0, skipped: false, reviewed: { first: false, second: false, third: false } };
}

function ratingCounts(photos) {
  const counts = { ...EMPTY_STAR_COUNTS };
  const grades = ['unrated', 'one', 'two', 'three'];
  for (const photo of photos) {
    counts.all++;
    if (photo.skipped) {
      counts.skipped++;
      continue;
    }
    counts[grades[photo.rating]]++;
    const stage = stages[photo.rating];
    if (stage && !photo.reviewed[stage]) counts[stage]++;
  }
  return counts;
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

function memberKey(photo, member) {
  return pathKey(path.relative(photo.folder, member.path));
}

function memberRatingKeys(photo) {
  return assetFiles(photo).map((member) => memberKey(photo, member));
}

function memberRatings(photo, state) {
  return assetFiles(photo).map((member) => ({ key: memberKey(photo, member),
    record: { state, identity: fileIdentity(member.identity) } }));
}

function restoreRating(photo, records) {
  let state;
  const empty = { ...emptyRating(), ratingConflict: false };
  for (const member of assetFiles(photo)) {
    const record = records?.[memberKey(photo, member)];
    if (!record) continue;
    if (!identityAt(member.identity, record.identity) || ![0, 1, 2, 3].includes(record.state?.rating)) return empty;
    if (state && !sameRating(state, record.state)) return { ...empty, ratingConflict: true };
    state = record.state;
  }
  return state ? { ...state, ratingConflict: false } : empty;
}

function sameRating(first, second) {
  return first.rating === second.rating && first.skipped === second.skipped &&
    stages.every((stage) => first.reviewed?.[stage] === second.reviewed?.[stage]);
}

async function commitRatings(store, folder, records) {
  return store.update((settings) => {
    const source = sourceSettings(settings, folder);
    const saved = source.ratings ?? {};
    for (const { key, record } of records) {
      if (record) saved[key] = record;
      else delete saved[key];
    }
    settings.sources[folder] = { ...source, ratings: saved };
    return saved;
  });
}

module.exports = { commitRatings, emptyRating, memberRatingKeys, memberRatings, ratingCounts,
  restoreRating, sameRating, updatedRating, validateRatingChanges };
