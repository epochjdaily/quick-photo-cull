import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DEFAULT_GROUP_ORDER } from '../shared/shortcuts.js'
import { EMPTY_BATCH, getBatchPhotos, mergePhotos, photoKey, rememberPosition, reopenPosition } from './workspace-position.js'

const EMPTY_GROUPS = { outputRoot: '', bindings: {}, order: DEFAULT_GROUP_ORDER }
const EMPTY_WORKSPACE = { path: null, photos: [], index: 0, selection: 0, groups: EMPTY_GROUPS, mode: 'pair', batch: EMPTY_BATCH }

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') || '请重试。'
}

function copyKey(photo, groups, shortcut) {
  return JSON.stringify([photoKey(photo), groups.outputRoot, shortcut, groups.bindings[shortcut]])
}

function describeFailures(failures) {
  return failures.map((item) => [item.name || item.id, item.error || item.reason, item.path].filter(Boolean).join(' · ')).join('；')
}

function batchContext(state) {
  const { batch, photos } = state
  return { ...batch, startKey: photoKey(photos[batch.start]) }
}

function positionBatch(state, context) {
  const { startKey, start, ...values } = context
  const exact = state.photos.findIndex((photo) => photoKey(photo) === startKey)
  return { ...state.batch, ...values, start: exact < 0 ? Math.min(start, Math.max(0, state.photos.length - 1)) : exact }
}

