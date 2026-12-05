import { useEffect, useRef, useState } from 'react'
import { mergePhotos, replacePhotos } from './workspace-position.js'
import { DEFAULT_PREFERENCES, EMPTY_STAGE, predictStageChange } from './workflow.js'
import { describeFailures, errorMessage } from './workspace-messages.js'

export function useStaging({ api, path, activePath, view, setWorkspace, setProgress, showCounts, notify, exclusive,
  fileOperationsBlocked, preferences, setPreferences }) {
  const [stage, setStage] = useState(EMPTY_STAGE)
  const [stageBusy, setStageBusy] = useState(false)
  const stageRequest = useRef(0)
  const stageCurrent = useRef(EMPTY_STAGE)

  function showStage(next) {
    const normalized = { ...EMPTY_STAGE, ...next }
    stageCurrent.current = normalized
    setStage(normalized)
  }

  function updateAfterCommit(result, source) {
    showCounts(result)
    showStage(result.stage)
    setWorkspace((state) => {
      if (state.path !== source) return state
      if (Array.isArray(result.photos)) return replacePhotos(state, result.photos)
      return mergePhotos(state, { removed: result.removed, favorites: result.favorites })
    })
    if (result.failed?.length) notify('部分暂存操作需检查。' + describeFailures(result.failed), 'error')
  }

  useEffect(() => api?.onStageSettled?.((result) => {
    if (result.folder !== activePath.current) return
    stageRequest.current++
    setProgress(null)
    updateAfterCommit(result, result.folder)
    if (result.warnings?.length) notify(result.warnings.join(' · '), 'error')
  }), [api])

  async function stageOperation(request) {
    const folder = activePath.current
    const token = ++stageRequest.current
    showStage(predictStageChange(stageCurrent.current, request, view.current.photos))
    try {
      const result = await api.stageChange(request)
      if (token === stageRequest.current && folder === activePath.current) showStage(result)
      return true
    } catch (error) {
      if (token === stageRequest.current && folder === activePath.current) {
        try {
          const result = await api.getStaging()
          if (token === stageRequest.current && folder === activePath.current) showStage(result)
        } catch { /* Keep the optimistic summary until the next operation resynchronizes it. */ }
      }
      notify('暂存失败。' + errorMessage(error), 'error')
      return false
    }
  }

  async function commitStaged() {
    if (fileOperationsBlocked() || !api?.commitStaging || !stageCurrent.current.items.length) return
    await exclusive('提交暂存', async () => {
      stageRequest.current++
      try {
        const result = await api.commitStaging()
        updateAfterCommit(result, path)
        const changed = (result.removed?.length ?? 0) + (result.favorites?.length ?? 0) + (result.copies?.length ?? 0)
        if (changed) notify(`已提交 ${changed} 项变更。`, 'success')
      } finally {
        setProgress(null)
      }
    })
  }

  async function recoverStage(restore) {
    if (!api || stageBusy) return
    setStageBusy(true)
    stageRequest.current++
    try {
      const result = await (restore ? api.restoreStaging() : api.clearStaging())
      showStage(result)
      if (restore && preferences.commitMode !== 'staged') {
        const next = await api.savePreferences({ commitMode: 'staged' })
        setPreferences({ ...DEFAULT_PREFERENCES, ...next })
      }
    } catch (error) {
      notify((restore ? '恢复' : '清空') + '暂存失败。' + errorMessage(error), 'error')
    } finally {
      setStageBusy(false)
    }
  }

  return { stage, stageBusy, stageRequest, stageCurrent, showStage, stageOperation, commitStaged, recoverStage }
}
