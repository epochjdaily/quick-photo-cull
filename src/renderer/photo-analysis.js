import { useEffect, useState } from 'react'
import { acquirePreview, screenPreviewUrl } from './preview-media.js'

function rgba(image, width, height, crop = false) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return null
  if (crop) {
    const insetX = image.naturalWidth * 0.08
    const insetY = image.naturalHeight * 0.08
    context.drawImage(image, insetX, insetY, image.naturalWidth - insetX * 2, image.naturalHeight - insetY * 2, 0, 0, width, height)
  } else context.drawImage(image, 0, 0, width, height)
  return context.getImageData(0, 0, width, height).data
}

function luminance(values, offset) {
  return values[offset] * 0.299 + values[offset + 1] * 0.587 + values[offset + 2] * 0.114
}

export function hammingDistance(first, second) {
  if (!/^[0-9a-f]{16}$/i.test(first ?? '') || !/^[0-9a-f]{16}$/i.test(second ?? '')) return Infinity
  let differing = BigInt('0x' + first) ^ BigInt('0x' + second)
  let bits = 0
  while (differing) {
    differing &= differing - 1n
    bits += 1
  }
  return bits
}

export async function perceptualHash(photo, { signal } = {}) {
  const source = screenPreviewUrl(photo, 1280)
  if (!source) return null
  let reference
  try {
    reference = await acquirePreview(source, { signal, priority: 'low' })
    const values = rgba(reference.image, 9, 8)
    if (!values) return null
    let hash = 0n
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        const offset = (y * 9 + x) * 4
        hash = (hash << 1n) | BigInt(luminance(values, offset) > luminance(values, offset + 4))
      }
    }
    return hash.toString(16).padStart(16, '0')
  } catch {
    return null
  } finally {
    reference?.release()
  }
}

export function laplacianVariance(values, width, height) {
  if (!values || width < 3 || height < 3 || values.length !== width * height * 4) return 0
  const lumas = new Float32Array(width * height)
  for (let index = 0; index < lumas.length; index += 1) lumas[index] = luminance(values, index * 4)
  let count = 0
  let sum = 0
  let squares = 0
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x
      const horizontal = lumas[index - 1] + lumas[index + 1]
      const vertical = lumas[index - width] + lumas[index + width]
      const laplacian = horizontal + vertical - 4 * lumas[index]
      count += 1
      sum += laplacian
      squares += laplacian * laplacian
    }
  }
  return Math.max(0, squares / count - (sum / count) ** 2)
}

export function useSharpnessRanks(photos, enabled) {
  const [result, setResult] = useState(null)
  const key = JSON.stringify(photos.filter(Boolean).map((photo) => [photo.id, screenPreviewUrl(photo)]))
  useEffect(() => {
    const candidates = JSON.parse(key)
    if (!enabled || candidates.length < 2) return undefined
    const controller = new AbortController()
    async function rank() {
      const scores = []
      for (const [id, source] of candidates) {
        if (!source || controller.signal.aborted) continue
        let reference
        try {
          reference = await acquirePreview(source, { signal: controller.signal, priority: 'low' })
          const { image } = reference
          const ratio = image.naturalWidth / image.naturalHeight
          const width = ratio >= 1 ? 224 : Math.max(4, Math.round(224 * ratio))
          const height = ratio <= 1 ? 224 : Math.max(4, Math.round(224 / ratio))
          const pixels = rgba(image, width, height, true)
          if (pixels) scores.push([id, laplacianVariance(pixels, width, height)])
        } catch { /* Unavailable previews do not participate. */ }
        finally { reference?.release() }
      }
      if (controller.signal.aborted) return
      scores.sort((left, right) => right[1] - left[1])
      const lowest = scores.at(-1)?.[1]
      const leaders = scores.slice(0, Math.min(2, scores.length - 1)).filter(([, score]) => score > lowest * 1.05 + 0.01)
      setResult({ key, ranks: Object.fromEntries(leaders.map(([id], index) => [id, index + 1])) })
    }
    const token = window.setTimeout(rank, 50)
    return () => { window.clearTimeout(token); controller.abort() }
  }, [key, enabled])
  return enabled && result?.key === key ? result.ranks : {}
}
