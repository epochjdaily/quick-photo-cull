import { useRef, useState } from 'react'
import { describeFailures, errorMessage } from './workspace-messages.js'
import { EMPTY_REFERENCE, mergePhotos } from './workspace-position.js'

export function useManagedViews({
  api, activePath, refreshLock, setWorkspace, setReady, showCounts, notify, exclusive, refreshProjection, indicateUndo,
}) {
  const [manager, setManager] = useState(null)
  const managerRequest = useRef(0)

  function closeManager() {
    managerRequest.current++
    setManager(null)
  }

  async function openManager(kind, source = activePath.current, retry = false) {
    if (!api || !source || refreshLock.current) return
    setWorkspace((state) => state.pinnedPhotoId ? { ...state, ...EMPTY_REFERENCE } : state)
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
      showCounts(entries)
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

  async function restore(ids) {
    const source = activePath.current
    await exclusive('恢复照片', async () => {
      indicateUndo('恢复照片')
      const result = await api.restoreRecent({ ids })
      showCounts(result)
      const restored = result.restored ?? []
      setWorkspace((state) => state.path === source ? mergePhotos(state, { restored: restored.map((entry) => entry.photo).filter(Boolean) }) : state)
      if (restored.length) notify('已恢复：' + restored.map((entry) => entry.name || entry.photo?.name).join('、'), 'success')
      if (result.failed?.length) notify('部分照片未恢复：' + describeFailures(result.failed), 'error')
      refreshProjection()
      await openManager('recent', source)
    })
  }

  async function clearRecent() {
    const source = activePath.current
    await exclusive('清空最近删除', async () => {
      const result = await api.clearRecent()
      showCounts(result)
      const retained = Array.isArray(result.retained) ? result.retained.length : Number(result.retained ?? 0)
      const cleared = Array.isArray(result.cleared) ? result.cleared.length : Number(result.cleared ?? 0)
      notify('已回收 ' + cleared + ' 张照片' + (retained ? '，目录中保留 ' + retained + ' 个文件或项目。' : '。'), 'success')
      if (result.failed?.length) notify('部分照片未回收：' + describeFailures(result.failed), 'error')
      await openManager('recent', source)
    })
  }

  async function openFavoritesFolder() {
    try { await api.openManagedDirectory('favorites') }
    catch (error) { notify('无法打开收藏文件夹。' + errorMessage(error), 'error') }
  }

  return {
    manager, openManager, closeManager, restore, clearRecent, openFavoritesFolder,
    syncFavorites: () => openManager('favorites', activePath.current, true),
  }
}
