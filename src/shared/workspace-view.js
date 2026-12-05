export const DEFAULT_VIEW = Object.freeze({
  sort: 'name', direction: 'asc', filter: 'all', workspace: 'files', format: 'all', stage: 'first', ratingFilter: 'all',
});

export const STAR_STAGES = Object.freeze(['first', 'second', 'third']);
export const EMPTY_STAR_COUNTS = Object.freeze({
  all: 0, first: 0, second: 0, third: 0, unrated: 0, skipped: 0, one: 0, two: 0, three: 0,
});

const viewKeys = Object.keys(DEFAULT_VIEW);
const sorts = ['name', 'capturedAt', 'size'];
const fileFilters = ['all', 'unprocessed', 'favorite', 'grouped'];
const formats = ['all', 'raw', 'jpg'];
const ratingFilters = ['all', 'unrated', 'skipped', '1', '2', '3', '1+', '2+', '3+'];
const naturalOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function validWorkspaceView(view) {
  return sorts.includes(view.sort) && ['asc', 'desc'].includes(view.direction) && fileFilters.includes(view.filter) &&
    ['files', 'stars'].includes(view.workspace) && formats.includes(view.format) &&
    (view.stage === 'all' || STAR_STAGES.includes(view.stage)) && ratingFilters.includes(view.ratingFilter);
}

export function mergeWorkspaceView(current, patch) {
  return Object.fromEntries(viewKeys.map((name) => [name, patch && Object.hasOwn(patch, name) ? patch[name] : current[name]]));
}

export function sameWorkspaceView(first, second) {
  return Boolean(first && second && viewKeys.every((key) => first[key] === second[key]));
}

export function roundRating(stage) {
  return STAR_STAGES.indexOf(stage) + 1 || null;
}

export function matchesRating(photo, view) {
  if (view.stage !== 'all') {
    const rating = roundRating(view.stage);
    return rating !== null && photo.rating === rating - 1 && !photo.skipped && !photo.reviewed?.[view.stage];
  }
  const filter = view.ratingFilter;
  if (filter === 'all') return true;
  if (filter === 'skipped') return photo.skipped;
  if (photo.skipped) return false;
  if (filter === 'unrated') return photo.rating === 0;
  const rating = Number(filter[0]);
  return filter.endsWith('+') ? photo.rating >= rating : photo.rating === rating;
}

export function comparePhotoNames(first, second) {
  return naturalOrder.compare(first, second) || (first === second ? 0 : first < second ? -1 : 1);
}

export function compareViewPhotos(first, second, view) {
  const value = view.sort === 'size' ? (photo) => photo.size ?? 0
    : (photo) => Date.parse(photo.capturedAt) || photo.mtimeMs || 0;
  const direction = view.direction === 'asc' ? 1 : -1;
  return direction * ((view.sort === 'name' ? 0 : value(first) - value(second)) ||
    comparePhotoNames(first.relativeName ?? first.name, second.relativeName ?? second.name));
}
