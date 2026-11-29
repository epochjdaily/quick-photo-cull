export const FIT_ZOOM = Object.freeze({ base: 'fit', factor: 1, x: 0.5, y: 0.5 })
export const PIXEL_ZOOM = Object.freeze({ base: 'pixels', factor: 1, x: 0.5, y: 0.5 })

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function swapsAxes(rotation) {
  return rotation % 180 !== 0
}

export function imageGeometry(frame, image, zoom, pixelRatio = 1, rotation = 0) {
  if (!frame.width || !frame.height || !image.width || !image.height) return null

  const turned = swapsAxes(rotation)
  const sourceWidth = turned ? image.height : image.width
  const sourceHeight = turned ? image.width : image.height
  const fit = Math.min(frame.width / sourceWidth, frame.height / sourceHeight)
  const baseScale = zoom.base === 'pixels' ? 1 / pixelRatio : fit
  const scale = baseScale * zoom.factor
  const width = sourceWidth * scale
  const height = sourceHeight * scale
  const left = width > frame.width
    ? clamp(frame.width / 2 - zoom.x * width, frame.width - width, 0)
    : (frame.width - width) / 2
  const top = height > frame.height
    ? clamp(frame.height / 2 - zoom.y * height, frame.height - height, 0)
    : (frame.height - height) / 2

  return { width, height, left, top, scale, pannable: width > frame.width + 1 || height > frame.height + 1 }
}

export function orientedImageStyle(geometry, rotation = 0) {
  const turned = swapsAxes(rotation)
  const width = turned ? geometry.height : geometry.width
  const height = turned ? geometry.width : geometry.height

  return {
    width, height,
    left: geometry.left + (geometry.width - width) / 2,
    top: geometry.top + (geometry.height - height) / 2,
    transform: rotation ? `rotate(${rotation}deg)` : undefined,
  }
}

export function zoomAround(frame, image, zoom, point, delta, pixelRatio, rotation = 0) {
  const before = imageGeometry(frame, image, zoom, pixelRatio, rotation)
  if (!before || delta === 0) return zoom

  const min = zoom.base === 'fit' ? 1 : 0.05
  const max = zoom.base === 'fit' ? 16 : 8
  const factor = clamp(zoom.factor * Math.pow(1.12, -clamp(delta / 100, -4, 4)), min, max)
  if (factor === zoom.factor) return zoom
  if (zoom.base === 'fit' && factor === 1) return FIT_ZOOM

  const next = { ...zoom, factor }
  const after = imageGeometry(frame, image, next, pixelRatio, rotation)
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