export function useWorkspace(api, defaults) {
  const [workspace, setWorkspace] = useState(EMPTY_WORKSPACE)
  const [shortcuts, setShortcuts] = useState(defaults)
  const [opening, setOpening] = useState(false)
  const [working, setWorking] = useState('')
  const [undoing, setUndoing] = useState(false)
  const [undo, setUndo] = useState(null)
  const [ready, setReady] = useState(null)
  const [copyResults, setCopyResults] = useState({})
  const [notices, setNotices] = useState([])
  const [history, setHistory] = useState([])
  const [manager, setManager] = useState(null)
  const [progress, setProgress] = useState(null)
  const view = useRef(workspace)
  const activePath = useRef(null)
  const positions = useRef(new Map())
  const openLock = useRef(false)
  const workLock = useRef(false)
  const undoLock = useRef(false)
  const pendingCopies = useRef(new Set())
  const recordedCopies = useRef(new Map())
  const managerRequest = useRef(0)
  const undoRequest = useRef(0)
  const noticeSequence = useRef(0)
  const timers = useRef(new Map())

  useLayoutEffect(() => { view.current = workspace }, [workspace])
  useEffect(() => api?.onBatchProgress?.(setProgress), [api])
  const { path, photos, index, groups, selection, mode, batch } = workspace
  const current = photos[index] ?? null
  const previous = index > 0 ? photos[index - 1] : null
  const batchPhotos = getBatchPhotos(photos, batch)
  const batchFocus = batchPhotos.find((photo) => photoKey(photo) === batch.focusKey) ?? batchPhotos[0] ?? null
  const batchStart = photos.findIndex((photo) => photo.id === batchPhotos[0]?.id)
  const batchEnd = photos.findIndex((photo) => photo.id === batchPhotos.at(-1)?.id)
  const target = mode === 'batch' ? batchFocus : current
  const deleting = Boolean(working) || undoing
  const readyPair = ready?.id === current?.id && ready?.selection === selection
  const canOperate = Boolean(target && (mode === 'batch' || readyPair) && !opening && !deleting)
  const markPreviewReady = useCallback((id) => {
    setReady((status) => status?.selection > selection ? status : { id, selection })
  }, [selection])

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
    return () => { active = false }
  }, [api, defaults])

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

  function closeManager() {
    managerRequest.current++
    setManager(null)
  }

  async function openManager(kind, source = activePath.current, retry = false) {
    if (!api || !source) return
    const request = ++managerRequest.current
    setReady(null)
    setManager((state) => ({
      kind, sourcePath: source, loading: true,
      entries: state?.kind === kind && state.sourcePath === source ? state.entries : [],
      folderPath: state?.kind === kind && state.sourcePath === source ? state.folderPath : null,
    }))
    try {
      const entries = kind === 'recent' ? await api.listRecent() : await api.listFavorites({ retry })
      if (request !== managerRequest.current || activePath.current !== source) return
      setManager({
        kind, sourcePath: source, loading: false, folderPath: entries.path, entries: entries.entries ?? [],
        pendingCount: entries.pending?.length ?? 0, exists: entries.exists,
      })
      if (retry) {
        const synchronized = new Set(entries.entries?.filter((entry) => entry.available !== false).map((entry) => entry.originalPath))
        setWorkspace((state) => state.path === source ? { ...state, photos: state.photos.map((photo) => synchronized.has(photo.path)
          ? { ...photo, favorite: true, favoritePending: false } : photo) } : state)
      }
      if (entries.warnings?.length) notify(entries.warnings.join('；'), 'error')
    } catch (error) {
      if (request === managerRequest.current && activePath.current === source) {
        setManager((state) => ({ ...state, loading: false, error: errorMessage(error) }))
      }
    }
  }

  async function open(getSnapshot, origin, forceMode) {
    if (openLock.current || workLock.current || undoLock.current) return false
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
      const { path: openedPath, photos: openedPhotos } = opened
      if (before.path) positions.current.set(before.path, rememberPosition(before))
      if (origin === 'group' && before.path && before.path !== openedPath) setHistory((stack) => [...stack, before.path])
      if (origin === 'choose') setHistory([])
      if (origin === 'return') setHistory((stack) => stack.slice(0, -1))

      const position = reopenPosition(openedPhotos, positions.current.get(openedPath), forceMode)
      activePath.current = openedPath
      setWorkspace((state) => ({
        ...position, path: openedPath, photos: openedPhotos, groups: opened.groups ?? EMPTY_GROUPS,
        selection: state.selection + 1,
      }))
      if (opened.shortcuts) setShortcuts({ ...defaults, ...opened.shortcuts })
      undoRequest.current++
      setUndo(opened.undo ?? null)
      if (opened.managedView) await openManager(opened.managedView, openedPath)
      else closeManager()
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

  function setMode(modeToShow) {
    if (!path || opening || deleting) return
    closeManager()
    setWorkspace((state) => state.mode === modeToShow ? state : {
      ...state, mode: modeToShow, selection: state.selection + Number(modeToShow === 'pair'),
    })
  }

  function navigate(amount) {
    if (workLock.current || openLock.current || undoLock.current) return
    setWorkspace((state) => {
      const next = Math.max(0, Math.min(state.photos.length - 1, state.index + amount))
      return next === state.index ? state : { ...state, index: next, selection: state.selection + 1 }
    })
  }

  function jumpTo(photoId) {
    if (workLock.current || openLock.current || undoLock.current) return
    setWorkspace((state) => {
      const next = state.photos.findIndex((photo) => photo.id === photoId)
      return next < 0 || next === state.index ? state : { ...state, index: next, selection: state.selection + 1 }
    })
  }

  function browseBatch(amount) {
    if (deleting || opening) return
    const number = Math.max(1, batch.number + amount)
    const saved = batch.visited[number]
    const firstSaved = saved ? photos.findIndex((photo) => saved.includes(photoKey(photo))) : -1
    const next = firstSaved >= 0 ? firstSaved : amount > 0 ? batchEnd + 1 : Math.max(0, batch.start - batch.size)
    if (!photos[next] || next === batch.start) return
    setWorkspace((state) => ({
      ...state, batch: { ...state.batch, start: next, number,
        focusKey: photoKey(state.photos[next]), onlyKeys: firstSaved >= 0 ? saved : null,
        visited: { ...state.batch.visited, [state.batch.number]: batchPhotos.map(photoKey) } },
    }))
  }

  function setBatchSize(size) {
    if ((size !== 4 && size !== 6) || deleting) return
    setWorkspace((state) => state.batch.size === size ? state : {
      ...state, batch: { ...state.batch, size, onlyKeys: null, visited: {} },
    })
  }

  function focusBatch(id) {
    const photo = batchPhotos.find((item) => item.id === id)
    if (!photo || deleting) return
    setWorkspace((state) => ({ ...state, batch: { ...state.batch, focusKey: photoKey(photo) } }))
  }

  function changeDraft(id, value) {
    if (!api || !path || deleting) return
    const photo = batchPhotos.find((item) => item.id === id)
    if (!photo) return
    const key = photoKey(photo)
    const previousDraft = batch.drafts[key]
    if (value === 'remove' && previousDraft === 'remove') return
    const next = previousDraft === value ? null : value
    const context = { type: 'draft', batch: batchContext(workspace), photoKey: key, previous: previousDraft ?? null }
    indicateUndo(value === 'keep' ? '保留勾选' : '待移走标记', photo)
    setWorkspace((state) => ({
      ...state, batch: { ...state.batch, focusKey: key, drafts: { ...state.batch.drafts, [key]: next } },
    }))
    api.recordDraft(context).catch((error) => {
      setWorkspace((state) => state.path !== path || state.batch.drafts[key] !== next ? state : ({
        ...state, batch: { ...state.batch, drafts: { ...state.batch.drafts, [key]: previousDraft ?? null } },
      }))
      notify('保存本组草稿失败。' + errorMessage(error), 'error')
    }).finally(() => refreshUndo(path))
  }

  async function favoriteCurrent(id) {
    if (!api || !canOperate || workLock.current || openLock.current) return
    const photo = id ? batchPhotos.find((item) => item.id === id) : target
    if (!photo) return
    indicateUndo(photo.favorite ? '取消收藏' : '收藏', photo)
    try {
      const result = await api.toggleFavorite(photo.id)
      setWorkspace((state) => state.path === path ? mergePhotos(state, { favorites: [result] }) : state)
      notify(photo.name + (result.favorite ? ' 已收藏' : ' 已取消收藏'), 'success')
    } catch (error) {
      notify('无法更新 ' + photo.name + ' 的收藏。' + errorMessage(error), 'error')
    } finally {
      void refreshUndo(path)
    }
  }

  async function groupCurrent(shortcut) {
    if (!api || !canOperate || workLock.current || openLock.current) return
    const folderName = groups.bindings[shortcut]
    if (!folderName) {
      notify('请先在分组栏设置这个快捷键对应的文件夹。')
      return
    }

    const key = copyKey(target, groups, shortcut)
    if (pendingCopies.current.has(key)) return
    pendingCopies.current.add(key)
    setCopyResults((results) => ({ ...results, [key]: 'pending' }))
    indicateUndo('归类到「' + folderName + '」', target)
    try {
      const result = await api.copyToGroup({ id: target.id, shortcut })
      if (result.status === 'copied') recordedCopies.current.set(result.path, key)
      setCopyResults((results) => ({ ...results, [key]: result.status }))
      notify(target.name + (result.status === 'exists' ? ' 已在' : ' 已复制到') + '「' + folderName + '」', 'success')
    } catch (error) {
      setCopyResults((results) => ({ ...results, [key]: 'failed' }))
      notify('无法将 ' + target.name + ' 复制到「' + folderName + '」。' + errorMessage(error), 'error')
    } finally {
      pendingCopies.current.delete(key)
      void refreshUndo(path)
    }
  }

  async function exclusive(label, action) {
    if (!api || !path || workLock.current || openLock.current || undoLock.current) return false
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

  async function deleteCurrent() {
    if (!canOperate || mode !== 'pair') return
    await exclusive('移入最近删除', async () => {
      indicateUndo('删除', current)
      const { id, warning } = await api.deletePhoto(current.id)
      setWorkspace((state) => state.path === path ? mergePhotos(state, { removed: [id] }) : state)
      notify(current.name + ' 已移入最近删除', 'success')
      if (warning) notify(warning, 'error')
    })
  }

  async function commit(action) {
    const keepIds = batchPhotos.filter((photo) => batch.drafts[photoKey(photo)] === 'keep').map((photo) => photo.id)
    if (!keepIds.length) return
    const ids = batchPhotos.map((photo) => photo.id)
    const groupNames = new Map(batchPhotos.map((photo) => [photo.id, photo.name]))
    const keep = new Set(keepIds)
    const context = { type: 'batch', batch: batchContext(workspace) }
    const nextPhoto = photos[batchEnd + 1]

    await exclusive(action === 'move' ? '处理本组' : '收藏所选', async () => {
      const total = action === 'move' ? ids.filter((id) => !keep.has(id)).length : keepIds.length
      setProgress({ done: 0, total })
      indicateUndo(action === 'move' ? '确认本组' : '收藏所选')
      try {
        const result = await api.commitBatch({ ids, keepIds, action, context })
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
            number: state.batch.number + Number(nextIndex >= 0),
            focusKey: nextIndex >= 0 ? photoKey(updated.photos[nextIndex]) : updated.batch.focusKey,
          } }
        })
        const changed = action === 'move' ? moved : favorited
        if (changed.length) notify((action === 'move' ? '已移入最近删除：' : '已收藏：') + changed.map((id) => groupNames.get(id) || id).join('、'), 'success')
        else if (action === 'move' && !failed.length) notify('本组照片已保留。', 'success')
        if (failed.length) notify('以下照片处理失败：' + describeFailures(failed), 'error')
        if (warnings.length) notify(warnings.join('；'), 'error')
      } finally {
        setProgress(null)
      }
    })
  }

  async function restore(ids) {
    await exclusive('恢复照片', async () => {
      indicateUndo('恢复照片')
      const result = await api.restoreRecent({ ids })
      const restored = result.restored ?? []
      setWorkspace((state) => state.path === path ? mergePhotos(state, { restored: restored.map((entry) => entry.photo).filter(Boolean) }) : state)
      if (restored.length) notify('已恢复：' + restored.map((entry) => entry.name || entry.photo?.name).join('、'), 'success')
      if (result.failed?.length) notify('部分照片未恢复：' + describeFailures(result.failed), 'error')
      await openManager('recent', path)
    })
  }

  async function clearRecent() {
    await exclusive('清空最近删除', async () => {
      const result = await api.clearRecent()
      const retained = Array.isArray(result.retained) ? result.retained.length : Number(result.retained ?? 0)
      const cleared = Array.isArray(result.cleared) ? result.cleared.length : Number(result.cleared ?? 0)
      notify('已回收 ' + cleared + ' 张照片' + (retained ? '，目录中保留 ' + retained + ' 个文件或项目。' : '。'), 'success')
      if (result.failed?.length) notify('部分照片未回收：' + describeFailures(result.failed), 'error')
      await openManager('recent', path)
    })
  }

  async function undoLast() {
    if (!api || !path || !undo || undoLock.current || openLock.current) return
    undoLock.current = true
    setUndoing(true)
    try {
      const result = await api.undo()
      const { context, kind } = result
      const changes = { restored: result.restored ?? [], removed: result.removed ?? [], favorites: result.favorites ?? [] }
      setWorkspace((state) => {
        if (state.path !== path) return state
        const next = mergePhotos(state, changes, kind === 'delete' || kind === 'move' ? changes.restored[0] : undefined)
        if (kind === 'draft' && context?.batch) {
          const positioned = positionBatch(next, context.batch)
          return { ...next, batch: { ...positioned, drafts: { ...state.batch.drafts, [context.photoKey]: context.previous } } }
        }
        if (context?.type === 'batch' && context.batch && changes.restored.length) {
          return { ...next, mode: 'batch', batch: positionBatch(next, context.batch) }
        }
        return next
      })
      if (kind === 'copy' && context?.shortcut) {
        const recorded = recordedCopies.current.get(context.path)
        if (recorded && !result.failed?.length) {
          recordedCopies.current.delete(context.path)
          setCopyResults((results) => Object.fromEntries(Object.entries(results).filter(([key]) => key !== recorded)))
        }
      }
      if (kind === 'batch' && changes.restored.length) closeManager()
      else if (manager?.kind) await openManager(manager.kind, path)
      if (result.failed?.length) notify('撤销有冲突：' + describeFailures(result.failed), 'error')
      else if (kind) notify(result.label ? '已撤销：' + result.label : '已撤销上一步。', 'success')
      else if (result.message || result.label) notify(result.message || result.label)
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

  return {
    path, photos, current, previous, target, groups, index, selection, mode, batch, batchPhotos, batchFocus, progress,
    batchDrafts: Object.fromEntries(batchPhotos.map((photo) => [photo.id, batch.drafts[photoKey(photo)]])),
    nextBatchPhotos: batchEnd < 0 ? [] : photos.slice(batchEnd + 1, batchEnd + 1 + batch.size),
    canPreviousBatch: batchStart > 0, canNextBatch: batchEnd >= 0 && batchEnd + 1 < photos.length,
    opening, deleting, working, undo, undoing, manager, canOperate, notices, dismissNotice, shortcuts,
    hasBackFolder: history.length > 0, setMode, navigate, jumpTo,
    openSource: () => open(() => api.chooseFolder(), 'choose'),
    openGroup: (shortcut) => open(() => api.openGroup(shortcut), 'group', 'batch'),
    backFolder: () => open(() => api.reopenFolder(history.at(-1)), 'return'),
    browseBatch, setBatchSize, focusBatch, changeDraft, commit,
    favoriteCurrent, groupCurrent, deleteCurrent, undoLast, restore, clearRecent,
    openManager: (kind) => openManager(kind), closeManager,
    syncFavorites: () => openManager('favorites', path, true),
    openFavoritesFolder: async () => {
      try { await api.openManagedDirectory('favorites') }
      catch (error) { notify('无法打开收藏文件夹。' + errorMessage(error), 'error') }
    },
    saveShortcuts, saveGroups, chooseOutputFolder: () => api.chooseOutputFolder(),
    markPreviewReady,
    getCopyStatus: (shortcut) => target ? copyResults[copyKey(target, groups, shortcut)] : undefined,
  }
}
