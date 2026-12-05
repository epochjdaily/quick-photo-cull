import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { formatShortcut } from '../shared/shortcuts.js'
import { Icon } from './icons.jsx'
import { PreviewImage } from './preview.jsx'
import { FIT_ZOOM, PIXEL_ZOOM } from './preview-geometry.js'
import { acquirePreview, screenPreviewUrl } from './preview-media.js'
import { useSharpnessRanks } from './photo-analysis.js'
import './batch.css'

export { batchColumnCount, moveBatchFocus } from './batch-navigation.js'

// A first click stays tentative while the desktop double-click can still choose just this photo.
const DOUBLE_CLICK_MS = 500

function useNextBatchPreviews(photos, busy) {
  const first = screenPreviewUrl(photos?.[0])
  const second = screenPreviewUrl(photos?.[1])
  useEffect(() => {
    if (!first || busy) return undefined

    const controller = new AbortController()
    async function preload() {
      for (const url of [first, second]) {
        if (controller.signal.aborted || !url) break
        try {
          const resource = await acquirePreview(url, { signal: controller.signal, priority: 'low' })
          resource.release()
        } catch { /* Unsupported media is handled when it becomes active. */ }
      }
    }

    const idle = typeof window.requestIdleCallback === 'function'
    const ticket = idle ? window.requestIdleCallback(preload) : window.setTimeout(preload, 500)
    return () => {
      controller.abort()
      if (idle) window.cancelIdleCallback(ticket)
      else window.clearTimeout(ticket)
    }
  }, [first, second, busy])
}

