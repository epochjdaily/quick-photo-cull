import { useEffect, useMemo, useState } from 'react'
import { hammingDistance, perceptualHash } from './photo-analysis.js'
import { burstMembership, burstNeighbors } from './workflow.js'

function createCatalog() {
  return { dates: {}, hashes: {}, metadataRequests: new Map(), hashRequests: new Map() }
}

function cacheResult(values, requests, id, run) {
  if (Object.hasOwn(values, id)) return Promise.resolve(values[id])
  if (!requests.has(id)) {
    requests.set(id, Promise.resolve().then(run).then((value) => {
      values[id] = value ?? null
      const cached = Object.keys(values)
      if (cached.length > 1024) delete values[cached[0]]
      return values[id]
    }).catch(() => null).finally(() => requests.delete(id)))
  }
  return requests.get(id)
}

function readDate(api, catalog, photo) {
  return cacheResult(catalog.dates, catalog.metadataRequests, photo.id, async () => {
    return (await api.getMetadata(photo.id))?.capturedAt ?? null
  })
}

function readHash(catalog, photo) {
  return cacheResult(catalog.hashes, catalog.hashRequests, photo.id, () => perceptualHash(photo))
}

function needsHashes(first, second) {
  const a = Date.parse(first)
  const b = Date.parse(second)
  return !Number.isFinite(a) || !Number.isFinite(b) || a === b
}

function isRelated(catalog, first, second, gap) {
  return burstNeighbors(first, second, catalog.dates, catalog.hashes, gap, hammingDistance)
}

async function inspectNeighbors(api, catalog, first, second, gap, useHash) {
  const [firstDate, secondDate] = await Promise.all([readDate(api, catalog, first), readDate(api, catalog, second)])
  if (useHash && needsHashes(firstDate, secondDate)) {
    await Promise.all([readHash(catalog, first), readHash(catalog, second)])
  }
  return isRelated(catalog, first, second, gap)
}

export function useBurstCulling(api, path, photos, index, gap, useHash, visible) {
  const catalog = useMemo(createCatalog, [path, useHash])
  const [revision, update] = useState(0)
  const start = Math.max(0, index - 5)
  const windowKey = photos.slice(start, index + 8).map((photo) => photo.id).join('/')

  useEffect(() => {
    if (!visible || !api?.getMetadata || photos.length < 2) return undefined
    let active = true
    const nearby = photos.slice(start, index + 8)
    const timer = window.setTimeout(async () => {
      await Promise.all(nearby.map((photo) => readDate(api, catalog, photo)))
      if (!active) return
      update((value) => value + 1)
      if (!useHash) return
      const needsFallback = new Set()
      for (let cursor = 1; cursor < nearby.length; cursor++) {
        const left = nearby[cursor - 1]
        const right = nearby[cursor]
        if (needsHashes(catalog.dates[left.id], catalog.dates[right.id])) {
          needsFallback.add(left)
          needsFallback.add(right)
        }
      }
      for (const photo of needsFallback) {
        if (!active) break
        await readHash(catalog, photo)
      }
      if (active && needsFallback.size) update((value) => value + 1)
    }, 120)
    return () => { active = false; window.clearTimeout(timer) }
  }, [api, catalog, visible, start, index, useHash, windowKey])

  const related = (a, b) => isRelated(catalog, a, b, gap)
  const cluster = useMemo(() => burstMembership(photos, index, related), [catalog, photos, index, gap, revision])
  const byPhoto = useMemo(() => {
    const marks = {}
    let cursor = start
    while (cursor < Math.min(photos.length, index + 8)) {
      let end = cursor + 1
      while (end < photos.length && related(photos[end - 1], photos[end])) end++
      if (end - cursor > 1) {
        const startsAfterCurrent = cursor > index
        for (let current = cursor; current < end; current++) {
          marks[photos[current].id] = { count: end - cursor, boundary: current === (startsAfterCurrent ? cursor : index + 1) }
        }
      }
      cursor = end
    }
    return marks
  }, [catalog, photos, index, gap, revision, start])

  async function loadFullCluster() {
    if (!api?.getMetadata || !photos[index]) return cluster
    async function findEdge(direction) {
      let cursor = index
      while (photos[cursor + direction] && await inspectNeighbors(api, catalog, photos[cursor], photos[cursor + direction], gap, useHash)) {
        cursor += direction
      }
      return cursor
    }
    const [first, final] = await Promise.all([findEdge(-1), findEdge(1)])
    update((value) => value + 1)
    return photos.slice(first, final + 1)
  }

  return { byPhoto, cluster, loadFullCluster }
}
