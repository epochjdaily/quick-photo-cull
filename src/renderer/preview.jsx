import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from './icons.jsx'
import { FIT_ZOOM, imageGeometry, orientedImageStyle, panImage, zoomAround } from './preview-geometry.js'
import { acquirePreview, screenPreviewUrl, usePreviewAsset } from './preview-media.js'
import './preview.css'

export const Preview = memo(function Preview({
  side, photo, zoom, setZoom, onReady, pinned = false, active = side === 'right', onActivate,
  pinHint, showInfo, showClipping, sharpnessRank, rotation, onPhotoContextMenu,
}) {
  const name = photo?.previewName ?? photo?.name
  return (
    <section className={`preview-panel ${side === 'right' ? 'preview-panel--current' : ''}`}
      aria-label={side === 'right' ? '当前照片' : pinned ? '锁定参考图' : '上一张照片'}
      data-active={active} data-pinned={pinned} onPointerDown={onActivate}
      onContextMenu={photo && onPhotoContextMenu ? (event) => {
        event.preventDefault()
        onPhotoContextMenu(photo)
      } : undefined}>
      <header className="preview-heading">
        <h2>{side === 'right' ? '当前照片' : pinned ? '参考图' : '上一张'}</h2>
        {pinned && <span className="photo-badge photo-badge--pinned">{pinHint || '已锁定参考图 · P 解锁'}</span>}
        {photo?.favorite && !photo.starMode && <span className="favorite-indicator" title="已收藏"><Icon name="star" size={19} filled /><span className="visually-hidden">已收藏</span></span>}
      </header>
      {photo ? <PreviewImage key={photo.id} photo={photo} zoom={zoom} setZoom={setZoom} onReady={onReady}
        showInfo={showInfo} showClipping={showClipping} sharpnessRank={sharpnessRank} rotation={rotation} /> : (
        <div className="preview-viewport preview-message">
          <Icon name="image" size={37} />
          <span>{side === 'left' ? '没有上一张照片' : '暂无照片'}</span>
        </div>
      )}
      <div className="preview-filename" title={name ?? ''}>{name ?? '—'}</div>
    </section>
  )
})

