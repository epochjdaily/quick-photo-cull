import { useRef, useState } from 'react'
import { compareViewPhotos, sameWorkspaceView } from '../shared/workspace-view.js'
import { EMPTY_STAR_COUNTS, reviewChange, roundRating, workspacePositionKey } from './workflow.js'
import {
  batchContext, cachePosition, EMPTY_BATCH, EMPTY_REFERENCE, findScopePage, getBatchPhotos, nextSortedPhoto, photoKey,
  positionBatch, reopenPosition, replacePhotos,
} from './workspace-position.js'

const EMPTY_FORMAT_COUNTS = { all: 0, raw: 0, jpg: 0 }

function fitStarBatch(photos, batch, focusAt = 0) {
  let fitted = batch
  if (batch.scopeKeys && !getBatchPhotos(photos, batch).length) {
    const page = findScopePage(photos, batch, 1) ?? findScopePage(photos, batch, -1)
    fitted = page ? { ...batch, number: page.number, start: photos.indexOf(page.photos[0]), focusKey: photoKey(page.photos[0]) }
      : { ...EMPTY_BATCH, size: batch.size, start: batch.start, drafts: batch.drafts }
  }
  const visible = getBatchPhotos(photos, fitted)
  if (visible.some((photo) => photoKey(photo) === fitted.focusKey)) return fitted
  return { ...fitted, focusKey: photoKey(visible[Math.min(Math.max(0, focusAt), visible.length - 1)]) }
}

export function projectWorkspaceView(state, photos, previousView, nextView, positions) {
  const previousKey = workspacePositionKey(state.path, previousView)
  const nextKey = workspacePositionKey(state.path, nextView)
  const isStars = nextView.workspace === 'stars'
  const formatChanged = previousKey === nextKey && isStars && previousView.format !== nextView.format
  const preferred = formatChanged ? nextSortedPhoto(photos, state.photos[state.index], nextView) : null
  const updated = replacePhotos(state, photos, preferred)
  if (previousKey === nextKey) {
    if (!isStars) return updated
    let batch = fitStarBatch(photos, updated.batch)
    if (formatChanged && state.mode === 'batch' && !batch.scopeKeys) {
      const group = getBatchPhotos(state.photos, state.batch)
      const anchor = group.find((photo) => photoKey(photo) === state.batch.focusKey) ?? group[0]
      const next = nextSortedPhoto(photos, anchor, nextView)
      if (next) {
        const visible = getBatchPhotos(photos, batch).includes(next)
        batch = { ...batch, focusKey: photoKey(next), start: visible ? batch.start : photos.indexOf(next) }
      }
    }
    return { ...updated, batch }
  }
  const saved = positions.get(nextKey)
  const matched = photos.findIndex((photo) => photo.id === state.photos[state.index]?.id)
  const start = isStars ? Math.max(0, matched) : updated.index
  const position = saved ? reopenPosition(photos, saved) : {
    index: start,
    mode: state.mode,
    batch: { ...EMPTY_BATCH, size: state.batch.size, start, focusKey: photoKey(photos[start]) },
  }
  if (isStars) position.batch = fitStarBatch(photos, position.batch)
  return { ...updated, ...position, ...EMPTY_REFERENCE, selection: state.selection + 1 }
}

export function applyRatingPatches(photos, patches, sortView) {
  if (!patches.length) return photos
  const changed = new Map(patches.map(({ id, photo }) => [id, photo]))
  const compare = (left, right) => compareViewPhotos(left, right, sortView)
  const upserts = [...changed.values()].filter(Boolean).sort(compare)
  const updated = []
  let next = 0
  for (const photo of photos) {
    if (changed.has(photo.id)) continue
    while (next < upserts.length && compare(upserts[next], photo) < 0) updated.push(upserts[next++])
    updated.push(photo)
  }
  while (next < upserts.length) updated.push(upserts[next++])
  return updated
}

