export const FIT_ZOOM = Object.freeze({ base: 'fit', factor: 1, x: 0.5, y: 0.5 })
export const PIXEL_ZOOM = Object.freeze({ base: 'pixels', factor: 1, x: 0.5, y: 0.5 })

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function imageGeometry(frame, image, zoom, pixelRatio = 1) {
  if (!frame.width || !frame.height || !image.width || !image.height) return null

  const fit = Math.min(frame.width / image.width, frame.height / image.height)
  const baseScale = zoom.base === 'pixels' ? 1 / pixelRatio : fit
  const scale = baseScale * zoom.factor
  const width = image.width * scale
  const height = image.height * scale
  const left = width > frame.width
    ? clamp(frame.width / 2 - zoom.x * width, frame.width - width, 0)
    : (frame.width - width) / 2
  const top = height > frame.height
    ? clamp(frame.height / 2 - zoom.y * height, frame.height - height, 0)
    : (frame.height - height) / 2

  return { width, height, left, top, scale, pannable: width > frame.width + 1 || height > frame.height + 1 }
}

export function zoomAround(frame, image, zoom, point, delta, pixelRatio) {
  const before = imageGeometry(frame, image, zoom, pixelRatio)
  if (!before || delta === 0) return zoom

  const min = zoom.base === 'fit' ? 1 : 0.05
  const max = zoom.base === 'fit' ? 16 : 8
  const factor = clamp(zoom.factor * Math.pow(1.12, -clamp(delta / 100, -4, 4)), min, max)
  if (factor === zoom.factor) return zoom
  if (zoom.base === 'fit' && factor === 1) return FIT_ZOOM

  const next = { ...zoom, factor }
  const after = imageGeometry(frame, image, next, pixelRatio)
  const anchorX = clamp((point.x - before.left) / before.width, 0, 1)
  const anchorY = clamp((point.y - before.top) / before.height, 0, 1)
  return {
    ...next,
    x: after.width > frame.width ? clamp(anchorX - (point.x - frame.width / 2) / after.width, 0, 1) : zoom.x,
    y: after.height > frame.height ? clamp(anchorY - (point.y - frame.height / 2) / after.height, 0, 1) : zoom.y,
  }
}

export function panImage(frame, geometry, zoom, deltaX, deltaY) {
  const { width, height, left, top } = geometry
  return {
    ...zoom,
    x: width > frame.width ? clamp((frame.width / 2 - left - deltaX) / width, 0, 1) : zoom.x,
    y: height > frame.height ? clamp((frame.height / 2 - top - deltaY) / height, 0, 1) : zoom.y,
  }
}
