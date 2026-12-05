import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_GROUP_ORDER } from '../shared/shortcuts.js'
import { compareViewPhotos, sameWorkspaceView } from '../shared/workspace-view.js'
import { useManagedViews } from './use-managed-views.js'
import { projectWorkspaceView, useStarCulling } from './use-star-culling.js'
import { useStaging } from './use-staging.js'
import { describeFailures, errorMessage } from './workspace-messages.js'
import {
  applyPhotoPatches, batchContext, batchDraftContext, cachePosition, candidateIndex, EMPTY_BATCH, EMPTY_REFERENCE, findScopePage, getBatchPhotos, mergePhotos, photoKey,
  persistentPosition, pinCurrentReference, positionBatch, promoteReference, reopenPosition, replacePhotos, restoreBatchDrafts, resumePosition, stepBatchGroup,
} from './workspace-position.js'
import {
  DEFAULT_PREFERENCES, DEFAULT_VIEW, workspacePositionKey,
} from './workflow.js'

const EMPTY_GROUPS = { outputRoot: '', bindings: {}, order: DEFAULT_GROUP_ORDER }
const EMPTY_WORKSPACE = { path: null, photos: [], index: 0, selection: 0, groups: EMPTY_GROUPS, mode: 'pair', batch: EMPTY_BATCH, ...EMPTY_REFERENCE }
const EMPTY_COUNTS = { deleted: 0, favorite: 0, total: 0 }

function copyKey(photo, groups, shortcut) {
  return JSON.stringify([photoKey(photo), groups.outputRoot, shortcut, groups.bindings[shortcut]])
}