function updateStarPosition(state, photos, { anchor, afterBatch, ratedBatch }) {
  if (state.photos === photos && !ratedBatch) return state
  const next = replacePhotos(state, photos)
  if (state.mode === 'pair') return next
  let batch = next.batch
  if (ratedBatch) {
    const drafts = { ...batch.drafts }
    for (const photo of ratedBatch) delete drafts[photoKey(photo)]
    batch = { ...batch, drafts, onlyKeys: null }
  }
  const nextIndex = afterBatch ? photos.findIndex((photo) => photo.id === afterBatch.photo.id) : -1
  if (nextIndex >= 0) batch = { ...batch, start: nextIndex, number: afterBatch.number, focusKey: photoKey(photos[nextIndex]) }
  const focusAt = ratedBatch ? 0 : getBatchPhotos(state.photos, state.batch).findIndex((photo) => photo.id === anchor.id)
  return { ...next, batch: fitStarBatch(photos, batch, focusAt) }
}

function projectedPhotos(state, projection) {
  return projection.photos ?? applyRatingPatches(state.photos, projection.patches, projection.view)
}

function anchorVisible(state, projection, anchor) {
  const patch = projection.patches?.find(({ id }) => id === anchor.id)
  if (patch) return Boolean(patch.photo)
  return (projection.photos ?? state.photos).some((photo) => photoKey(photo) === photoKey(anchor))
}

