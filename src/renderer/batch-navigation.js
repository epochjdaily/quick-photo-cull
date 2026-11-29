export function batchColumnCount(groupSize, viewportWidth) {
  return groupSize === 6 && viewportWidth > 1050 ? 3 : 2
}

export function moveBatchFocus(photos, focusId, key, columns) {
  if (!photos.length) return null
  const current = photos.findIndex((photo) => photo.id === focusId)
  if (current < 0) return photos[0].id

  const column = current % columns
  switch (key) {
    case 'ArrowLeft':
      return photos[column > 0 ? current - 1 : current].id
    case 'ArrowRight':
      return photos[column < columns - 1 && current + 1 < photos.length ? current + 1 : current].id
    case 'ArrowUp':
      return photos[current >= columns ? current - columns : current].id
    case 'ArrowDown': {
      const nextRow = current - column + columns
      return photos[nextRow < photos.length ? Math.min(nextRow + column, photos.length - 1) : current].id
    }
    default:
      return photos[current].id
  }
}
