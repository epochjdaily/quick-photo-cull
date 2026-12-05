import { compareViewPhotos } from '../shared/workspace-view.js'

const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export const EMPTY_BATCH = { start: 0, size: 4, number: 1, focusKey: '', drafts: {}, onlyKeys: null, visited: {}, scopeKeys: null }
export const EMPTY_REFERENCE = { pinnedPhotoId: null, activePane: 'right', leftFallbackId: null }

export function photoKey(photo) {
  return photo?.path || photo?.name || ''
}

export function batchContext({ batch, photos }) {
  return { ...batch, startKey: photoKey(photos[batch.start]) }
}

export function positionBatch(state, context) {
  const { startKey, start, ...values } = context
  const exact = state.photos.findIndex((photo) => photoKey(photo) === startKey)
  return { ...state.batch, ...values, start: exact < 0 ? Math.min(start, Math.max(0, state.photos.length - 1)) : exact }
}

function relativeName(photo) {
  return photo?.relativeName || photo?.name || ''
}

export function nextSortedPhoto(photos, anchor, view) {
  if (!anchor || !photos.length) return null
  const current = photos.find((photo) => photo.id === anchor.id)
  if (current) return current
  return photos.find((photo) => compareViewPhotos(photo, anchor, view) > 0) ?? photos.at(-1)
}

export function getBatchPhotos(photos, batch) {
  if (batch.onlyKeys) {
    const keys = new Set(batch.onlyKeys)
    return photos.filter((photo) => keys.has(photoKey(photo)))
  }
  if (batch.scopeKeys) {
    const start = (batch.number - 1) * batch.size
    const byKey = new Map(photos.map((photo) => [photoKey(photo), photo]))
    return batch.scopeKeys.slice(start, start + batch.size).map((key) => byKey.get(key)).filter(Boolean)
  }
  return photos.slice(batch.start, batch.start + batch.size)
}

export function findScopePage(photos, batch, direction) {
  if (!batch.scopeKeys) return null
  const pages = Math.ceil(batch.scopeKeys.length / batch.size)
  for (let number = batch.number + direction; number > 0 && number <= pages; number += direction) {
    const page = getBatchPhotos(photos, { ...batch, number, onlyKeys: null })
    if (page.length) return { number, photos: page }
  }
  return null
}

export function stepBatchGroup(state, direction) {
  const { photos, batch } = state
  if (batch.scopeKeys) {
    const page = findScopePage(photos, batch, direction)
    if (!page) return state
    const first = page.photos[0]
    return { ...state, batch: { ...batch, number: page.number, start: photos.indexOf(first), focusKey: photoKey(first), onlyKeys: null } }
  }
  const number = Math.max(1, batch.number + direction)
  const saved = batch.visited[number]
  const group = getBatchPhotos(photos, batch)
  const end = photos.indexOf(group.at(-1))
  const firstSaved = saved ? photos.findIndex((photo) => saved.includes(photoKey(photo))) : -1
  const next = firstSaved >= 0 ? firstSaved : direction > 0 ? end + 1 : Math.max(0, batch.start - batch.size)
  if (!photos[next] || next === batch.start) return state
  return {
    ...state, batch: { ...batch, start: next, number, focusKey: photoKey(photos[next]), onlyKeys: firstSaved >= 0 ? saved : null,
      visited: { ...batch.visited, [batch.number]: group.map(photoKey) } },
  }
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

function positionAnchor(photos, index) {
  return {
    relativeName: relativeName(photos[index]), index,
    next: photos.slice(index + 1, index + 17).map(relativeName),
    previous: photos.slice(Math.max(0, index - 16), index).reverse().map(relativeName),
  }
}

export function persistentPosition(state, batchFocus) {
  const { path, mode, photos, index, batch } = state
  return { path, mode, pair: positionAnchor(photos, index), batch: {
    ...positionAnchor(photos, batch.start), size: batch.size, number: batch.number,
    focusRelativeName: relativeName(batchFocus),
  } }
}

function resumeIndex(photos, anchor) {
  if (!anchor) return 0
  const indexes = new Map(photos.map((photo, index) => [relativeName(photo), index]))
  for (const name of [anchor.relativeName, ...(anchor.next ?? []), ...(anchor.previous ?? [])]) {
    if (indexes.has(name)) return indexes.get(name)
  }
  return Math.min(Math.max(0, anchor.index ?? 0), Math.max(0, photos.length - 1))
}

export function resumePosition(photos, resume, forceMode) {
  const start = resumeIndex(photos, resume?.batch)
  const size = resume?.batch?.size === 6 ? 6 : 4
  const focus = photos.slice(start, start + size).find((photo) => relativeName(photo) === resume?.batch?.focusRelativeName)
  return {
    mode: forceMode ?? resume?.mode ?? 'pair', index: resumeIndex(photos, resume?.pair),
    batch: { ...EMPTY_BATCH, start, size, number: resume?.batch?.number ?? 1, focusKey: photoKey(focus) },
  }
}

export function candidateIndex(photos, index, direction, referenceId) {
  for (let cursor = index + direction; direction && cursor >= 0 && cursor < photos.length; cursor += direction) {
    if (photos[cursor].id !== referenceId) return cursor
  }
  return index
}

function updateReference(state, photos, index) {
  const { pinnedPhotoId, activePane, leftFallbackId } = state
  if (photos.length < 2 || !pinnedPhotoId || !photos.some((photo) => photo.id === pinnedPhotoId)) {
    const fallback = index === 0 && leftFallbackId && photos[0]?.id !== leftFallbackId && photos.some((photo) => photo.id === leftFallbackId)
    return { ...EMPTY_REFERENCE, index, leftFallbackId: fallback ? leftFallbackId : null }
  }
  const next = photos[index]?.id === pinnedPhotoId
    ? (index + 1 < photos.length ? index + 1 : index - 1)
    : index
  return { pinnedPhotoId, activePane, index: next, leftFallbackId: null }
}

export function pinCurrentReference(state) {
  if (state.pinnedPhotoId) return { ...state, ...EMPTY_REFERENCE }
  const reference = state.photos[state.index - 1] || state.photos.find((photo) => photo.id === state.leftFallbackId)
  if (!reference) return state
  return { ...state, pinnedPhotoId: reference.id, activePane: 'right' }
}

export function promoteReference(state) {
  const reference = state.photos[state.index]
  if (!state.pinnedPhotoId || state.photos.length < 2 || !reference) return state
  const next = candidateIndex(state.photos, state.index, 1, reference.id)
  const index = next === state.index ? candidateIndex(state.photos, state.index, -1, reference.id) : next
  return { ...state, pinnedPhotoId: reference.id, activePane: 'right', index, selection: state.selection + 1 }
}

export function replacePhotos(state, photos, preferredPair) {
  const next = reopenPosition(photos, rememberPosition(state))
  const index = preferredPair ? adjacentIndex(state.photos, state.index, photos, photoKey(preferredPair)) : next.index
  const reference = updateReference(state, photos, index)
  const previousPhoto = state.photos[state.index]
  const currentPhoto = photos[reference.index]
  return {
    ...state,
    ...next,
    ...reference,
    photos,
    selection: state.selection + Number(previousPhoto?.id !== currentPhoto?.id || previousPhoto?.url !== currentPhoto?.url),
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
    photos.sort((a, b) => nameOrder.compare(relativeName(a), relativeName(b)) || relativeName(a).localeCompare(relativeName(b)))
  }

  return replacePhotos(state, photos, preferredPair)
}