export function useStarCulling({
  api, view, setWorkspace, activePath, positions, viewOptions, viewOptionsCurrent, pendingView,
  target, batchPhotos, batchEnd, nextScope, busy, manager,
  changeView, showView, showCounts, runStarTask, notify,
}) {
  const [starCounts, setStarCounts] = useState(EMPTY_STAR_COUNTS)
  const [formatCounts, setFormatCounts] = useState(EMPTY_FORMAT_COUNTS)
  const [canUndoRating, setCanUndoRating] = useState(false)
  const historyByFolder = useRef(new Map())
  const undoAvailable = useRef(false)
  const starMode = viewOptions.workspace === 'stars'
  const starStage = viewOptions.stage
  const canRate = Boolean(starMode && target && !manager && !busy && api?.ratePhotos)

  function showRatingState(result, reset = false) {
    if (result?.starCounts || reset) setStarCounts({ ...EMPTY_STAR_COUNTS, ...result?.starCounts })
    if (result?.formatCounts || reset) setFormatCounts({ ...EMPTY_FORMAT_COUNTS, ...result?.formatCounts })
    if (typeof result?.canUndoRating === 'boolean' || reset) {
      const available = Boolean(result?.canUndoRating)
      undoAvailable.current = available
      setCanUndoRating(available)
    }
  }

  async function resolveProjection(source, result) {
    if (source !== activePath.current || result?.path !== source) return null
    const current = viewOptionsCurrent.current
    const compatible = sameWorkspaceView(result.view, current)
    if (compatible && (Array.isArray(result.patches) || Array.isArray(result.photos))) return result
    const snapshot = await api.setView(current)
    return source === activePath.current && snapshot?.path === source && sameWorkspaceView(snapshot.view, current) &&
      Array.isArray(snapshot.photos) ? snapshot : null
  }

  function applyRatings(changes, label, options) {
    if (!canRate || viewOptionsCurrent.current.workspace !== 'stars') return false
    return runStarTask(label, async (source) => {
      const initial = view.current
      const context = {
        view: viewOptionsCurrent.current, mode: initial.mode, anchor: options.anchor,
        batch: initial.mode === 'batch' ? batchContext(initial) : null,
      }
      const result = await api.ratePhotos({ path: source, changes })
      if (result?.folderBusy) {
        notify(result.folderBusy)
        return false
      }
      if (result.changedRatingIds?.length) {
        const history = historyByFolder.current.get(source) ?? []
        history.push(context)
        historyByFolder.current.set(source, history)
      }
      const projection = await resolveProjection(source, result)
      if (!projection) return false
      showCounts(projection)
      showRatingState(projection)
      showView(projection.view)
      setWorkspace((state) => state.path === source ? updateStarPosition(state, projectedPhotos(state, projection), options) : state)
    })
  }

  function rateCurrent(rating, id) {
    if (![0, 1, 2, 3].includes(rating)) return false
    const photo = id ? view.current.photos.find((item) => item.id === id) : target
    if (!photo) return false
    return applyRatings([{ id: photo.id, rating }], rating ? `标记 ${rating} 星` : '清除评级', { anchor: photo })
  }

  function reviewCurrent(id) {
    if (!roundRating(starStage)) return false
    const photo = id ? view.current.photos.find((item) => item.id === id) : target
    if (!photo) return false
    return applyRatings([reviewChange(photo.id, starStage)], starStage === 'first' ? '跳过照片' : '保留原评级', { anchor: photo })
  }

  function confirmStarBatch(onlyId) {
    const rating = roundRating(starStage)
    const { batch, mode, photos } = view.current
    if (!canRate || mode !== 'batch' || !rating) return false
    const selected = batchPhotos.filter((photo) => onlyId ? photo.id === onlyId : batch.drafts[photoKey(photo)] === 'keep')
    if (onlyId && !selected.length) return false
    const keep = new Set(selected.map((photo) => photo.id))
    const changes = batchPhotos.map((photo) => keep.has(photo.id) ? { id: photo.id, rating } : reviewChange(photo.id, starStage))
    const after = batch.scopeKeys ? nextScope?.photos[0] : photos[batchEnd + 1]
    return applyRatings(changes, '确认本组评级', {
      anchor: target, ratedBatch: batchPhotos, afterBatch: after ? { photo: after, number: nextScope?.number ?? batch.number + 1 } : null,
    })
  }

  function toggleDraft(photo, value) {
    if (value !== 'keep' || !roundRating(viewOptionsCurrent.current.stage)) return
    const key = photoKey(photo)
    setWorkspace((state) => ({
      ...state, batch: { ...state.batch, focusKey: key, drafts: {
        ...state.batch.drafts, [key]: state.batch.drafts[key] === 'keep' ? null : 'keep',
      } },
    }))
  }

  function undoRating() {
    if (!api?.undoRating || !undoAvailable.current) return false
    return runStarTask('撤销星级操作', async (source) => {
      const result = await api.undoRating({ path: source })
      if (result?.folderBusy) {
        notify(result.folderBusy)
        return false
      }
      const previous = historyByFolder.current.get(source)?.pop()
      const context = result.ratingUndoIds?.length ? previous : null
      const currentView = viewOptionsCurrent.current
      let projection = await resolveProjection(source, result)
      if (!projection) return false
      if (context && !anchorVisible(view.current, projection, context.anchor)) {
        const { stage, format, ratingFilter } = context.view
        if (stage !== currentView.stage || format !== currentView.format || ratingFilter !== currentView.ratingFilter) {
          try {
            const snapshot = await api.setView({ ...currentView, stage, format, ratingFilter })
            if (snapshot?.path === source && Array.isArray(snapshot.photos)) projection = snapshot
          } catch {
            notify('评级已撤销。切回原筛选条件可找到该照片。')
          }
        }
      }
      const nextView = { ...currentView, ...projection.view }
      const currentKey = workspacePositionKey(source, currentView)
      if (currentKey !== workspacePositionKey(source, nextView)) cachePosition(positions.current, currentKey, view.current)
      showCounts(projection)
      showRatingState(projection)
      showView(nextView)
      setWorkspace((state) => {
        if (state.path !== source) return state
        const photos = projectedPhotos(state, projection)
        const anchor = photos.find((photo) => photoKey(photo) === photoKey(context?.anchor)) ??
          photos.find((photo) => result.ratingUndoIds?.includes(photo.id))
        const updated = context && anchor ? replacePhotos({ ...state, ...EMPTY_REFERENCE }, photos, anchor) :
          projectWorkspaceView(state, photos, currentView, nextView, positions.current)
        if (context?.mode === 'batch' && anchor) return { ...updated, mode: 'batch', batch: positionBatch(updated, context.batch) }
        return context && anchor ? { ...updated, mode: context.mode } : updated
      })
      if (result.ratingUndoIds?.length) notify('已撤销星级操作。', 'success')
    }, true)
  }

  return {
    controls: {
      starMode, starStage, starCounts, formatCounts, starBusy: busy, canRate, canUndoRating,
      starFilter: viewOptions.ratingFilter, rateCurrent, reviewCurrent, confirmStarBatch,
      setStarMode: (enabled) => changeView({ workspace: enabled ? 'stars' : 'files' }),
      setStarStage: (stage) => changeView({ stage, workspace: 'stars' }),
      setStarFilter: (ratingFilter) => changeView({ stage: 'all', ratingFilter, workspace: 'stars' }),
    },
    showRatingState, toggleDraft, undoRating,
    fileOperationsBlocked: () => viewOptionsCurrent.current.workspace === 'stars' || pendingView.current?.workspace === 'stars',
  }
}
