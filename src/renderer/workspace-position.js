const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export const EMPTY_BATCH = { start: 0, size: 4, number: 1, focusKey: '', drafts: {}, onlyKeys: null, visited: {} }

export function photoKey(photo) {
  return photo?.path || photo?.name || ''
}

export function getBatchPhotos(photos, batch) {
  if (!batch.onlyKeys) return photos.slice(batch.start, batch.start + batch.size)
  const keys = new Set(batch.onlyKeys)
  return photos.filter((photo) => keys.has(photoKey(photo)))
}

function indexOfKey(photos, key) {
  return photos.findIndex((photo) => photoKey(photo) === key)
}

function adjacentIndex(before, index, photos, preferred) {
  if (!photos.length) return 0
  const next = indexOfKey(photos, preferred)
  if (next >= 0) return next
  const indexes = new Map(photos.map((item, position) => [photoKey(item), position]))
  for (let cursor = index + 1; cursor < before.length; cursor++) {
    const match = indexes.get(photoKey(before[cursor]))
    if (match !== undefined) return match
  }
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const match = indexes.get(photoKey(before[cursor]))
    if (match !== undefined) return match
  }
  return Math.max(0, Math.min(index, photos.length - 1))
}

export function rememberPosition(state) {
  const { batch, photos, index, mode } = state
  return { mode, photos, index, batch: { ...batch, startKey: photoKey(photos[batch.start]) } }
}

export function reopenPosition(photos, position, forceMode) {
  if (!position) return { index: 0, batch: EMPTY_BATCH, mode: forceMode || 'pair' }
  const { batch, photos: oldPhotos, index, mode } = position
  return {
    mode: forceMode || mode,
    index: adjacentIndex(oldPhotos, index, photos, photoKey(oldPhotos[index])),
    batch: { ...batch, start: adjacentIndex(oldPhotos, batch.start, photos, batch.startKey) },
  }
}

export function mergePhotos(state, { restored = [], removed = [], favorites = [] }, preferredPair) {
  const removedIds = new Set(removed)
  const favoriteUpdates = new Map(favorites.map(({ id, favorite }) => [id, favorite]))
  const photos = state.photos.filter((photo) => !removedIds.has(photo.id)).map((photo) => favoriteUpdates.has(photo.id)
    ? { ...photo, favorite: favoriteUpdates.get(photo.id), favoritePending: false } : photo)
  if (restored.length) {
    const existing = new Set(photos.map(photoKey))
    photos.push(...restored.filter((photo) => !existing.has(photoKey(photo))))
    photos.sort((a, b) => nameOrder.compare(a.name, b.name) || a.name.localeCompare(b.name))
  }

  const next = reopenPosition(photos, rememberPosition(state))
  const index = preferredPair ? adjacentIndex(state.photos, state.index, photos, photoKey(preferredPair)) : next.index
  return {
    ...state,
    ...next,
    photos,
    index,
    selection: state.selection + Number(state.photos[state.index]?.id !== photos[index]?.id),
  }
}
