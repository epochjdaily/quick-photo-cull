import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { formatShortcut } from '../shared/shortcuts.js'
import { Icon } from './icons.jsx'
import { PreviewImage } from './preview.jsx'
import { FIT_ZOOM, PIXEL_ZOOM } from './preview-geometry.js'
import './batch.css'

export { batchColumnCount, moveBatchFocus } from './batch-navigation.js'

function useNextBatchPreviews(photos, busy) {
  const first = photos?.[0]?.url
  const second = photos?.[1]?.url
  useEffect(() => {
    if (!first || busy) return undefined

    let stopped = false
    async function preload() {
      for (const url of [first, second]) {
        if (stopped || !url) break
        const preview = new Image()
        preview.fetchPriority = 'low'
        preview.src = url
        await preview.decode().catch(() => {})
      }
    }

    const idle = typeof window.requestIdleCallback === 'function'
    const ticket = idle ? window.requestIdleCallback(preload) : window.setTimeout(preload, 500)
    return () => {
      stopped = true
      if (idle) window.cancelIdleCallback(ticket)
      else window.clearTimeout(ticket)
    }
  }, [first, second, busy])
}

function BatchCard({ photo, draft, active, first, busy, onFocus, onToggle, onMarkRemove, onFavorite, onExpand, onReady }) {
  const [imageState, setImageState] = useState('loading')
  const selected = draft === 'keep'
  const marked = draft === 'remove'

  function finishImage(state) {
    setImageState(state)
    onReady?.(photo.id)
  }

  const stateLabel = selected ? '已勾选' : marked ? '待移走' : ''
  return (
    <article className="batch-card" data-active={active} data-kept={selected} data-removed={marked}>
      <button type="button" className="batch-card__pick" data-batch-id={photo.id} tabIndex={active ? 0 : -1}
        aria-label={`${photo.name}${stateLabel ? `，${stateLabel}` : ''}`} aria-pressed={selected}
        disabled={busy} onFocus={() => onFocus(photo.id)} onClick={() => onToggle(photo.id)}
        onKeyDown={(event) => { if (event.repeat && event.key === ' ') event.preventDefault() }}>
        <span className="batch-card__image">
          {imageState !== 'error' && <img src={photo.url} alt="" draggable={false} decoding="async"
            fetchPriority={first ? 'high' : 'auto'} onLoad={() => finishImage('ready')} onError={() => finishImage('error')} />}
          {imageState === 'loading' && (
            <span className="batch-card__image-message"><span className="busy-spinner" aria-hidden="true" />正在加载照片…</span>
          )}
          {imageState === 'error' && (
            <span className="batch-card__image-message"><Icon name="warning" size={25} />无法预览此照片</span>
          )}
        </span>
        <span className="batch-card__label">
          <span className="batch-card__check" aria-hidden="true">{selected && <Icon name="check" size={13} />}</span>
          <span className="batch-card__filename" title={photo.name}>{photo.name}</span>
          {stateLabel && <span className="batch-card__draft">{stateLabel}</span>}
        </span>
      </button>
      <div className="batch-card__actions">
        <button type="button" className="icon-button" aria-label={`${photo.favorite ? '取消收藏' : '收藏'} ${photo.name}`}
          title={photo.favorite ? '取消收藏' : '收藏'} aria-pressed={Boolean(photo.favorite)} disabled={busy}
          onFocus={() => onFocus(photo.id)} onClick={() => onFavorite(photo.id)}>
          <Icon name="star" size={16} filled={photo.favorite} />
        </button>
        <button type="button" className="icon-button" aria-label={`标记 ${photo.name} 待移走`} title="标记待移走"
          aria-pressed={marked} disabled={busy} onFocus={() => onFocus(photo.id)} onClick={() => onMarkRemove(photo.id)}>
          <Icon name="trash" size={16} />
        </button>
        <button type="button" className="icon-button" aria-label={`放大 ${photo.name}`} title="查看原尺寸"
          disabled={busy} onFocus={() => onFocus(photo.id)} onClick={() => onExpand(photo.id)}>
          <Icon name="fit" size={16} />
        </button>
      </div>
    </article>
  )
}

