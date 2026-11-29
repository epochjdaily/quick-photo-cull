export const DEFAULT_VIEW = { sort: 'name', direction: 'asc', filter: 'all' }
export { DEFAULT_PREFERENCES } from '../shared/preferences.js'

export const EMPTY_STAGE = { items: [], recovered: false, canUndo: false }

function hasIntent(item) {
  return item.markedDelete || item.markedFavorite || item.groups.length > 0 || item.favorite === false
}

export function stageSummary(stage) {
  return stage.items.reduce((counts, item) => ({
    deletes: counts.deletes + Number(Boolean(item.markedDelete)),
    favorites: counts.favorites + Number(Boolean(item.markedFavorite || item.favorite === false)),
    copies: counts.copies + (item.groups?.length ?? 0),
  }), { deletes: 0, favorites: 0, copies: 0 })
}

export function predictStageChange(stage, request, photos) {
  const changed = new Map(stage.items.map((item) => [item.id, item]))
  const targets = request.action === 'batch'
    ? (request.batchAction === 'favorite' ? request.keepIds : request.ids)
    : [request.id]
  for (const id of targets) {
    const photo = photos.find((entry) => entry.id === id)
    if (!photo) continue
    const staged = changed.get(id)
    const item = { id, relativeName: photo.relativeName ?? photo.name, markedDelete: false, markedFavorite: false, groups: [], ...staged }
    if (request.action === 'group') {
      item.groups = item.groups.includes(request.shortcut)
        ? item.groups.filter((group) => group !== request.shortcut) : [...item.groups, request.shortcut]
    } else if (request.action === 'delete' || (request.action === 'batch' && request.batchAction === 'move')) {
      item.markedDelete = request.action === 'batch' ? !request.keepIds.includes(id) : !item.markedDelete
    } else {
      const desired = request.action === 'batch' || !(item.favorite ?? photo.favorite)
      item.favorite = Boolean(photo.favorite) === desired ? null : desired
      item.markedFavorite = item.favorite === true
    }
    if (hasIntent(item)) changed.set(id, item)
    else changed.delete(id)
  }
  return { ...stage, items: [...changed.values()], canUndo: true }
}

export function burstNeighbors(first, second, dates, hashes, gap, distance) {
  const leftTime = Date.parse(dates[first.id])
  const rightTime = Date.parse(dates[second.id])
  const known = Number.isFinite(leftTime) && Number.isFinite(rightTime)
  const delta = Math.abs(leftTime - rightTime)
  if (known && delta >= gap * 1000) return false
  if (known && delta > 0) return true
  const leftHash = hashes[first.id]
  const rightHash = hashes[second.id]
  if (leftHash && rightHash) return distance(leftHash, rightHash) <= 12
  return known
}

export function burstMembership(photos, index, related) {
  if (index < 0 || index >= photos.length) return []
  let start = index
  let end = index
  while (start > 0 && related(photos[start - 1], photos[start])) start--
  while (end + 1 < photos.length && related(photos[end], photos[end + 1])) end++
  return photos.slice(start, end + 1)
}