export function PreviewImage({
  photo, zoom, setZoom, onReady, showInfo, showClipping, sharpnessRank,
  rotation = 0, compact = false, priority = 'high',
}) {
  const viewport = useRef(null)
  const drag = useRef(null)
  const suppressClick = useRef(false)
  const [dragging, setDragging] = useState(false)
  const [frame, setFrame] = useState({ width: 0, height: 0 })
  const getScale = () => window.devicePixelRatio || 1
  const screenUrl = screenPreviewUrl(photo)
  const medium = usePreviewAsset(screenUrl, photo.url, priority, compact ? 0 : 18)
  const needsOriginal = zoom.base === 'pixels' || zoom.factor > 1.15
  const original = usePreviewAsset(needsOriginal ? photo.url : null, undefined, priority)
  const image = needsOriginal && original.asset ? original.asset : medium.asset
  const effectiveZoom = zoom.base === 'pixels' && !original.asset && photo.url !== screenUrl ? FIT_ZOOM : zoom
  const geometry = image ? imageGeometry(frame, image, effectiveZoom, getScale(), rotation) : null
  const imageStyle = geometry ? orientedImageStyle(geometry, rotation) : undefined
  const failed = medium.failed && !image
  const name = photo.previewName ?? photo.name
  const raw = photo.embeddedPreview ?? (photo.raw === true || /\.(?:arw|cr[23]|nef|raf|dng|orf|rw2)$/i.test(name))

  const ready = Boolean(imageStyle)
  useLayoutEffect(() => {
    if (ready || failed) onReady?.(photo.id, { failed })
  }, [ready, failed, photo.id, onReady])

  useLayoutEffect(() => {
    const element = viewport.current
    function resize() {
      const { width, height } = element.getBoundingClientRect()
      const ratio = getScale()
      setFrame((previous) => width === previous.width && height === previous.height && ratio === previous.ratio
        ? previous : { width, height, ratio })
    }

    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    window.addEventListener('resize', resize)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', resize)
    }
  }, [])

  useEffect(() => {
    if (!image || compact) return undefined
    const element = viewport.current
    function handleWheel(event) {
      event.preventDefault()
      if (drag.current) return
      const rect = element.getBoundingClientRect()
      const point = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1)
      setZoom((current) => zoomAround(frame, image, current, point, delta, getScale(), rotation))
    }

    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => element.removeEventListener('wheel', handleWheel)
  }, [frame, image, setZoom, rotation, compact])

  function startDrag(event) {
    if (event.button !== 0 || !event.isPrimary) return
    suppressClick.current = false
    if (!geometry?.pannable) return
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, geometry, zoom: effectiveZoom, moved: false }
  }

  function moveDrag(event) {
    const start = drag.current
    if (!start || start.pointer !== event.pointerId) return
    const deltaX = event.clientX - start.x
    const deltaY = event.clientY - start.y
    if (!start.moved) {
      if (Math.hypot(deltaX, deltaY) < 4) return
      start.moved = true
      suppressClick.current = true
      event.currentTarget.setPointerCapture(event.pointerId)
      setDragging(true)
    }
    setZoom(panImage(frame, start.geometry, start.zoom, deltaX, deltaY))
  }

  function endDrag(event) {
    if (drag.current?.pointer !== event.pointerId) return
    drag.current = null
    setDragging(false)
  }

  const canPan = Boolean(geometry?.pannable)
  const viewportClass = ['preview-viewport', compact ? 'batch-card__image' : '', canPan ? 'pannable' : '', dragging ? 'dragging' : ''].filter(Boolean).join(' ')
  const Viewport = compact ? 'span' : 'div'
  return (
    <Viewport ref={viewport} className={viewportClass} data-rotation={rotation} data-zoom-base={effectiveZoom.base}
      onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}
      onPointerLeave={(event) => { if (!drag.current?.moved) endDrag(event) }}
      onLostPointerCapture={endDrag} onClickCapture={(event) => {
        if (event.detail && suppressClick.current) event.stopPropagation()
      }}>
      {image && imageStyle && (
        <img alt={compact ? '' : name} src={image.src} draggable={false} className="preview-image"
          fetchPriority={priority} style={imageStyle} />
      )}
      {showClipping && image && imageStyle && <ClippingMask image={image.image} style={imageStyle} />}
      <PhotoBadges photo={photo} sharpnessRank={sharpnessRank} />
      {showInfo && <PhotoHud photo={photo} />}
      {!image && !failed && compact && photo.thumbnailUrl && <img className="batch-card__placeholder"
        src={photo.thumbnailUrl} alt="" draggable={false} />}
      {!image && <span className="preview-message preview-message--overlay">
        {failed ? <Icon name="warning" size={compact ? 25 : 34} /> : <span className="busy-spinner" aria-hidden="true" />}
        <span>{failed ? raw ? (photo.starMode ? '无可用内嵌预览' : '无可用内嵌预览，仅支持文件管理') : '无法预览此照片' : '正在加载照片…'}</span>
        {!compact && <small>{name}</small>}
      </span>}
    </Viewport>
  )
}

export function PhotoBadges({ photo, sharpnessRank }) {
  const stage = photo?.stage
  const groups = photo?.groups ?? photo?.groupShortcuts ?? photo?.grouped ?? []
  const format = photo?.formatLabel ?? photo?.format
  const labels = [
    ...(photo?.starMode && photo.rating ? [`${photo.rating}★`] : []),
    ...(photo?.starMode && photo.skipped ? ['已跳过'] : []),
    ...(photo?.starMode && photo.ratingConflict ? ['配对评分待确认'] : []),
    ...(format && photo?.companions?.length ? [format] : []),
    ...(photo?.starMode && photo.embeddedPreview ? ['RAW 内嵌预览'] : []),
    ...(stage?.markedDelete ? ['待移走'] : []),
    ...(stage?.markedFavorite ? ['待收藏'] : []),
    ...(stage?.groups?.length ? ['待分组 ' + stage.groups.length] : []),
    ...(Array.isArray(groups) && groups.length ? ['分组 ' + groups.join('、')] : []),
    ...(sharpnessRank ? ['锐度 ' + sharpnessRank] : []),
  ]
  if (!labels.length) return null
  return <span className="photo-badges">{labels.map((label) => <span key={label} className="photo-badge" title={label}>{label}</span>)}</span>
}