function BatchDetail({ photo, onClose }) {
  const [zoom, setZoom] = useState(PIXEL_ZOOM)
  const dialogRef = useRef(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    dialog.showModal()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  return (
    <dialog ref={dialogRef} className="dialog batch-detail" aria-labelledby="batch-detail-name" onClose={onClose}>
      <div className="batch-detail__layout">
        <div className="batch-detail__header">
          <h2 id="batch-detail-name" title={photo.name}>{photo.name}</h2>
          <div className="batch-detail__actions">
            <button type="button" className="button" onClick={() => setZoom(FIT_ZOOM)} aria-pressed={zoom === FIT_ZOOM}>适应窗格</button>
            <button type="button" className="button" onClick={() => setZoom(PIXEL_ZOOM)} aria-pressed={zoom === PIXEL_ZOOM}>100%</button>
            <button type="button" className="icon-button" aria-label="关闭大图" title="关闭大图" autoFocus
              onClick={() => dialogRef.current.close()}><Icon name="close" /></button>
          </div>
        </div>
        <PreviewImage photo={photo} zoom={zoom} setZoom={setZoom} />
      </div>
    </dialog>
  )
}

export function BatchView({
  photos, nextPhotos, groupNumber, groupSize, focusId, drafts, busy, progress, canPrevious, canNext, shortcuts,
  onSetSize, onPreviousGroup, onNextGroup, onFocus, onToggle, onMarkRemove, onFavorite, onFavoriteSelected, onConfirm, onReady,
}) {
  const [detailId, setDetailId] = useState(null)
  const gridRef = useRef(null)
  const keepGridFocus = useRef(true)
  const activeId = photos.some((photo) => photo.id === focusId) ? focusId : photos[0]?.id
  const detail = photos.find((photo) => photo.id === detailId)
  const [readyIds, setReadyIds] = useState(() => new Set())
  const groupKey = photos.map((photo) => photo.id).join('|')
  const groupKeyRef = useRef(null)
  const kept = photos.filter((photo) => drafts[photo.id] === 'keep').length
  const pendingRemoval = photos.length - kept
  const confirmKey = formatShortcut(shortcuts?.batchConfirm ?? 'Enter', navigator.platform)
  const selectKey = formatShortcut(shortcuts?.batchSelect ?? 'Space', navigator.platform)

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

  function photoReady(id) {
    setReadyIds((ids) => ids.has(id) ? ids : new Set(ids).add(id))
    onReady?.(id)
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
          <span className="batch-view__position" aria-live="polite">第 {groupNumber} 组</span>
          <button type="button" className="button" onClick={onNextGroup} disabled={busy || !canNext}>
            下一组<Icon name="right" size={16} />
          </button>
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
            <BatchCard key={photo.id} photo={photo} draft={drafts[photo.id]} active={photo.id === activeId} first={index === 0}
              busy={busy} onFocus={onFocus} onToggle={onToggle} onMarkRemove={onMarkRemove} onFavorite={onFavorite}
              onExpand={setDetailId} onReady={photoReady} />
          ))}
        </div>
      ) : (
        <div className="batch-view__empty">
          <Icon name="image" size={34} />
          <p>此组没有可预览的照片。</p>
        </div>
      )}

      <footer className="batch-view__footer">
        <div className="batch-view__summary" aria-live="polite">
          {busy ? (
            <span className="batch-view__progress"><span className="busy-spinner" aria-hidden="true" />
              {progress?.total ? `正在处理 ${progress.done ?? 0} / ${progress.total} 张` : '正在处理本组照片…'}</span>
          ) : kept ? (
            <><strong>保留 {kept} 张，移入最近删除 {pendingRemoval} 张</strong>
              <span className="batch-view__hint">{selectKey} 勾选</span></>
          ) : <strong>勾选至少一张要保留的照片</strong>}
        </div>
        <div className="batch-view__submit">
          <button type="button" className="button" disabled={busy || !kept} onClick={onFavoriteSelected}>
            <Icon name="star" size={16} />仅收藏所选
          </button>
          <button type="button" className="button button--primary" disabled={busy || !kept} onClick={onConfirm}
            aria-label="确认本组" title={`确认本组（${confirmKey}）`}>
            确认本组<span className="batch-view__submit-key" aria-hidden="true">{confirmKey}</span>
          </button>
        </div>
      </footer>
      {detail && <BatchDetail key={detail.id} photo={detail} onClose={() => setDetailId(null)} />}
    </section>
  )
}
