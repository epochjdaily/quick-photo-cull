import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from './icons.jsx'
import { imageGeometry, panImage, zoomAround } from './preview-geometry.js'

export const Preview = memo(function Preview({ side, photo, zoom, setZoom, onReady }) {
  return (
    <section className={`preview-panel ${side === 'right' ? 'preview-panel--current' : ''}`} aria-label={side === 'right' ? '当前照片' : '上一张照片'}>
      <header className="preview-heading">
        <h2>{side === 'right' ? '当前照片' : '上一张'}</h2>
        {side === 'right' && photo?.favorite && <span className="favorite-indicator" title="已收藏"><Icon name="star" size={19} filled /><span className="visually-hidden">已收藏</span></span>}
      </header>
      {photo ? <PreviewImage key={photo.id} photo={photo} zoom={zoom} setZoom={setZoom} onReady={onReady} /> : (
        <div className="preview-viewport preview-message">
          <Icon name="image" size={37} />
          <span>{side === 'left' ? '没有上一张照片' : '暂无照片'}</span>
        </div>
      )}
      <div className="preview-filename" title={photo?.name ?? ''}>{photo?.name ?? '—'}</div>
    </section>
  )
})

export function PreviewImage({ photo, zoom, setZoom, onReady }) {
  const viewport = useRef(null)
  const drag = useRef(null)
  const [dragging, setDragging] = useState(false)
  const [frame, setFrame] = useState({ width: 0, height: 0 })
  const [image, setImage] = useState(null)
  const [failed, setFailed] = useState(false)
  const getScale = () => window.devicePixelRatio || 1
  const geometry = image ? imageGeometry(frame, image, zoom, getScale()) : null

  useLayoutEffect(() => {
    const element = viewport.current
    function resize() {
      const size = element.getBoundingClientRect()
      setFrame((previous) => size.width === previous.width && size.height === previous.height
        ? previous : { width: size.width, height: size.height })
    }

    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!image) return undefined
    const element = viewport.current
    function handleWheel(event) {
      event.preventDefault()
      if (drag.current) return
      const rect = element.getBoundingClientRect()
      const point = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1)
      setZoom((current) => zoomAround(frame, image, current, point, delta, getScale()))
    }

    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => element.removeEventListener('wheel', handleWheel)
  }, [frame, image, setZoom])

  function startDrag(event) {
    if (event.button !== 0 || !geometry?.pannable) return
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, geometry, zoom }
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
  }

  function moveDrag(event) {
    const start = drag.current
    if (!start || start.pointer !== event.pointerId) return
    setZoom(panImage(frame, start.geometry, start.zoom, event.clientX - start.x, event.clientY - start.y))
  }

  function endDrag(event) {
    if (drag.current?.pointer !== event.pointerId) return
    drag.current = null
    setDragging(false)
  }

  const viewportClass = ['preview-viewport', geometry?.pannable ? 'pannable' : '', dragging ? 'dragging' : ''].filter(Boolean).join(' ')
  return (
    <div ref={viewport} className={viewportClass} onPointerDown={startDrag} onPointerMove={moveDrag}
      onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
      {!failed && (
        <img alt={photo.name} src={photo.url} draggable={false} className="preview-image"
          fetchPriority="high"
          style={geometry ? { width: geometry.width, height: geometry.height, left: geometry.left, top: geometry.top } : { visibility: 'hidden' }}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget
            setImage({ width: naturalWidth, height: naturalHeight })
            onReady?.(photo.id)
          }} onError={() => {
            setFailed(true)
            onReady?.(photo.id)
          }} />
      )}
      {(!image || failed) && <div className="preview-message preview-message--overlay">
        {failed ? <Icon name="warning" size={34} /> : <span className="busy-spinner" aria-hidden="true" />}
        <span>{failed ? '无法预览此照片' : '正在加载照片…'}</span>
        <small>{photo.name}</small>
      </div>}
    </div>
  )
}

export function FolderPlaceholder({ opened, opening, openSource }) {
  return (
    <div className="folder-placeholder">
      <div className="folder-placeholder__contents">
        {opening ? <span className="busy-spinner" aria-hidden="true" /> : <Icon name={opened ? 'image' : 'folder'} size={52} />}
        <h2>{opening ? '正在读取照片…' : opened ? '此文件夹没有可预览的图片' : '打开照片文件夹'}</h2>
        <p>支持 JPEG、PNG、WebP 和 BMP</p>
        {!opening && <button className="button button--primary" onClick={openSource}><Icon name="folder" />打开文件夹</button>}
      </div>
    </div>
  )
}

export function useAdjacentPreviews(photos, index, ready) {
  const behind = index > 1 ? photos[index - 2]?.url : null
  const ahead = photos[index + 1]?.url
  useEffect(() => {
    if (!ready || (!behind && !ahead)) return undefined
    const timer = window.setTimeout(() => {
      for (const url of [ahead, behind]) {
        if (!url) continue
        const preview = new Image()
        preview.fetchPriority = 'low'
        preview.src = url
        preview.decode().catch(() => {})
      }
    }, 85)
    return () => window.clearTimeout(timer)
  }, [ahead, behind, ready])
}
