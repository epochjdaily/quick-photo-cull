export { DEFAULT_PREFERENCES } from '../shared/preferences.js'
export { DEFAULT_VIEW, EMPTY_STAR_COUNTS, roundRating } from '../shared/workspace-view.js'
import { applyStageIntent, hasStageIntents, stageActions } from '../shared/stage-intent.js'

export const EMPTY_STAGE = { items: [], recovered: false, canUndo: false }

export function reviewChange(id, stage) {
  return stage === 'first' ? { id, skip: true } : { id, reviewed: stage }
}

export function workspacePositionKey(path, { workspace, stage }) {
  return JSON.stringify([path, workspace, workspace === 'stars' ? stage : null])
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
  for (const { action, id, shortcut, force } of stageActions(request)) {
    const photo = photos.find((entry) => entry.id === id)
    if (!photo) continue
    const staged = changed.get(id)
    const current = { markedDelete: Boolean(staged?.markedDelete), favorite: staged?.favorite ?? null,
      targets: (staged?.groups ?? []).map((key) => ({ shortcut: key })) }
    const next = applyStageIntent(current, { action, force, target: { shortcut } }, photo.favorite)
    if (hasStageIntents(next)) {
      changed.set(id, { ...staged, id, relativeName: photo.relativeName ?? photo.name,
        markedDelete: next.markedDelete, markedFavorite: next.favorite === true, favorite: next.favorite,
        groups: next.targets.map((target) => target.shortcut) })
    } else {
      changed.delete(id)
    }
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