export function useWorkspace(api, defaults) {
  const [workspace, setWorkspace] = useState(EMPTY_WORKSPACE)
  const [shortcuts, setShortcuts] = useState(defaults)
  const [opening, setOpening] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [recentFolders, setRecentFolders] = useState([])
  const [counts, setCounts] = useState(EMPTY_COUNTS)
  const [working, setWorking] = useState('')
  const [undoing, setUndoing] = useState(false)
  const [undo, setUndo] = useState(null)
  const [ready, setReady] = useState(null)
  const [readyReference, setReadyReference] = useState(null)
  const [preferences, setPreferences] = useState(DEFAULT_PREFERENCES)
  const [viewOptions, setViewOptions] = useState(DEFAULT_VIEW)
  const [changingView, setChangingView] = useState(false)
  const [captureSort, setCaptureSort] = useState(null)
  const [copyResults, setCopyResults] = useState({})
  const [notices, setNotices] = useState([])
  const [history, setHistory] = useState([])
  const [progress, setProgress] = useState(null)
  const view = useRef(workspace)
  const activePath = useRef(null)
  const positions = useRef(new Map())
  const batchScopes = useRef(new WeakMap())
  const submittedBatchScopes = useRef(new Map())
  const openLock = useRef(false)
  const refreshLock = useRef(false)
  const queuedRefresh = useRef(null)
  const workLock = useRef(false)
  const undoLock = useRef(false)
  const pendingCopies = useRef(new Set())
  const recordedCopies = useRef(new Map())
  const undoRequest = useRef(0)
  const viewRequest = useRef(0)
  const positionRequest = useRef(0)
  const viewOptionsCurrent = useRef(DEFAULT_VIEW)
  const pendingView = useRef(null)
  const noticeSequence = useRef(0)
  const timers = useRef(new Map())
  const diskTiming = useRef({ path: null, recent: [], prompted: false })

  useLayoutEffect(() => { view.current = workspace }, [workspace])
  useEffect(() => {
    const stopBatch = api?.onBatchProgress?.(setProgress)
    const stopStage = api?.onStageProgress?.(setProgress)
    const stopCaptureSort = api?.onCaptureSortProgress?.(({ requestId, done, total }) => {
      setCaptureSort((current) => current?.requestId === requestId ? { requestId, done, total } : current)
    })
    return () => { stopBatch?.(); stopStage?.(); stopCaptureSort?.() }
  }, [api])
  const { path, photos, index, groups, selection, mode, batch, pinnedPhotoId, activePane, leftFallbackId } = workspace
  const current = photos[index] ?? null
  const referenceId = pinnedPhotoId || leftFallbackId
  const previous = referenceId ? photos.find((photo) => photo.id === referenceId) : photos[index - 1] ?? null
  const batchPhotos = useMemo(() => getBatchPhotos(photos, batch), [photos, batch])
  const batchFocus = batchPhotos.find((photo) => photoKey(photo) === batch.focusKey) ?? batchPhotos[0] ?? null
  const batchStart = photos.findIndex((photo) => photo.id === batchPhotos[0]?.id)
  const batchEnd = photos.findIndex((photo) => photo.id === batchPhotos.at(-1)?.id)
  const nextScope = findScopePage(photos, batch, 1)
  const previousScope = findScopePage(photos, batch, -1)
  const target = mode === 'batch' ? batchFocus : pinnedPhotoId && activePane === 'left' ? previous : current
  const deleting = Boolean(working) || undoing
  const { manager, openManager, closeManager, restore, clearRecent, syncFavorites, openFavoritesFolder } = useManagedViews({
    api, activePath, refreshLock, setWorkspace, setReady, showCounts, notify, exclusive, refreshProjection, indicateUndo,
  })
  const star = useStarCulling({
    api, view, setWorkspace, activePath, positions, viewOptions, viewOptionsCurrent, pendingView,
    target, batchPhotos, batchEnd, nextScope, busy: changingView || deleting || opening || refreshing, manager,
    changeView, showView, showCounts, runStarTask, notify,
  })
  const { fileOperationsBlocked, showRatingState } = star
  const { stage, stageBusy, stageRequest, stageCurrent, showStage, stageOperation, commitStaged, recoverStage } = useStaging({
    api, path, activePath, view, setWorkspace, setProgress, showCounts, notify, exclusive,
    fileOperationsBlocked, preferences, setPreferences,
  })
  const readyPair = activePane === 'left' && pinnedPhotoId ? readyReference === pinnedPhotoId : ready?.id === current?.id && ready?.selection === selection
  const canOperate = Boolean(target && (mode === 'batch' || readyPair) && !opening && !refreshing && !deleting)
  const markPreviewReady = useCallback((id) => {
    setReady((status) => status?.selection > selection ? status : { id, selection })
  }, [selection])
  const markReferenceReady = useCallback((id) => setReadyReference(id), [])

  const position = useMemo(() => persistentPosition({ path, mode, photos, index, batch }, batchFocus),
    [path, mode, photos, index, batch.start, batch.size, batch.number, batchFocus])
  const progressIndex = mode === 'batch' ? Math.max(0, batchStart + 1) : photos.length ? index + 1 : 0
  // Comparing the serialized anchors keeps badges, draft toggles, and undo labels off the IPC path.
  const savedPosition = path && !manager && !opening && !changingView && (photos.length || !counts.total) ? JSON.stringify({
    ...position, progress: { ...counts, index: progressIndex, total: photos.length },
  }) : ''
  useLayoutEffect(() => {
    if (!savedPosition || !api?.rememberPosition) return
    const request = ++positionRequest.current
    void api.rememberPosition(JSON.parse(savedPosition)).then((folders) => {
      if (request === positionRequest.current && Array.isArray(folders)) setRecentFolders(folders)
    }).catch(() => {})
  }, [api, savedPosition])

  useEffect(() => {
    if (!pinnedPhotoId || mode !== 'pair' || manager || !api?.getMetadata) return undefined
    let stopped = false
    let checking = false
    async function verifyReference() {
      if (stopped || checking || document.visibilityState === 'hidden') return
      checking = true
      try {
        await api.getMetadata(pinnedPhotoId)
      } catch {
        if (!stopped) setWorkspace((state) => state.path === path && state.pinnedPhotoId === pinnedPhotoId
          ? { ...state, ...EMPTY_REFERENCE } : state)
      } finally {
        checking = false
      }
    }
    void verifyReference()
    const timer = window.setInterval(verifyReference, 1000)
    document.addEventListener('visibilitychange', verifyReference)
    return () => {
      stopped = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', verifyReference)
    }
  }, [api, path, mode, pinnedPhotoId, manager?.kind])

  function dismissNotice(id) {
    window.clearTimeout(timers.current.get(id))
    timers.current.delete(id)
    setNotices((items) => items.filter((item) => item.id !== id))
  }

  function notify(message, tone = 'info') {
    const id = ++noticeSequence.current
    setNotices((items) => [...items.slice(-3), { id, message, tone }])
    timers.current.set(id, window.setTimeout(() => dismissNotice(id), tone === 'error' ? 12500 : 4500))
  }

  function observeDiskOperation(started) {
    if (preferences.commitMode !== 'immediate' || activePath.current !== path) return
    if (diskTiming.current.path !== path) diskTiming.current = { path, recent: [], prompted: false }
    const timing = diskTiming.current
    timing.recent = [...timing.recent.slice(-7), performance.now() - started]
    if (timing.prompted || timing.recent.length < 3) return
    const average = timing.recent.reduce((total, duration) => total + duration, 0) / timing.recent.length
    if (average > 300) {
      timing.prompted = true
      notify('当前目录写入较慢。可开启「暂存模式」，选完后集中提交。')
    }
  }

  useEffect(() => {
    const scheduled = timers.current
    return () => {
      for (const timer of scheduled.values()) window.clearTimeout(timer)
      scheduled.clear()
    }
  }, [])

  useEffect(() => {
    if (!api) return undefined
    let active = true
    api.getShortcuts().then((saved) => {
      if (active) setShortcuts({ ...defaults, ...saved })
    }).catch(() => {
      if (active) notify('读取快捷键设置失败，已使用默认键位。', 'error')
    })
    api.getPreferences?.().then((saved) => {
      if (active) setPreferences({ ...DEFAULT_PREFERENCES, ...saved })
    }).catch(() => {
      if (active) notify('读取选片偏好失败，已使用默认设置。', 'error')
    })
    const request = ++positionRequest.current
    api.listRecentFolders?.().then((folders) => {
      if (active && request === positionRequest.current) setRecentFolders(folders)
    }).catch(() => {})
    return () => { active = false }
  }, [api, defaults])

  function showCounts(result) {
    if (!result || !['deletedCount', 'favoriteCount', 'totalCount'].some((key) => Number.isInteger(result[key]))) return
    setCounts((current) => {
      const deleted = result.deletedCount ?? current.deleted
      const favorite = result.favoriteCount ?? current.favorite
      const total = result.totalCount ?? current.total
      return deleted === current.deleted && favorite === current.favorite && total === current.total ? current : { deleted, favorite, total }
    })
  }

  function showView(next) {
    const normalized = { ...DEFAULT_VIEW, ...next }
    viewOptionsCurrent.current = normalized
    setViewOptions(normalized)
  }

  async function changeView(patch, silent = false) {
    const source = activePath.current
    if (!api?.setView || !source || (!silent && (openLock.current || workLock.current || undoLock.current))) return false
    if (fileOperationsBlocked() && (workLock.current || undoLock.current)) return false
    const request = ++viewRequest.current
    const previousView = viewOptionsCurrent.current
    const desired = { ...(pendingView.current ?? previousView), ...patch }
    const readCaptureTimes = !silent && desired.sort === 'capturedAt'
    pendingView.current = desired
    setChangingView(true)
    setCaptureSort(readCaptureTimes ? { requestId: request, done: 0, total: 0 } : null)
    if (!silent) setViewOptions(desired)
    if (readCaptureTimes && previousView.sort !== 'capturedAt') {
      const initialOrder = { sort: 'name', direction: desired.direction }
      setWorkspace((state) => replacePhotos(state, state.photos.toSorted((left, right) => compareViewPhotos(left, right, initialOrder))))
    }
    try {
      const result = await api.setView(readCaptureTimes ? { ...desired, sortRequestId: request } : desired)
      if (request !== viewRequest.current || source !== activePath.current) return false
      const nextView = { ...desired, ...result?.view }
      const previousKey = workspacePositionKey(source, previousView)
      if (previousKey !== workspacePositionKey(source, nextView)) {
        cachePosition(positions.current, previousKey, view.current)
        if (nextView.workspace === 'stars') closeManager()
      }
      if (result?.photos) {
        const referenceId = view.current.pinnedPhotoId || view.current.leftFallbackId
        if (referenceId && view.current.photos.find((photo) => photo.id === referenceId)?.url !==
            result.photos.find((photo) => photo.id === referenceId)?.url) setReadyReference(null)
        setWorkspace((state) => projectWorkspaceView(state, result.photos, previousView, nextView, positions.current))
      }
      showCounts(result)
      showRatingState(result)
      showView(nextView)
      return true
    } catch (error) {
      if (!silent && request === viewRequest.current) {
        showView(previousView)
        if (readCaptureTimes && previousView.sort !== 'capturedAt') {
          setWorkspace((state) => replacePhotos(state, state.photos.toSorted((left, right) => compareViewPhotos(left, right, previousView))))
        }
        notify('排序或筛选失败。' + errorMessage(error), 'error')
      }
      return false
    } finally {
      if (request === viewRequest.current) {
        pendingView.current = null
        setChangingView(false)
        setCaptureSort(null)
        if (silent) setViewOptions(viewOptionsCurrent.current)
      }
    }
  }

  function refreshProjection() {
    if (fileOperationsBlocked()) return
    const { sort, direction, filter } = viewOptionsCurrent.current
    if (activePath.current === path && (sort !== 'name' || direction !== 'asc' || filter !== 'all' || preferences.hideProcessed)) void changeView({}, true)
  }

  function indicateUndo(action, photo) {
    undoRequest.current++
    setUndo({ label: photo ? action + ' ' + photo.name : action, pending: true })
  }

  async function refreshUndo(source = activePath.current) {
    if (!api?.getUndo || !source || activePath.current !== source) return
    const request = ++undoRequest.current
    try {
      const next = await api.getUndo()
      if (request === undoRequest.current && activePath.current === source) setUndo(next && Object.hasOwn(next, 'undo') ? next.undo : next ?? null)
    } catch {
      if (request === undoRequest.current && activePath.current === source) setUndo((value) => value?.pending ? null : value)
    }
  }

  async function open(getSnapshot, origin, forceMode) {
    if (openLock.current || refreshLock.current || workLock.current || undoLock.current) return false
    if (!api) {
      notify('请在桌面应用中打开本地文件夹。', 'error')
      return false
    }

    const before = view.current
    openLock.current = true
    setOpening(true)
    try {
      const opened = await getSnapshot()
      if (!opened) return false
      if (opened.missing) {
        positionRequest.current++
        setRecentFolders((folders) => (opened.recentFolders ?? folders).map((folder) => folder.path === opened.path
          ? { ...folder, available: false } : folder))
        notify('找不到上次打开的文件夹。可重新连接磁盘，或从最近记录中移除。')
        return false
      }
      const { path: openedPath, photos: openedPhotos } = opened
      if (before.path) cachePosition(positions.current, workspacePositionKey(before.path, viewOptionsCurrent.current), before)
      if (origin === 'group' && before.path && before.path !== openedPath) setHistory((stack) => [...stack, before.path])
      if (origin === 'choose') setHistory([])
      if (origin === 'return') setHistory((stack) => stack.slice(0, -1))

      const openedView = { ...DEFAULT_VIEW, ...opened.view }
      const livePosition = positions.current.get(workspacePositionKey(openedPath, openedView))
      const selected = opened.selectedPath ? openedPhotos.findIndex((photo) => photo.path === opened.selectedPath ||
        photo.companions?.some((file) => file.path === opened.selectedPath)) : -1
      const openedMode = selected >= 0 ? 'pair' : forceMode
      const position = livePosition ? reopenPosition(openedPhotos, livePosition, openedMode) : resumePosition(openedPhotos, opened.resume, openedMode)
      if (selected >= 0) position.index = selected
      activePath.current = openedPath
      viewRequest.current++
      pendingView.current = null
      setChangingView(false)
      setCaptureSort(null)
      stageRequest.current++
      positionRequest.current++
      if (Array.isArray(opened.recentFolders)) setRecentFolders(opened.recentFolders)
      setCounts({ total: opened.totalCount ?? openedPhotos.length, deleted: opened.deletedCount ?? 0,
        favorite: opened.favoriteCount ?? openedPhotos.filter((photo) => photo.favorite).length })
      showView(openedView)
      showRatingState(opened, true)
      showStage(opened.staging)
      if (opened.preferences) setPreferences({ ...DEFAULT_PREFERENCES, ...opened.preferences })
      setWorkspace((state) => ({
        ...position, ...EMPTY_REFERENCE, path: openedPath, photos: openedPhotos, groups: opened.groups ?? EMPTY_GROUPS,
        selection: state.selection + 1,
      }))
      if (opened.shortcuts) setShortcuts({ ...defaults, ...opened.shortcuts })
      undoRequest.current++
      setUndo(opened.undo ?? null)
      if (opened.managedView) await openManager(opened.managedView, openedPath)
      else closeManager()
      if (!opened.staging && api.getStaging) {
        const stageToken = stageRequest.current
        void api.getStaging().then((next) => {
          if (openedPath === activePath.current && stageToken === stageRequest.current) showStage(next)
        }).catch(() => {})
      }
      const pending = openedPhotos.filter((photo) => photo.favoritePending).length
      if (pending) notify('有 ' + pending + ' 张照片的收藏副本待同步，可在收藏文件夹重试。')
      if (opened.warnings?.length) notify(opened.warnings.join('；'), 'error')
      return true
    } catch (error) {
      notify('打开文件夹失败。' + errorMessage(error), 'error')
      return false
    } finally {
      openLock.current = false
      setOpening(false)
    }
  }

  async function removeRecentFolder(folder) {
    if (!api?.removeRecentFolder) return
    positionRequest.current++
    try {
      const folders = await api.removeRecentFolder(folder)
      if (Array.isArray(folders)) setRecentFolders(folders)
    } catch (error) {
      notify('无法移除最近记录。' + errorMessage(error), 'error')
    }
  }

  async function refreshFolder(automatic = false) {
    const source = activePath.current
    if (!source || !api?.refreshFolder || manager || openLock.current || refreshLock.current || workLock.current || undoLock.current) return false
    if (pendingCopies.current.size) {
      if (!automatic) queuedRefresh.current = source
      return false
    }
    queuedRefresh.current = null
    const projection = viewRequest.current
    const stageToken = stageRequest.current
    refreshLock.current = true
    setRefreshing(true)
    try {
      const refreshed = await api.refreshFolder(automatic ? { watched: true } : undefined)
      const scoped = Array.isArray(refreshed?.patches)
      if ((!Array.isArray(refreshed?.photos) && !scoped) || refreshed.path !== source || activePath.current !== source) return false
      const previousView = viewOptionsCurrent.current
      if (projection === viewRequest.current && (!scoped || sameWorkspaceView(refreshed.view, previousView))) {
        const nextView = { ...previousView, ...refreshed.view }
        setWorkspace((state) => {
          if (state.path !== source) return state
          const photos = scoped ? applyPhotoPatches(state.photos, refreshed.patches, nextView) : refreshed.photos
          return projectWorkspaceView(state, photos, previousView, nextView, positions.current)
        })
        if (!scoped && refreshed.view) showView(refreshed.view)
        showRatingState(refreshed)
      } else void changeView({}, true)
      if (refreshed.staging && stageToken === stageRequest.current) showStage(refreshed.staging)
      showCounts(refreshed)
      if (!automatic) notify('目录已刷新。', 'success')
      if (refreshed.warnings?.length) notify(refreshed.warnings.join('；'), 'error')
      return true
    } catch (error) {
      notify('刷新当前目录失败。' + errorMessage(error), 'error')
      return false
    } finally {
      refreshLock.current = false
      setRefreshing(false)
    }
  }

  const refreshCurrent = useRef(refreshFolder)
  useLayoutEffect(() => { refreshCurrent.current = refreshFolder })
  useEffect(() => {
    if (!preferences.watchFolder || !path || manager || !api?.onDirectoryChanged) return undefined
    let timer
    function schedule() {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (path !== activePath.current) return
        if (openLock.current || refreshLock.current || workLock.current || undoLock.current || pendingView.current || pendingCopies.current.size) schedule()
        else void refreshCurrent.current(true)
      }, 300)
    }
    const stop = api.onDirectoryChanged((event) => {
      if (event.path !== path) return
      if (event.warning) notify(event.warning)
      if (!event.warning || event.refresh) schedule()
    })
    schedule()
    return () => { stop?.(); window.clearTimeout(timer) }
  }, [api, path, manager?.kind, preferences.watchFolder])

  function setMode(modeToShow) {
    if (!path || opening || deleting) return
    closeManager()
    setWorkspace((state) => state.mode === modeToShow ? state : {
      ...state, ...EMPTY_REFERENCE, mode: modeToShow, selection: state.selection + Number(modeToShow === 'pair'),
    })
  }

  function pinReference() {
    if (workLock.current || openLock.current || undoLock.current || manager || mode !== 'pair') return
    setWorkspace(pinCurrentReference)
  }

  function promoteCandidate() {
    if (workLock.current || openLock.current || undoLock.current || manager || mode !== 'pair') return
    setWorkspace(promoteReference)
  }

  function activatePane(pane) {
    if (!pinnedPhotoId || activePane === pane || workLock.current || openLock.current || undoLock.current) return
    setWorkspace((state) => !state.pinnedPhotoId ? state : { ...state, activePane: pane })
  }

  function navigate(amount) {
    if (workLock.current || openLock.current || undoLock.current) return
    setWorkspace((state) => {
      const next = candidateIndex(state.photos, state.index, amount, state.pinnedPhotoId)
      return next === state.index ? state : { ...state, index: next, leftFallbackId: null, selection: state.selection + 1 }
    })
  }

  function jumpTo(photoId) {
    if (workLock.current || openLock.current || undoLock.current) return
    setWorkspace((state) => {
      const next = state.photos.findIndex((photo) => photo.id === photoId)
      return next < 0 || next === state.index || state.pinnedPhotoId === photoId ? state : { ...state, index: next, leftFallbackId: null, selection: state.selection + 1 }
    })
  }

  function browseBatch(amount) {
    if (deleting || opening) return
    setWorkspace((state) => stepBatchGroup(state, amount))
  }

  function setBatchSize(size) {
    if ((size !== 4 && size !== 6) || deleting) return
    setWorkspace((state) => state.batch.size === size ? state : {
      ...state, batch: { ...state.batch, size, number: state.batch.scopeKeys ? 1 : state.batch.number,
        start: state.batch.scopeKeys ? Math.max(0, state.photos.findIndex((photo) => photoKey(photo) === state.batch.scopeKeys[0])) : state.batch.start,
        onlyKeys: null, visited: {} },
    })
  }

  function openBurst(cluster) {
    if (!path || openLock.current || workLock.current || undoLock.current || cluster.length < 2) return
    const source = path
    setWorkspace((state) => {
      if (state.path !== source) return state
      const scopeKeys = cluster.map(photoKey)
      const focus = state.photos[state.index]
      const focusIndex = Math.max(0, scopeKeys.indexOf(photoKey(focus)))
      const number = Math.floor(focusIndex / 6) + 1
      const start = Math.max(0, state.photos.findIndex((photo) => photoKey(photo) === scopeKeys[(number - 1) * 6]))
      return { ...state, ...EMPTY_REFERENCE, mode: 'batch', batch: { ...EMPTY_BATCH, number, size: 6, start,
        scopeKeys, focusKey: photoKey(focus), drafts: state.batch.drafts } }
    })
  }

  function leaveBurst() {
    setWorkspace((state) => ({ ...state, batch: { ...EMPTY_BATCH, size: state.batch.size, drafts: state.batch.drafts } }))
  }

  function focusBatch(id) {
    const photo = batchPhotos.find((item) => item.id === id)
    if (!photo || deleting) return
    setWorkspace((state) => ({ ...state, batch: { ...state.batch, focusKey: photoKey(photo) } }))
  }

  function describeBatchUndo() {
    const keys = batch.scopeKeys
    if (!keys) return batchContext(workspace, batchPhotos)
    const scopeId = batchScopes.current.get(keys) ?? crypto.randomUUID()
    batchScopes.current.set(keys, scopeId)
    const registered = submittedBatchScopes.current.get(path) === scopeId
    submittedBatchScopes.current.set(path, scopeId)
    return batchContext(workspace, batchPhotos, { scopeId, ...(!registered && { scopeKeys: keys }) })
  }

  function changeDraft(id, value) {
    if (!api || !path || deleting || openLock.current || refreshLock.current || pendingView.current) return
    const photo = batchPhotos.find((item) => item.id === id)
    if (!photo) return
    if (fileOperationsBlocked()) return star.toggleDraft(photo, value)
    const key = photoKey(photo)
    const previousDraft = batch.drafts[key]
    if (value === 'remove' && previousDraft === 'remove') return
    const next = previousDraft === value ? null : value
    const context = { type: 'draft', batch: describeBatchUndo(), photoId: id, photoKey: key, previous: previousDraft ?? null }
    indicateUndo(value === 'keep' ? '保留勾选' : '待移走标记', photo)
    setWorkspace((state) => ({
      ...state, batch: { ...state.batch, focusKey: key, drafts: { ...state.batch.drafts, [key]: next } },
    }))
    api.recordDraft(context).catch((error) => {
      if (submittedBatchScopes.current.get(path) === context.batch.scopeId) submittedBatchScopes.current.delete(path)
      setWorkspace((state) => state.path !== path || state.batch.drafts[key] !== next ? state : ({
        ...state, batch: { ...state.batch, drafts: { ...state.batch.drafts, [key]: previousDraft ?? null } },
      }))
      notify('保存本组草稿失败。' + errorMessage(error), 'error')
    }).finally(() => refreshUndo(path))
  }

  async function runStarTask(label, task, undoAction = false) {
    const source = activePath.current
    if (!api || !source || manager || pendingView.current || openLock.current || refreshLock.current ||
        workLock.current || undoLock.current || viewOptionsCurrent.current.workspace !== 'stars') return false
    const lock = undoAction ? undoLock : workLock
    lock.current = true
    if (undoAction) setUndoing(true)
    else setWorking(label)
    try {
      return await task(source) !== false
    } catch (error) {
      notify(label + '失败。' + errorMessage(error), 'error')
      return false
    } finally {
      lock.current = false
      if (undoAction) setUndoing(false)
      else setWorking('')
    }
  }

  async function favoriteCurrent(id) {
    if (!api || !canOperate || fileOperationsBlocked() || workLock.current || openLock.current || refreshLock.current) return
    const photo = id ? batchPhotos.find((item) => item.id === id) : target
    if (!photo) return
    if (preferences.commitMode === 'staged' && api.stageChange) {
      await stageOperation({ id: photo.id, action: 'favorite' })
      return
    }
    indicateUndo(photo.favorite ? '取消收藏' : '收藏', photo)
    const started = performance.now()
    try {
      const result = await api.toggleFavorite(photo.id)
      if (activePath.current === path) showCounts(result)
      setWorkspace((state) => state.path === path ? mergePhotos(state, { favorites: [result] }) : state)
      notify(photo.name + (result.favorite ? ' 已收藏' : ' 已取消收藏'), 'success')
      refreshProjection()
    } catch (error) {
      notify('无法更新 ' + photo.name + ' 的收藏。' + errorMessage(error), 'error')
    } finally {
      observeDiskOperation(started)
      void refreshUndo(path)
    }
  }

  async function groupCurrent(shortcut, stay = false) {
    if (!api || !canOperate || fileOperationsBlocked() || workLock.current || openLock.current || refreshLock.current) return
    const folderName = groups.bindings[shortcut]
    if (!folderName) {
      notify('请先在分组栏设置这个快捷键对应的文件夹。')
      return
    }

    function advance() {
      if (stay || !preferences.autoAdvanceAfterGroup) return
      setWorkspace((state) => {
        if (state.path !== path || state.selection !== selection || state.mode !== mode) return state
        if (mode === 'batch') {
          const group = getBatchPhotos(state.photos, state.batch)
          const focus = state.batch.focusKey || photoKey(group[0])
          if (focus !== photoKey(target)) return state
          const currentIndex = group.findIndex((photo) => photo.id === target.id)
          const next = currentIndex >= 0 ? group[currentIndex + 1] : null
          return next ? { ...state, batch: { ...state.batch, focusKey: photoKey(next) } } : stepBatchGroup(state, 1)
        }
        if (state.activePane !== activePane) return state
        const index = candidateIndex(state.photos, state.index, 1, state.pinnedPhotoId)
        return index === state.index ? state : { ...state, index, leftFallbackId: null, activePane: 'right', selection: state.selection + 1 }
      })
    }

    if (preferences.commitMode === 'staged' && api.stageChange) {
      const removing = stageCurrent.current.items.some((item) => item.id === target.id && item.groups?.includes(shortcut))
      if (await stageOperation({ id: target.id, action: 'group', shortcut }) && !removing) advance()
      return
    }

    const key = copyKey(target, groups, shortcut)
    if (pendingCopies.current.has(key)) return
    pendingCopies.current.add(key)
    setCopyResults((results) => ({ ...results, [key]: 'pending' }))
    indicateUndo('归类到「' + folderName + '」', target)
    const started = performance.now()
    try {
      const result = await api.copyToGroup({ id: target.id, shortcut })
      if (activePath.current === path) showCounts(result)
      if (result.status === 'copied') recordedCopies.current.set(result.path, key)
      setCopyResults((results) => ({ ...results, [key]: result.status }))
      setWorkspace((state) => state.path !== path ? state : { ...state, photos: state.photos.map((photo) => {
        if (photo.id !== target.id) return photo
        const grouped = result.grouped ?? [...new Set([...(photo.grouped ?? photo.groupShortcuts ?? []), shortcut])]
        return { ...photo, grouped }
      }) })
      notify(target.name + (result.status === 'exists' ? ' 已在' : ' 已复制到') + '「' + folderName + '」', 'success')
      if (result.status === 'copied' || result.status === 'exists') advance()
      refreshProjection()
    } catch (error) {
      setCopyResults((results) => ({ ...results, [key]: 'failed' }))
      notify('无法将 ' + target.name + ' 复制到「' + folderName + '」。' + errorMessage(error), 'error')
    } finally {
      pendingCopies.current.delete(key)
      if (!pendingCopies.current.size && queuedRefresh.current) {
        if (activePath.current === queuedRefresh.current) void refreshCurrent.current()
        queuedRefresh.current = null
      }
      observeDiskOperation(started)
      void refreshUndo(path)
    }
  }

  async function exclusive(label, action) {
    if (!api || !path || workLock.current || openLock.current || refreshLock.current || undoLock.current) return false
    workLock.current = true
    setWorking(label)
    try {
      await action()
      return true
    } catch (error) {
      notify(label + '失败。' + errorMessage(error), 'error')
      return false
    } finally {
      workLock.current = false
      setWorking('')
      void refreshUndo(path)
    }
  }

  async function deleteCurrent(left = false) {
    if (fileOperationsBlocked() || mode !== 'pair' || manager || opening || refreshing || deleting) return
    if (left ? !previous || readyReference !== previous.id : !canOperate) return
    const photo = left ? previous : target
    if (preferences.commitMode === 'staged' && api.stageChange) {
      const wasMarked = stageCurrent.current.items.some((item) => item.id === photo.id && item.markedDelete)
      const pending = stageOperation({ id: photo.id, action: 'delete' })
      if (!wasMarked && !left && photo.id === current?.id) navigate(1)
      await pending
      return
    }
    await exclusive('移入最近删除', async () => {
      indicateUndo('删除', photo)
      const started = performance.now()
      const result = await api.deletePhoto(photo.id)
      const { id, warning } = result
      showCounts(result)
      observeDiskOperation(started)
      setWorkspace((state) => {
        if (state.path !== path) return state
        const next = mergePhotos(state, { removed: [id] })
        if (!left || next.pinnedPhotoId || next.index !== 0) return next
        return { ...next, leftFallbackId: next.photos[1]?.id ?? null }
      })
      notify(photo.name + ' 已移入最近删除', 'success')
      if (warning) notify(warning, 'error')
      refreshProjection()
    })
  }

  async function commit(action, onlyId) {
    if (fileOperationsBlocked()) return action === 'move' ? star.controls.confirmStarBatch(onlyId) : undefined
    if (mode !== 'batch' || manager || opening || refreshing || deleting || workLock.current) return
    const keepIds = batchPhotos.filter((photo) => onlyId ? photo.id === onlyId : batch.drafts[photoKey(photo)] === 'keep').map((photo) => photo.id)
    if (!keepIds.length) return
    const ids = batchPhotos.map((photo) => photo.id)
    if (preferences.commitMode === 'staged' && api.stageChange) {
      if (await stageOperation({ ids, keepIds, action: 'batch', batchAction: action }) && action === 'move' &&
          view.current.path === path && view.current.mode === mode && view.current.batch.start === batch.start) browseBatch(1)
      return
    }
    const groupNames = new Map(batchPhotos.map((photo) => [photo.id, photo.name]))
    const keep = new Set(keepIds)
    const context = action === 'move' ? { type: 'batch', batch: describeBatchUndo(), drafts: batchDraftContext(batch, batchPhotos) } : null
    const nextPhoto = batch.scopeKeys ? nextScope?.photos[0] : photos[batchEnd + 1]

    await exclusive(action === 'move' ? '处理本组' : '收藏所选', async () => {
      const total = action === 'move' ? ids.filter((id) => !keep.has(id)).length : keepIds.length
      setProgress({ done: 0, total })
      indicateUndo(action === 'move' ? '确认本组' : '收藏所选')
      try {
        const result = await api.commitBatch({ ids, keepIds, action, context })
        showCounts(result)
        const { moved = [], favorited = [], failed = [], warnings = [] } = result
        const movedSet = new Set(moved)
        const favorites = favorited.map((id) => ({ id, favorite: true }))
        setWorkspace((state) => {
          if (state.path !== path) return state
          const updated = mergePhotos(state, { removed: moved, favorites })
          if (action === 'favorite') return updated
          const remainingDrafts = { ...state.batch.drafts }
          const initialGroupKeys = batchPhotos.map(photoKey)
          if (failed.length) {
            for (const photo of batchPhotos) if (movedSet.has(photo.id)) delete remainingDrafts[photoKey(photo)]
            if (onlyId) for (const photo of batchPhotos) {
              if (!movedSet.has(photo.id)) remainingDrafts[photoKey(photo)] = keep.has(photo.id) ? 'keep' : 'remove'
            }
            return { ...updated, batch: { ...updated.batch, drafts: remainingDrafts,
              onlyKeys: initialGroupKeys.filter((key) => updated.photos.some((photo) => photoKey(photo) === key)) } }
          }
          for (const key of initialGroupKeys) delete remainingDrafts[key]
          const nextIndex = updated.photos.findIndex((photo) => photoKey(photo) === photoKey(nextPhoto))
          const retainedKeys = batchPhotos.filter((photo) => !movedSet.has(photo.id)).map(photoKey)
          return { ...updated, batch: {
            ...updated.batch, drafts: remainingDrafts, onlyKeys: nextIndex < 0 ? retainedKeys : null,
            visited: { ...state.batch.visited, [state.batch.number]: retainedKeys },
            start: nextIndex >= 0 ? nextIndex : updated.batch.start,
            number: nextIndex >= 0 ? nextScope?.number ?? state.batch.number + 1 : state.batch.number,
            focusKey: nextIndex >= 0 ? photoKey(updated.photos[nextIndex]) : updated.batch.focusKey,
          } }
        })
        const changed = action === 'move' ? moved : favorited
        if (changed.length) notify((action === 'move' ? '已移入最近删除：' : '已收藏：') + changed.map((id) => groupNames.get(id) || id).join('、'), 'success')
        else if (action === 'move' && !failed.length) notify('本组照片已保留。', 'success')
        if (failed.length) notify('以下照片处理失败：' + describeFailures(failed), 'error')
        if (warnings.length) notify(warnings.join('；'), 'error')
        refreshProjection()
      } catch (error) {
        if (submittedBatchScopes.current.get(path) === context?.batch.scopeId) submittedBatchScopes.current.delete(path)
        throw error
      } finally {
        setProgress(null)
      }
    })
  }

  async function undoLast() {
    if (fileOperationsBlocked()) return star.undoRating()
    const undoStage = preferences.commitMode === 'staged' && stageCurrent.current.canUndo && api?.undoStaging
    if (!api || !path || (!undo && !undoStage) || undoLock.current || openLock.current || refreshLock.current) return
    undoLock.current = true
    setUndoing(true)
    try {
      if (undoStage) {
        stageRequest.current++
        showStage(await api.undoStaging())
        return
      }
      const result = await api.undo()
      showCounts(result)
      const { context, kind } = result
      const changes = { restored: result.restored ?? [], removed: result.removed ?? [], favorites: result.favorites ?? [] }
      let batchUndo = context?.batch
      if (batchUndo?.scopeKeys) {
        const scope = view.current.batch.scopeKeys
        if (scope && batchScopes.current.get(scope) === batchUndo.scopeId) batchUndo = { ...batchUndo, scopeKeys: scope }
        else batchScopes.current.set(batchUndo.scopeKeys, batchUndo.scopeId)
      }
      setWorkspace((state) => {
        if (state.path !== path) return state
        const next = mergePhotos(state, changes, kind === 'delete' || kind === 'move' ? changes.restored[0] : undefined)
        if (kind === 'draft' && batchUndo) {
          const positioned = positionBatch(next, batchUndo)
          return { ...next, batch: { ...positioned, drafts: { ...state.batch.drafts, [context.photoKey]: context.previous } } }
        }
        if (context?.type === 'batch' && batchUndo && changes.restored.length) {
          const positioned = positionBatch(next, batchUndo, result.restoredKeys)
          const drafts = restoreBatchDrafts(state.batch.drafts, context.drafts ?? {}, result.restoredKeys)
          return { ...next, mode: 'batch', batch: { ...positioned, drafts } }
        }
        return next
      })
      if (kind === 'copy' && context?.shortcut) {
        const recorded = recordedCopies.current.get(context.path)
        if (recorded && !result.failed?.length) {
          recordedCopies.current.delete(context.path)
          setCopyResults((results) => Object.fromEntries(Object.entries(results).filter(([key]) => key !== recorded)))
        }
        if (!result.failed?.length && context.sourcePath) {
          setWorkspace((state) => state.path !== path ? state : { ...state, photos: state.photos.map((photo) =>
            photo.path === context.sourcePath ? { ...photo, grouped: (photo.grouped ?? photo.groupShortcuts ?? [])
              .filter((shortcut) => shortcut !== context.shortcut) } : photo) })
        }
      }
      if (kind === 'batch' && changes.restored.length) closeManager()
      else if (manager?.kind) await openManager(manager.kind, path)
      if (result.failed?.length) notify('撤销有冲突：' + describeFailures(result.failed), 'error')
      else if (kind) notify(result.label ? '已撤销：' + result.label : '已撤销上一步。', 'success')
      else if (result.message || result.label) notify(result.message || result.label)
      refreshProjection()
    } catch (error) {
      notify('无法撤销。' + errorMessage(error), 'error')
    } finally {
      undoLock.current = false
      setUndoing(false)
      void refreshUndo(path)
    }
  }

  async function saveShortcuts(values) {
    const saved = await api.saveShortcuts(values)
    setShortcuts({ ...defaults, ...saved })
    return saved
  }

  async function saveGroups(values) {
    const saved = await api.saveGroups(values)
    setWorkspace((state) => ({ ...state, groups: saved }))
    return saved
  }

  async function savePreferences(patch) {
    if (!api?.savePreferences) throw new Error('请在桌面应用中修改偏好。')
    const rescans = ['pairRawWithJpg', 'includeSubdirectories'].some((key) => Object.hasOwn(patch, key) && patch[key] !== preferences[key])
    if (rescans && stageCurrent.current.items.length) {
      throw new Error('请先提交或清空当前目录的暂存项。')
    }
    const updated = await api.savePreferences(patch)
    setPreferences({ ...DEFAULT_PREFERENCES, ...updated })
    if (rescans && path) await open(() => api.reopenFolder(path), 'refresh')
    else if (path && updated.hideProcessed !== preferences.hideProcessed) await changeView({}, true)
    return updated
  }

  function toggleStaging() {
    if (fileOperationsBlocked()) return
    const commitMode = preferences.commitMode === 'staged' ? 'immediate' : 'staged'
    void savePreferences({ commitMode }).catch((error) => notify(errorMessage(error), 'error'))
  }

  async function exportXmp() {
    if (!api?.exportXmp || !path) return
    await exclusive('导出 XMP', async () => {
      const result = await api.exportXmp()
      const done = result.written?.length ?? result.written ?? result.exported?.length ?? result.exported ?? 0
      notify(`已写入 ${done} 份 XMP 标记。`, done ? 'success' : 'info')
      if (result.failed?.length) notify(describeFailures(result.failed), 'error')
    })
  }

  const stageUndo = preferences.commitMode === 'staged' && stage.canUndo
  const displayedUndo = star.controls.starMode ? null : stageUndo ? { label: '撤销上一次暂存操作', pending: false } : undo

  return {
    path, photos, current, previous, target, groups, index, selection, mode, batch, batchPhotos, batchFocus, progress,
    pinnedPhotoId, activePane, leftFallbackId, pinReference, promoteCandidate, activatePane, preferences, viewOptions, stage, stageBusy,
    ...star.controls,
    batchDrafts: Object.fromEntries(batchPhotos.map((photo) => [photo.id, batch.drafts[photoKey(photo)]])),
    nextBatchPhotos: batch.scopeKeys ? nextScope?.photos ?? [] : batchEnd < 0 ? [] : photos.slice(batchEnd + 1, batchEnd + 1 + batch.size),
    canPreviousBatch: batch.scopeKeys ? Boolean(previousScope) : batchStart > 0,
    canNextBatch: batch.scopeKeys ? Boolean(nextScope) : batchEnd >= 0 && batchEnd + 1 < photos.length,
    canNavigatePrevious: candidateIndex(photos, index, -1, pinnedPhotoId) !== index,
    canNavigateNext: candidateIndex(photos, index, 1, pinnedPhotoId) !== index,
    opening, refreshing, deleting, working, captureSort, undo: displayedUndo, undoing, manager, canOperate, notices, dismissNotice, shortcuts,
    isStarRatingBusy: () => workLock.current || undoLock.current,
    recentFolders, counts, progressIndex, refreshFolder, removeRecentFolder,
    hasBackFolder: history.length > 0, setMode, navigate, jumpTo,
    openSource: () => open(() => api.chooseFolder(), 'choose'),
    openRecentFolder: (folder) => open(() => api.openRecentFolder(folder), 'choose'),
    openDropped: (file) => open(() => api.openDropped(file), 'choose'),
    openGroup: (shortcut) => open(() => api.openGroup(shortcut), 'group', 'batch'),
    backFolder: () => open(() => api.reopenFolder(history.at(-1)), 'return'),
    browseBatch, setBatchSize, focusBatch, changeDraft, commit, openBurst, leaveBurst,
    favoriteCurrent, groupCurrent, deleteCurrent, undoLast,
    restore: (ids) => fileOperationsBlocked() ? undefined : restore(ids),
    clearRecent: () => fileOperationsBlocked() ? undefined : clearRecent(),
    showPhotoContextMenu: async (photo) => {
      if (!photo || fileOperationsBlocked() || !api?.showPhotoContextMenu) return
      try { await api.showPhotoContextMenu(photo.id) }
      catch (error) { notify('无法打开照片菜单。' + errorMessage(error), 'error') }
    },
    openManager: (kind) => fileOperationsBlocked() ? undefined : openManager(kind), closeManager,
    syncFavorites, openFavoritesFolder,
    saveShortcuts, saveGroups, chooseOutputFolder: () => api.chooseOutputFolder(),
    markPreviewReady, markReferenceReady, changeView, savePreferences, toggleStaging, commitStaged, recoverStage, exportXmp,
    canExportXmp: typeof api?.exportXmp === 'function',
    toast: notify,
    getCopyStatus: (shortcut) => {
      if (!target) return undefined
      if (stage.items.some((item) => item.id === target.id && item.groups?.includes(shortcut))) return 'staged'
      return copyResults[copyKey(target, groups, shortcut)] ?? ((target.grouped ?? target.groupShortcuts)?.includes(shortcut) ? 'exists' : undefined)
    },
  }
}