export function PhotoHud({ photo }) {
  const [record, setRecord] = useState(null)
  const { id, previewName } = photo
  useEffect(() => {
    if (!window.photos?.getMetadata) return undefined
    let active = true
    void window.photos.getMetadata(id).then((result) => {
      if (active) setRecord({ id, previewName, result })
    }).catch(() => {})
    return () => { active = false }
  }, [id, previewName])
  const metadata = record?.id === id && record.previewName === previewName ? record.result : null
  const date = metadata?.capturedAt ? new Date(metadata.capturedAt) : null
  const fields = [
    date && !Number.isNaN(date.valueOf()) ? date.toLocaleString() : '',
    metadata?.shutter ? (metadata.shutter < 1 ? '1/' + Math.round(1 / metadata.shutter) : metadata.shutter.toFixed(1)) + 's' : '',
    metadata?.aperture ? 'f/' + metadata.aperture : '',
    metadata?.iso ? 'ISO ' + metadata.iso : '',
    metadata?.focalLength ? metadata.focalLength + 'mm' + (metadata.focalLength35mm ? ' / 等效 ' + metadata.focalLength35mm + 'mm' : '') : '',
    metadata?.width && metadata?.height ? metadata.width + ' × ' + metadata.height : '',
    metadata?.size ? (metadata.size / (1024 * 1024)).toFixed(1) + ' MB' : '',
    photo.formatLabel ?? photo.format ?? metadata?.format,
  ].filter(Boolean)
  return <span className="photo-hud" role="note" aria-label="拍摄信息">
    {fields.length ? fields.map((field, index) => <span key={index}>{field}</span>) : <span>暂无拍摄信息</span>}
  </span>
}

export function ClippingMask({ image, style }) {
  const ref = useRef(null)
  useEffect(() => {
    const canvas = ref.current
    if (!image || !canvas) return undefined
    const id = window.setTimeout(() => {
      const scale = 512 / Math.max(image.naturalWidth, image.naturalHeight)
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) return
      try {
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
        for (let index = 0; index < pixels.data.length; index += 4) {
          const red = pixels.data[index]
          const green = pixels.data[index + 1]
          const blue = pixels.data[index + 2]
          const light = Math.min(red, green, blue) >= 253
          const dark = Math.max(red, green, blue) <= 2
          const opaque = pixels.data[index + 3] > 0
          pixels.data[index] = light ? 255 : 43
          pixels.data[index + 1] = light ? 51 : 121
          pixels.data[index + 2] = light ? 51 : 255
          pixels.data[index + 3] = opaque && (light || dark) ? 185 : 0
        }
        context.putImageData(pixels, 0, 0)
      } catch { context.clearRect(0, 0, canvas.width, canvas.height) }
    }, 15)
    return () => window.clearTimeout(id)
  }, [image])
  return <canvas ref={ref} className="photo-clipping" style={style} aria-label="高光与暗部提示" />
}

export function FolderPlaceholder({ opened, opening, openSource }) {
  return (
    <div className="folder-placeholder">
      <div className="folder-placeholder__contents">
        {opening ? <span className="busy-spinner" aria-hidden="true" /> : <Icon name={opened ? 'image' : 'folder'} size={52} />}
        <h2>{opening ? '正在读取照片…' : opened ? '此文件夹没有可预览的图片' : '打开照片文件夹'}</h2>
        <p>支持 JPEG、PNG、WebP、BMP 和带内嵌预览的 RAW</p>
        {!opening && <button className="button button--primary" onClick={openSource}><Icon name="folder" />打开文件夹</button>}
      </div>
    </div>
  )
}

export function useAdjacentPreviews(photos, index) {
  const requests = useRef(new Map())
  const center = screenPreviewUrl(photos[index])
  const key = JSON.stringify([1, 2, 3, 4, 5, -1, -2].map((offset) => screenPreviewUrl(photos[index + offset])).filter(Boolean))
  useEffect(() => {
    const sources = JSON.parse(key)
    const active = requests.current
    const retained = new Set([...sources, center])
    for (const [source, request] of active) {
      if (retained.has(source)) continue
      active.delete(source)
      request.controller.abort()
    }
    if (!sources.length) return undefined
    let expired = false
    async function preload(entries) {
      for (const source of entries) {
        if (expired) break
        let request = active.get(source)
        if (!request) {
          const controller = new AbortController()
          request = { controller }
          request.work = acquirePreview(source, { signal: controller.signal, priority: 'low' })
            .then((resource) => resource.release()).catch(() => {})
            .finally(() => { if (active.get(source) === request) active.delete(source) })
          active.set(source, request)
        }
        await request.work
      }
    }
    const near = window.setTimeout(() => void preload(sources.slice(0, 2)), 24)
    const rest = window.setTimeout(() => void preload(sources.slice(2)), 95)
    return () => {
      expired = true
      window.clearTimeout(near)
      window.clearTimeout(rest)
    }
  }, [center, key])
  useEffect(() => {
    const active = requests.current
    return () => {
      for (const request of active.values()) request.controller.abort()
      active.clear()
    }
  }, [])
}