function useBatchPick(groupKey, busy, onToggle, onKeepOnly) {
  const [pendingId, setPendingId] = useState(null)
  const pending = useRef(null)
  const actions = useRef({ onToggle, onKeepOnly })

  function finishPending({ discard = false, beforeOtherAction = false } = {}) {
    const pick = pending.current
    if (!pick) return
    pending.current = null
    window.clearTimeout(pick.timer)
    function apply() {
      setPendingId(null)
      if (!discard) actions.current.onToggle(pick.id)
    }
    if (beforeOtherAction) flushSync(apply)
    else apply()
  }

  useLayoutEffect(() => {
    actions.current = { onToggle, onKeepOnly }
    if (pending.current && (busy || pending.current.groupKey !== groupKey)) finishPending({ discard: true })
  })

  useEffect(() => {
    // A different gesture confirms the tentative click before it acts on the drafts.
    function handlePointerDown(event) {
      const sameCard = event.target instanceof Element && event.target.closest('[data-batch-id]')?.dataset.batchId === pending.current?.id
      if (pending.current && (!sameCard || event.button !== 0)) finishPending({ beforeOtherAction: true })
    }
    function handleKeyDown() {
      finishPending({ beforeOtherAction: true })
    }
    window.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      if (pending.current) window.clearTimeout(pending.current.timer)
      pending.current = null
      window.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [])

  function pickCard(id, clickCount) {
    if (clickCount === 2 && pending.current?.id === id && actions.current.onKeepOnly) {
      finishPending({ discard: true })
      actions.current.onKeepOnly(id)
      return
    }
    if (clickCount > 2) return
    finishPending()
    if (clickCount !== 1 || !actions.current.onKeepOnly) {
      actions.current.onToggle(id)
      return
    }
    setPendingId(id)
    pending.current = { id, groupKey, timer: window.setTimeout(finishPending, DOUBLE_CLICK_MS) }
  }

  return { pendingId, pickCard }
}

function BatchCard({
  photo, draft, active, first, busy, onFocus, onPick, onMarkRemove, onFavorite, onExpand, onReady,
  showInfo, showClipping, sharpnessRank, zoom, setZoom, rotation, onPhotoContextMenu,
  selectKey, keepOnlyKey, favoriteKey, removeKey, starBatch,
}) {
  const name = photo.previewName ?? photo.name
  const selected = draft === 'keep'
  const marked = draft === 'remove'
  const stateLabel = selected ? '已勾选' : marked ? '待移走' : ''
  return (
    <article className="batch-card" data-active={active} data-kept={selected} data-removed={marked}
      onContextMenu={onPhotoContextMenu ? (event) => {
        event.preventDefault()
        onPhotoContextMenu(photo)
      } : undefined}>
      <button type="button" className="batch-card__pick" data-batch-id={photo.id} tabIndex={active ? 0 : -1}
        aria-label={`${name}${stateLabel ? `，${stateLabel}` : ''}`} aria-pressed={selected}
        title={starBatch == null ? `勾选（${selectKey}） · 双击仅保留这张（${keepOnlyKey}）`
          : starBatch ? `勾选升为 ${starBatch} 星（${selectKey}） · 双击仅晋级此张` : name}
        disabled={busy} onFocus={() => onFocus(photo.id)} onClick={(event) => onPick(photo.id, event.detail)}
        onKeyDown={(event) => { if (event.repeat && event.key === ' ') event.preventDefault() }}>
        <PreviewImage photo={photo} zoom={zoom} setZoom={setZoom} rotation={rotation} compact
          priority={first ? 'high' : 'auto'} onReady={onReady} showInfo={showInfo} showClipping={showClipping}
          sharpnessRank={sharpnessRank} />
        <span className="batch-card__label">
          <span className="batch-card__check" aria-hidden="true">{selected && <Icon name="check" size={13} />}</span>
          <span className="batch-card__filename" title={name}>{name}</span>
          {stateLabel && <span className="batch-card__draft">{stateLabel}</span>}
        </span>
      </button>
      <div className="batch-card__actions">
        {starBatch == null && <>
        <button type="button" className="icon-button" aria-label={`${photo.favorite ? '取消收藏' : '收藏'} ${photo.name}`}
          title={`${photo.favorite ? '取消收藏' : '收藏'}（${favoriteKey}）`} aria-pressed={Boolean(photo.favorite)} disabled={busy}
          onFocus={() => onFocus(photo.id)} onClick={() => onFavorite(photo.id)}>
          <Icon name="star" size={16} filled={photo.favorite} />
        </button>
        <button type="button" className="icon-button" aria-label={`标记 ${photo.name} 待移走`} title={`标记待移走（${removeKey}）`}
          aria-pressed={marked} disabled={busy} onFocus={() => onFocus(photo.id)} onClick={() => onMarkRemove(photo.id)}>
          <Icon name="trash" size={16} />
        </button>
        </>}
        <button type="button" className="icon-button" aria-label={`放大 ${name}`} title="查看原尺寸"
          disabled={busy} onFocus={() => onFocus(photo.id)} onClick={() => onExpand(photo.id)}>
          <Icon name="fit" size={16} />
        </button>
      </div>
    </article>
  )
}

function BatchDetail({ photo, onClose, showInfo, showClipping, sharpnessRank, rotation, onPhotoContextMenu }) {
  const [zoom, setZoom] = useState(PIXEL_ZOOM)
  const dialogRef = useRef(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    dialog.showModal()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  return (
    <dialog ref={dialogRef} className="dialog batch-detail" aria-labelledby="batch-detail-name" onClose={onClose}>
      <div className="batch-detail__layout" onContextMenu={onPhotoContextMenu ? (event) => {
        event.preventDefault()
        onPhotoContextMenu(photo)
      } : undefined}>
        <div className="batch-detail__header">
          <h2 id="batch-detail-name" title={photo.previewName ?? photo.name}>{photo.previewName ?? photo.name}</h2>
          <div className="batch-detail__actions">
            <button type="button" className="button" onClick={() => setZoom(FIT_ZOOM)} aria-pressed={zoom === FIT_ZOOM}>适应窗格</button>
            <button type="button" className="button" onClick={() => setZoom(PIXEL_ZOOM)} aria-pressed={zoom === PIXEL_ZOOM}>100%</button>
            <button type="button" className="icon-button" aria-label="关闭大图" title="关闭大图" autoFocus
              onClick={() => dialogRef.current.close()}><Icon name="close" /></button>
          </div>
        </div>
        <PreviewImage photo={photo} zoom={zoom} setZoom={setZoom} rotation={rotation}
          showInfo={showInfo} showClipping={showClipping} sharpnessRank={sharpnessRank} />
      </div>
    </dialog>
  )
}

export function BatchView({
  photos, nextPhotos, groupNumber, groupSize, focusId, drafts, busy, progress, canPrevious, canNext, shortcuts,
  onSetSize, onPreviousGroup, onNextGroup, onFocus, onToggle, onMarkRemove, onFavorite, onFavoriteSelected, onConfirm, onReady,
  showInfo, showClipping, showSharpness, groupPages, rotations, onKeepOnly, onPhotoContextMenu, starBatch = null, empty,
}) {
  const [detailId, setDetailId] = useState(null)
  const [zoom, setZoom] = useState(FIT_ZOOM)
  const gridRef = useRef(null)
  const keepGridFocus = useRef(true)
  const activeId = photos.some((photo) => photo.id === focusId) ? focusId : photos[0]?.id
  const detail = photos.find((photo) => photo.id === detailId)
  const [readyIds, setReadyIds] = useState(() => new Set())
  const sharpnessRanks = useSharpnessRanks(photos, showSharpness)
  const groupKey = photos.map((photo) => photo.id).join('|')
  const groupKeyRef = useRef(null)
  const { pendingId, pickCard } = useBatchPick(groupKey, busy || starBatch === 0, onToggle, onKeepOnly)
  function displayDraft(id) {
    const draft = drafts[id]
    if (id !== pendingId) return draft
    return draft === 'keep' ? null : 'keep'
  }
  const kept = photos.filter((photo) => displayDraft(photo.id) === 'keep').length
  const pendingRemoval = photos.length - kept
  const confirmKey = formatShortcut(shortcuts?.batchConfirm ?? 'Enter', navigator.platform)
  const selectKey = formatShortcut(shortcuts?.batchSelect ?? 'Space', navigator.platform)
  const keepOnlyKey = formatShortcut(shortcuts?.batchKeepOnly ?? 'Shift+Enter', navigator.platform)
  const favoriteKey = formatShortcut(shortcuts?.favorite ?? 'X', navigator.platform)
  const removeKey = formatShortcut(shortcuts?.delete ?? 'Z', navigator.platform)

  useLayoutEffect(() => {
    if (groupKeyRef.current !== groupKey) {
      groupKeyRef.current = groupKey
      setReadyIds((ids) => new Set(photos.map((photo) => photo.id).filter((id) => ids.has(id))))
    }
  }, [groupKey])

  useNextBatchPreviews(nextPhotos, busy || !photos.every((photo) => readyIds.has(photo.id)))

  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid || !activeId || busy || detailId || !keepGridFocus.current) return
    const current = document.activeElement
    const selection = grid.querySelector(`[data-batch-id="${CSS.escape(String(activeId))}"]`)
    if (!selection || selection === current) return
    selection.focus()
  }, [activeId, busy, detailId])

  const photoReady = useCallback((id) => {
    setReadyIds((ids) => ids.has(id) ? ids : new Set(ids).add(id))
    onReady?.(id)
  }, [onReady])

  function selectZoom(event, next) {
    setZoom(next)
    if (event.detail) gridRef.current?.querySelector('[data-batch-id][tabindex="0"]')?.focus()
  }

  return (
    <section className="batch-view" aria-label="多图精选工作区" onFocusCapture={(event) => {
      if (!event.target.closest('dialog')) keepGridFocus.current = event.target.matches('[data-batch-id]')
    }}>
      <header className="batch-view__header">
        <div className="batch-view__pager" aria-label="更换照片组">
          <button type="button" className="button" onClick={onPreviousGroup} disabled={busy || !canPrevious}>
            <Icon name="left" size={16} />上一组
          </button>
          <span className="batch-view__position" aria-live="polite">{groupPages || '第 ' + groupNumber + ' 组'}</span>
          <button type="button" className="button" onClick={onNextGroup} disabled={busy || !canNext}>
            下一组<Icon name="right" size={16} />
          </button>
        </div>
        <div className="batch-view__zoom" role="group" aria-label="整组缩放">
          <button type="button" className="button" aria-pressed={zoom.base === 'fit'}
            disabled={!photos.length} onClick={(event) => selectZoom(event, FIT_ZOOM)}>适应窗格</button>
          <button type="button" className="button" aria-pressed={zoom.base === 'pixels'}
            disabled={!photos.length} onClick={(event) => selectZoom(event, PIXEL_ZOOM)}>100%</button>
        </div>
        <div className="batch-view__size" role="group" aria-label="每组张数">
          <span>每组张数</span>
          <div className="batch-view__size-buttons">
            {[4, 6].map((size) => (
              <button type="button" className="button" key={size} aria-pressed={groupSize === size}
                disabled={busy} onClick={() => onSetSize(size)}>{size} 张</button>
            ))}
          </div>
        </div>
      </header>

      {photos.length ? (
        <div ref={gridRef} className="batch-grid" data-group-size={groupSize} role="group" aria-label="当前组照片" aria-busy={busy}>
          {photos.map((photo, index) => (
            <BatchCard key={photo.id} photo={photo} draft={displayDraft(photo.id)} active={photo.id === activeId} first={index === 0}
              busy={busy} onFocus={onFocus} onPick={pickCard} onMarkRemove={onMarkRemove} onFavorite={onFavorite}
              onExpand={setDetailId} onReady={photoReady} zoom={zoom} setZoom={setZoom} rotation={rotations?.[photo.id]}
              onPhotoContextMenu={onPhotoContextMenu} selectKey={selectKey} keepOnlyKey={keepOnlyKey} favoriteKey={favoriteKey} removeKey={removeKey} starBatch={starBatch}
              showInfo={showInfo} showClipping={showClipping} sharpnessRank={sharpnessRanks[photo.id]} />
          ))}
        </div>
      ) : empty ?? (
        <div className="batch-view__empty">
          <Icon name="image" size={34} />
          <p>此组没有可预览的照片。</p>
        </div>
      )}

      {starBatch !== 0 && <footer className="batch-view__footer">
        <div className="batch-view__summary" aria-live="polite">
          {busy ? (
            <span className="batch-view__progress"><span className="busy-spinner" aria-hidden="true" />
              {progress?.total ? `正在处理 ${progress.done ?? 0} / ${progress.total} 张` : '正在处理本组照片…'}</span>
          ) : starBatch ? (
            <><strong>升为 {starBatch} 星 {kept} 张 · {starBatch === 1 ? '跳过' : `保留 ${starBatch - 1} 星`} {pendingRemoval} 张</strong>
              <span className="batch-view__hint">{selectKey} 勾选</span></>
          ) : kept ? (
            <><strong>保留 {kept} 张，移入最近删除 {pendingRemoval} 张</strong>
              <span className="batch-view__hint">{selectKey} 勾选</span></>
          ) : <strong>勾选至少一张要保留的照片</strong>}
        </div>
        <div className="batch-view__submit">
          {starBatch == null && <button type="button" className="button" disabled={busy || !kept} onClick={onFavoriteSelected}>
            <Icon name="star" size={16} />仅收藏所选
          </button>}
          <button type="button" className="button button--primary" disabled={busy || (starBatch ? !photos.length : !kept)} onClick={onConfirm}
            aria-label="确认本组" title={`确认本组（${confirmKey}）`}>
            确认本组<span className="batch-view__submit-key" aria-hidden="true">{confirmKey}</span>
          </button>
        </div>
      </footer>}
      {detail && <BatchDetail key={detail.id} photo={detail} onClose={() => setDetailId(null)}
        showInfo={showInfo} showClipping={showClipping} sharpnessRank={sharpnessRanks[detail.id]}
        rotation={rotations?.[detail.id]} onPhotoContextMenu={onPhotoContextMenu} />}
    </section>
  )
}
