import { useEffect, useState } from 'react'

const images = new Map()
const pending = new Map()
let totalBytes = 0
const maxEntries = 12
const maxBytes = 180 * 1024 * 1024

export function previewBucket(width = (globalThis.innerWidth || 1280) / 2, ratio = globalThis.devicePixelRatio || 1) {
  const pixels = width * ratio
  return pixels <= 1280 ? 1280 : pixels <= 1920 ? 1920 : 2560
}

export function screenPreviewUrl(photo, width = previewBucket()) {
  if (photo?.url?.startsWith('photo-preview://image/')) {
    return 'photo-preview://preview/' + new URL(photo.url).pathname.slice(1) + '?w=' + width
  }
  return photo?.previewUrl ?? photo?.url
}

function dispose(item) {
  if (item.shared || item.users) return
  if (item.objectUrl) URL.revokeObjectURL(item.objectUrl)
  item.image.removeAttribute('src')
}

function remember(key, item) {
  if (item.bytes > maxBytes) return
  item.shared = true
  images.set(key, item)
  totalBytes += item.bytes
  while (images.size > maxEntries || totalBytes > maxBytes) {
    const oldest = images.keys().next().value
    const expired = images.get(oldest)
    images.delete(oldest)
    totalBytes -= expired.bytes
    expired.shared = false
    dispose(expired)
  }
}

function reference(item) {
  item.users += 1
  let released = false
  return {
    image: item.image,
    src: item.objectUrl ?? item.key,
    width: item.image.naturalWidth,
    height: item.image.naturalHeight,
    release() {
      if (released) return
      released = true
      item.users -= 1
      dispose(item)
    },
  }
}

async function decode(key, signal, priority) {
  const item = { key, image: new Image(), users: 0, shared: false, bytes: 0 }
  const { image } = item
  let requestToken
  function stop() {
    image.removeAttribute('src')
    if (requestToken) window.photos?.cancelPreview?.(requestToken)
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    if (key.startsWith('photo-preview://')) {
      const url = new URL(key)
      if (window.photos?.cancelPreview) {
        requestToken = crypto.randomUUID()
        url.searchParams.set('r', requestToken)
      }
      if (priority === 'high') url.searchParams.set('priority', 'high')
      const response = await fetch(url, { signal })
      if (!response.ok) throw new Error('Screen preview unavailable')
      item.objectUrl = URL.createObjectURL(await response.blob())
    }
    signal.throwIfAborted()
    image.fetchPriority = priority
    image.decoding = 'async'
    image.src = item.objectUrl ?? key
    await image.decode()
    signal.throwIfAborted()
    item.bytes = image.naturalWidth * image.naturalHeight * 4
    return item
  } catch (error) {
    dispose(item)
    if (signal.aborted) throw signal.reason
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

// Keep the subscriber cancellation contract aligned with raw-preview.cjs. Only the last
// active subscriber may abort shared work, and it removes the pending entry before aborting.
export function acquirePreview(key, { signal, priority = 'auto' } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const cached = images.get(key)
  if (cached) {
    images.delete(key)
    images.set(key, cached)
    return Promise.resolve(reference(cached))
  }
  let request = pending.get(key)
  if (!request) {
    const controller = new AbortController()
    request = { controller, users: 0, settled: false }
    request.work = decode(key, controller.signal, priority).then((item) => {
      remember(key, item)
      if (!request.users) dispose(item)
      return item
    }).finally(() => {
      request.settled = true
      if (pending.get(key) === request) pending.delete(key)
    })
    pending.set(key, request)
  }
  return new Promise((resolve, reject) => {
    let active = true
    request.users += 1
    function end() {
      if (!active) return false
      active = false
      request.users -= 1
      signal?.removeEventListener('abort', cancel)
      return true
    }
    function cancel() {
      if (!end()) return
      reject(signal.reason)
      if (!request.users && !request.settled) {
        if (pending.get(key) === request) pending.delete(key)
        request.controller.abort()
      }
    }
    request.work.then(
      (item) => {
        if (end()) resolve(reference(item))
      },
      (error) => { if (end()) reject(error) },
    )
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

export function usePreviewAsset(url, fallback, priority = 'auto', settleMs = 0) {
  const [state, setState] = useState(null)
  useEffect(() => {
    if (!url) return undefined
    const controller = new AbortController()
    let held
    async function load() {
      try {
        try {
          held = await acquirePreview(url, { signal: controller.signal, priority })
        } catch (error) {
          if (!fallback || fallback === url || controller.signal.aborted) throw error
          held = await acquirePreview(fallback, { signal: controller.signal, priority })
        }
        if (!controller.signal.aborted) setState({ url, asset: held, failed: false })
        else held.release()
      } catch {
        if (!controller.signal.aborted) setState({ url, asset: null, failed: true })
      }
    }
    const waitForSelection = settleMs && url.startsWith('photo-preview://preview/') && !images.has(url) && !pending.has(url)
    const token = waitForSelection ? window.setTimeout(load, settleMs) : null
    if (!waitForSelection) void load()
    return () => {
      if (token !== null) window.clearTimeout(token)
      controller.abort()
      held?.release()
    }
  }, [url, fallback, priority, settleMs])
  return url && state?.url === url ? state : { asset: null, failed: false }
}
