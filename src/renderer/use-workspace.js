import { useCallback, useEffect, useRef, useState } from 'react'

const EMPTY_GROUPS = { outputRoot: '', bindings: {} }
const EMPTY_WORKSPACE = { path: null, photos: [], index: 0, selection: 0, groups: EMPTY_GROUPS }

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') || '请重试。'
}

function copyKey(photoId, groups, digit) {
  return JSON.stringify([photoId, groups.outputRoot, digit, groups.bindings[digit]])
}

export function useWorkspace(api, defaults) {
  const [workspace, setWorkspace] = useState(EMPTY_WORKSPACE)
  const [shortcuts, setShortcuts] = useState(defaults)
  const [opening, setOpening] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [ready, setReady] = useState(null)
  const [copyResults, setCopyResults] = useState({})
  const [notices, setNotices] = useState([])
  const openLock = useRef(false)
  const deleteLock = useRef(false)
  const pendingCopies = useRef(new Map())
  const pendingFavorites = useRef(new Map())
  const noticeSequence = useRef(0)
  const timers = useRef(new Map())

  const { path, photos, index, groups, selection } = workspace
  const current = photos[index] ?? null
  const previous = index > 0 ? photos[index - 1] : null
  const canOperate = Boolean(current && ready?.id === current.id && ready.selection === selection && !opening && !deleting)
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
    timers.current.set(id, window.setTimeout(() => dismissNotice(id), tone === 'error' ? 7800 : 4100))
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
      if (active) setShortcuts(saved)
    }).catch(() => {
      if (active) notify('读取快捷键设置失败，已使用默认键位。', 'error')
    })
    return () => { active = false }
  }, [api])

  async function openSource() {
    if (openLock.current || deleteLock.current) return false
    if (!api) {
      notify('请在桌面应用中打开本地文件夹。', 'error')
      return false
    }

    openLock.current = true
    setOpening(true)
    try {
      const opened = await api.chooseFolder()
      if (!opened) return false
      setWorkspace((state) => ({ path: opened.path, photos: opened.photos, index: 0, groups: opened.groups, selection: state.selection + 1 }))
      if (opened.shortcuts) setShortcuts(opened.shortcuts)
      return true
    } catch (error) {
      notify(`打开文件夹失败。${errorMessage(error)}`, 'error')
      return false
    } finally {
      openLock.current = false
      setOpening(false)
    }
  }

  function navigate(amount) {
    if (deleteLock.current || openLock.current) return
    setWorkspace((state) => {
      const target = Math.max(0, Math.min(state.photos.length - 1, state.index + amount))
      return target === state.index ? state : { ...state, index: target, selection: state.selection + 1 }
    })
  }

  function jumpTo(photoId) {
    if (deleteLock.current || openLock.current) return
    setWorkspace((state) => {
      const target = state.photos.findIndex((photo) => photo.id === photoId)
      return target < 0 || target === state.index ? state : { ...state, index: target, selection: state.selection + 1 }
    })
  }

  function favoriteCurrent() {
    if (!api || !canOperate || deleteLock.current || openLock.current) return
    const target = current
    const previousJob = pendingFavorites.current.get(target.id)
    const job = (previousJob ?? Promise.resolve()).then(async () => {
      try {
        const result = await api.toggleFavorite(target.id)
        setWorkspace((state) => ({
          ...state,
          photos: state.photos.map((photo) => photo.id === result.id ? { ...photo, favorite: result.favorite } : photo),
        }))
      } catch (error) {
        notify(`无法更新 ${target.name} 的收藏。${errorMessage(error)}`, 'error')
      }
    }).finally(() => {
      if (pendingFavorites.current.get(target.id) === job) pendingFavorites.current.delete(target.id)
    })
    pendingFavorites.current.set(target.id, job)
  }

  function groupCurrent(digit) {
    if (!api || !canOperate || deleteLock.current || openLock.current) return
    const folderName = groups.bindings[digit]
    if (!folderName) {
      notify(`数字 ${digit} 尚未绑定文件夹，可在左侧分组中设置。`, 'info')
      return
    }

    const target = current
    const key = copyKey(target.id, groups, digit)
    if (pendingCopies.current.has(key)) return
    setCopyResults((results) => ({ ...results, [key]: 'pending' }))

    const promise = Promise.resolve().then(async () => {
      try {
        const result = await api.copyToGroup({ id: target.id, digit })
        setCopyResults((results) => ({ ...results, [key]: result.status }))
        notify(`${target.name} ${result.status === 'exists' ? '已在' : '已复制到'}「${folderName}」`, 'success')
      } catch (error) {
        setCopyResults((results) => ({ ...results, [key]: 'failed' }))
        notify(`无法将 ${target.name} 复制到「${folderName}」。${errorMessage(error)}`, 'error')
      } finally {
        pendingCopies.current.delete(key)
      }
    })
    pendingCopies.current.set(key, { photoId: target.id, promise })
  }

  async function deleteCurrent() {
    if (!api || !canOperate || deleteLock.current || openLock.current) return
    const target = current
    deleteLock.current = true
    setDeleting(true)
    try {
      const workingCopies = [...pendingCopies.current.values()]
        .filter((job) => job.photoId === target.id)
        .map((job) => job.promise)
      const workingFavorite = pendingFavorites.current.get(target.id)
      if (workingFavorite) workingCopies.push(workingFavorite)
      await Promise.allSettled(workingCopies)
      const { id } = await api.deletePhoto(target.id)
      setWorkspace((state) => {
        const remaining = state.photos.filter((photo) => photo.id !== id)
        return { ...state, photos: remaining, index: Math.max(0, Math.min(state.index, remaining.length - 1)), selection: state.selection + 1 }
      })
      notify(`${target.name} 已移入系统回收站`, 'success')
    } catch (error) {
      notify(`无法删除 ${target.name}。${errorMessage(error)}`, 'error')
    } finally {
      deleteLock.current = false
      setDeleting(false)
    }
  }

  async function saveShortcuts(values) {
    const saved = await api.saveShortcuts(values)
    setShortcuts(saved)
    return saved
  }

  async function saveGroups(values) {
    const saved = await api.saveGroups(values)
    setWorkspace((state) => ({ ...state, groups: saved }))
    return saved
  }

  return {
    path, photos, current, previous, groups, index, selection, shortcuts,
    opening, deleting, canOperate, notices, dismissNotice,
    openSource, navigate, jumpTo, favoriteCurrent, groupCurrent, deleteCurrent, saveShortcuts, saveGroups,
    chooseOutputFolder: () => api.chooseOutputFolder(),
    markPreviewReady,
    getCopyStatus: (digit) => current ? copyResults[copyKey(current.id, groups, digit)] : undefined,
  }
}
