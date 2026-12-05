import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { DEFAULT_SHORTCUTS, formatShortcut, resolveShortcutAction, shortcutAlias, shortcutFromEvent } from '../shared/shortcuts.js'
import { BatchView, batchColumnCount, moveBatchFocus } from './batch-view.jsx'
import { Dialog, GroupsDialog, PreferencesDialog, ShortcutDialog, StagingRecoveryDialog } from './dialogs.jsx'
import { ManagementView } from './management.jsx'
import { HelpPanel, StartGuide } from './help-panel.jsx'
import { FolderPlaceholder, Preview, useAdjacentPreviews } from './preview.jsx'
import { FIT_ZOOM, PIXEL_ZOOM } from './preview-geometry.js'
import { useBurstCulling } from './burst-culling.js'
import { useSharpnessRanks } from './photo-analysis.js'
import { GroupPanel, Notices, StageBar, StatusBar, ThumbnailRail, Toolbar, ViewControls, WorkflowBar } from './workspace-controls.jsx'
import { OriginalExportDialog, StarControls, StarEmpty } from './star-controls.jsx'
import { useWorkspace } from './use-workspace.js'
import './styles.css'

const directions = { previous: 'ArrowLeft', next: 'ArrowRight', batchUp: 'ArrowUp', batchDown: 'ArrowDown' }

function useBrowsingKeyboard(workspace, dialog, commands) {
  const handler = useRef(null)
  const lastBusyRatingNotice = useRef(-Infinity)
  useLayoutEffect(() => {
    handler.current = (event) => {
      if (dialog || event.defaultPrevented || event.isComposing || workspace.opening) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('input:not([type=checkbox]), textarea, select, dialog, [contenteditable]:not([contenteditable="false"])')) return

      if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey &&
          workspace.mode === 'pair' && workspace.pinnedPhotoId && !workspace.manager && !workspace.deleting &&
          (target === document.body || commands.comparison.current?.contains(target))) {
        event.preventDefault()
        if (!event.repeat) workspace.activatePane(workspace.activePane === 'left' ? 'right' : 'left')
        return
      }

      const shortcut = shortcutFromEvent(event)
      if (!shortcut) return
      const scope = workspace.manager?.kind ?? workspace.mode
      const { shortcuts, groups } = workspace
      let action = resolveShortcutAction(shortcuts, shortcut, scope)
      if (!action && shortcut === shortcutAlias('help', shortcuts, groups, scope)) action = 'help'
      if (!action && shortcut === shortcutAlias('immersive', shortcuts, groups, scope)) action = 'immersive'
      if (action === 'help') {
        event.preventDefault()
        if (!event.repeat) commands.openHelp()
        return
      }
      if (action === 'undo') {
        event.preventDefault()
        if (!event.repeat) void workspace.undoLast()
        return
      }
      const ratingKey = /^[0-3]$/.test(shortcut)
      const reviewKey = action === 'delete' && workspace.starStage !== 'all'
      if (workspace.starMode && workspace.path && !workspace.manager && (ratingKey || reviewKey)) {
        event.preventDefault()
        if (event.repeat) return
        if (workspace.isStarRatingBusy()) {
          const now = performance.now()
          if (now - lastBusyRatingNotice.current >= 1000) {
            lastBusyRatingNotice.current = now
            workspace.toast('上一条评级还在处理，这次按键未执行。')
          }
        } else if (ratingKey) void workspace.rateCurrent(Number(shortcut))
        else void workspace.reviewCurrent()
        return
      }
      if (workspace.deleting) return
      if (action === 'openFolder' || action === 'refresh') {
        event.preventDefault()
        if (!event.repeat) {
          if (action === 'openFolder') void commands.openFolder()
          else void workspace.refreshFolder()
        }
        return
      }
      if (!workspace.starMode && action === 'commitStaging' && workspace.stage.items.length) {
        event.preventDefault()
        if (!event.repeat) void workspace.commitStaged()
        return
      }
      if (workspace.manager || !workspace.path) return

      const batch = workspace.mode === 'batch'
      if (workspace.starMode && ['delete', 'deleteLeft', 'favorite'].includes(action)) return
      if (['pin', 'promotePin', 'burst'].includes(action)) {
        event.preventDefault()
        if (event.repeat) return
        if (action === 'burst') void commands.openBurst()
        else {
          if (action === 'pin') workspace.pinReference()
          else workspace.promoteCandidate()
          commands.focusComparison()
        }
        return
      }
      if (action === 'info' || action === 'clipping') {
        event.preventDefault()
        if (!event.repeat) (action === 'info' ? commands.toggleInfo : commands.toggleClipping)()
        return
      }
      if (action === 'immersive') {
        event.preventDefault()
        if (!event.repeat) commands.toggleImmersive()
        return
      }
      const groupKey = !action && event.shiftKey ? shortcut.split('+').filter((part) => part !== 'Shift').join('+') : null
      const group = !workspace.starMode && !action && (Object.hasOwn(groups.bindings, shortcut) || /^\d$/.test(shortcut) ? shortcut
        : groupKey && groups.bindings[groupKey] ? groupKey : null)
      const control = target instanceof HTMLElement ? target.closest('button, summary, input[type=checkbox]') : null
      if (control && (shortcut === 'Enter' || shortcut === 'Space')) {
        const gridAction = batch && control.hasAttribute('data-batch-id') && (action === 'batchConfirm' || action === 'batchSelect' || group)
        if (!gridAction) return
      }
      if (!action && !group) return
      event.preventDefault()
      if (event.repeat && !directions[action]) return

      if (group) workspace.groupCurrent(group, event.shiftKey)
      else if (action === 'favorite') workspace.favoriteCurrent()
      else if (action === 'rotateRight' || action === 'rotateLeft') commands.rotate(action === 'rotateRight' ? 90 : -90)
      else if (batch) {
        const focus = workspace.batchFocus?.id
        if (directions[action]) {
          const id = moveBatchFocus(workspace.batchPhotos, focus, directions[action], batchColumnCount(workspace.batch.size, window.innerWidth))
          if (id && !commands.focusBatchCard(id)) workspace.focusBatch(id)
        } else if (action === 'delete') workspace.changeDraft(focus, 'remove')
        else if (action === 'batchSelect') workspace.changeDraft(focus, 'keep')
        else if (action === 'batchConfirm') {
          if (workspace.starMode) void workspace.confirmStarBatch()
          else void workspace.commit('move')
        } else if (action === 'batchKeepOnly' && focus) {
          if (workspace.starMode) void workspace.confirmStarBatch(focus)
          else void workspace.commit('move', focus)
        }
      } else if (action === 'previous') workspace.navigate(-1)
      else if (action === 'next') workspace.navigate(1)
      else if (action === 'delete') workspace.deleteCurrent()
      else if (action === 'deleteLeft') workspace.deleteCurrent(true)
      else if (action === 'pairZoom') commands.toggleZoom()
    }
  })

  useEffect(() => {
    const listen = (event) => handler.current?.(event)
    window.addEventListener('keydown', listen)
    return () => window.removeEventListener('keydown', listen)
  }, [])
}

function App() {
  const api = window.photos
  const workspace = useWorkspace(api, DEFAULT_SHORTCUTS)
  const [dialog, setDialog] = useState(null)
  const [zoom, setZoom] = useState(FIT_ZOOM)
  const [rotations, setRotations] = useState({})
  const [immersive, setImmersive] = useState(false)
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [showInfo, setShowInfo] = useState(false)
  const [showClipping, setShowClipping] = useState(false)
  const comparison = useRef(null)
  const batchWorkspace = useRef(null)
  const burstInvocation = useRef(0)
  const latestTarget = useRef(null)
  const { current, previous, path, opening, deleting, photos, index, selection, mode, manager, batch, batchPhotos, pinnedPhotoId, activePane, preferences } = workspace
  const blocked = opening || deleting
  const { starMode, starStage, starBusy } = workspace
  const photoContextMenu = starMode ? undefined : workspace.showPhotoContextMenu
  const starBatch = starMode ? { first: 1, second: 2, third: 3 }[starStage] ?? 0 : null
  const stageItems = useMemo(() => new Map(workspace.stage.items.map((item) => [item.id, item])), [workspace.stage.items])
  const burst = useBurstCulling(api, path, photos, index, preferences.burstGapSeconds, preferences.burstHash, mode === 'pair' && !manager && !blocked)
  const pair = useMemo(() => [previous, current].filter(Boolean), [previous, current])
  const bothInBurst = pair.length === 2 && pair.every((photo) => burst.cluster.some((member) => member.id === photo.id))
  const sharpnessRanks = useSharpnessRanks(pair, mode === 'pair' && !manager && preferences.sharpness && bothInBurst)

  useLayoutEffect(() => { latestTarget.current = { path, id: current?.id, mode } }, [path, current?.id, mode])

  function decorate(photo) {
    if (!photo) return photo
    const groups = photo.grouped ?? photo.groupShortcuts ?? photo.groups
    const stage = stageItems.get(photo.id)
    if (starMode) return { ...photo, starMode: true, stage: undefined, groups: [] }
    if (!groups?.length && !stage) return photo
    return { ...photo, groups, stage }
  }

  function focusComparison() {
    comparison.current?.focus({ preventScroll: true })
  }

  function focusBatchCard(id) {
    const card = batchWorkspace.current?.querySelector(`[data-batch-id="${CSS.escape(String(id))}"]`)
    if (!card || card.disabled) return false
    card.focus()
    return document.activeElement === card
  }

  function finishOpening() {
    setZoom(FIT_ZOOM)
    setRotations({})
    setGroupsOpen(false)
    window.requestAnimationFrame(focusComparison)
  }

  async function openBurst() {
    if (!current || blocked) return
    const request = ++burstInvocation.current
    const photosInBurst = await burst.loadFullCluster()
    const latest = latestTarget.current
    if (request !== burstInvocation.current || latest.path !== path || latest.id !== current.id || latest.mode !== 'pair') return
    if (photosInBurst.length > 1) {
      workspace.openBurst(photosInBurst)
      setGroupsOpen(false)
    } else workspace.toast('未找到相邻的连拍照片。')
  }

  async function openFolder() {
    if (await workspace.openSource()) finishOpening()
  }

  async function openRecent(folder) {
    if (await workspace.openRecentFolder(folder)) finishOpening()
  }

  async function openGroup(shortcut) {
    if (await workspace.openGroup(shortcut)) finishOpening()
  }

  async function backFolder() {
    if (await workspace.backFolder()) finishOpening()
  }

  async function dropFolder(event) {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return
    event.preventDefault()
    if (!api?.openDropped || blocked || dialog) return
    const file = event.dataTransfer.files[0]
    if (file && await workspace.openDropped(file)) finishOpening()
  }

  function configure(focusShortcut) {
    setDialog({ kind: 'groups', focusShortcut })
  }

  const toggleInfo = () => setShowInfo((visible) => !visible)
  const toggleClipping = () => setShowClipping((visible) => !visible)
  const toggleImmersive = () => {
    setImmersive((visible) => !visible)
    setGroupsOpen(false)
    if (mode === 'pair') focusComparison()
  }
  const toggleZoom = () => setZoom((old) => old.base === 'pixels' && old.factor === 1 ? FIT_ZOOM : PIXEL_ZOOM)
  const openHelp = () => setDialog({ kind: 'help' })
  function rotate(amount) {
    const id = workspace.target?.id
    if (!id) return
    setRotations((values) => ({ ...values, [id]: ((values[id] ?? 0) + amount + 360) % 360 }))
  }
  useBrowsingKeyboard(workspace, dialog || workspace.stage.recovered, {
    openFolder, openBurst, focusComparison, focusBatchCard, comparison, toggleInfo, toggleClipping, toggleImmersive, toggleZoom, rotate, openHelp,
  })
  useAdjacentPreviews(mode === 'pair' && !manager ? photos : [], index)

  return (
    <div className={immersive && !manager ? 'app-shell app-shell--immersive' : 'app-shell'} onDragOver={(event) => {
      if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = blocked ? 'none' : 'copy' }
    }} onDrop={dropFolder}>
      <div className="app-header">
        <Toolbar workspace={workspace} zoom={zoom} openFolder={openFolder} openRecent={openRecent} fit={() => setZoom(FIT_ZOOM)}
          actual={() => setZoom(PIXEL_ZOOM)} showShortcuts={() => setDialog({ kind: 'shortcuts' })} showHelp={openHelp}
          immersive={immersive} toggleImmersive={toggleImmersive} />
        <WorkflowBar workspace={workspace} back={backFolder} groupsOpen={groupsOpen} toggleGroups={() => setGroupsOpen((open) => !open)}
          showPreferences={() => setDialog({ kind: 'preferences' })}
          showOriginalExport={typeof api?.previewOriginalExport === 'function' ? () => setDialog({ kind: 'original-export' }) : undefined} />
        <ViewControls workspace={workspace} info={showInfo} clipping={showClipping} toggleInfo={toggleInfo}
          toggleClipping={toggleClipping} openBurst={openBurst} focusComparison={focusComparison} rotate={rotate} />
        {path && starMode && !manager && <StarControls workspace={workspace} />}
      </div>
      {!path && !opening ? (
        <StartGuide workspace={workspace} onOpen={openFolder} onRecent={openRecent} onRemoveRecent={workspace.removeRecentFolder} onHelp={openHelp} />
      ) : manager ? (
        <ManagementView key={manager.kind + ':' + manager.sourcePath} manager={manager} busy={blocked || manager.loading}
          onBack={workspace.closeManager} restore={workspace.restore} clear={workspace.clearRecent}
          openFavoritesFolder={workspace.openFavoritesFolder} syncFavorites={workspace.syncFavorites} />
      ) : mode === 'batch' ? (
        <main className="batch-workspace" ref={batchWorkspace}>
          <BatchView key={path} photos={batchPhotos.map(decorate)} nextPhotos={workspace.nextBatchPhotos} groupNumber={batch.number}
            groupSize={batch.size} focusId={workspace.batchFocus?.id} drafts={workspace.batchDrafts}
            showInfo={showInfo} showClipping={showClipping} showSharpness={preferences.sharpness && Boolean(batch.scopeKeys)}
            groupPages={batch.scopeKeys?.length > batch.size ? `第 ${batch.number}/${Math.ceil(batch.scopeKeys.length / batch.size)} 页` : undefined}
            busy={blocked || starBusy} progress={workspace.progress} canPrevious={workspace.canPreviousBatch}
            canNext={workspace.canNextBatch} shortcuts={workspace.shortcuts}
            onSetSize={workspace.setBatchSize} onFocus={workspace.focusBatch}
            onPreviousGroup={() => workspace.browseBatch(-1)} onNextGroup={() => workspace.browseBatch(1)}
            onToggle={(id) => workspace.changeDraft(id, 'keep')} onMarkRemove={(id) => workspace.changeDraft(id, 'remove')}
            rotations={rotations} onPhotoContextMenu={photoContextMenu} onKeepOnly={starMode ? workspace.confirmStarBatch : (id) => workspace.commit('move', id)}
            onFavorite={workspace.favoriteCurrent} onFavoriteSelected={() => workspace.commit('favorite')}
            starBatch={starBatch} empty={starMode ? <StarEmpty workspace={workspace} /> : undefined}
            onConfirm={() => starMode ? workspace.confirmStarBatch() : workspace.commit('move')} />
          {groupsOpen && !immersive && !starMode && <div className="batch-group-drawer">
            <GroupPanel workspace={workspace} configure={configure} openGroup={openGroup} onClose={() => setGroupsOpen(false)} />
          </div>}
        </main>
      ) : (
        <main className={starMode ? 'workspace-grid workspace-grid--stars' : 'workspace-grid'}>
          {!immersive && !starMode && <GroupPanel workspace={workspace} configure={configure} openGroup={openGroup} />}
          <div ref={comparison} className="comparison" aria-label="双图预览" tabIndex={0}>
            {current ? (
              <>
                <Preview side="left" photo={decorate(previous)} zoom={zoom} setZoom={setZoom}
                  pinned={Boolean(pinnedPhotoId)} active={activePane === 'left'} onActivate={() => workspace.activatePane('left')}
                  pinHint={`已锁定参考图 · ${formatShortcut(workspace.shortcuts.pin, navigator.platform)} 解锁`} onReady={workspace.markReferenceReady}
                  rotation={rotations[previous?.id]} onPhotoContextMenu={photoContextMenu}
                  showInfo={showInfo} showClipping={showClipping} sharpnessRank={sharpnessRanks[previous?.id]} />
                <Preview key={selection} side="right" photo={decorate(current)} zoom={zoom} setZoom={setZoom}
                  active={activePane === 'right'} onActivate={() => workspace.activatePane('right')}
                  rotation={rotations[current.id]} onPhotoContextMenu={photoContextMenu}
                  onReady={workspace.markPreviewReady} showInfo={showInfo} showClipping={showClipping} sharpnessRank={sharpnessRanks[current.id]} />
              </>
            ) : starMode && !opening ? <StarEmpty workspace={workspace} /> : <FolderPlaceholder opened={Boolean(path)} opening={opening} openSource={openFolder} />}
          </div>
          {!immersive && <ThumbnailRail photos={photos} index={index} disabled={blocked} onSelect={workspace.jumpTo}
            onPhotoContextMenu={photoContextMenu} pinnedId={pinnedPhotoId || workspace.leftFallbackId} burstMarks={burst.byPhoto} decorate={decorate} />}
        </main>
      )}
      <div className="app-footer">
        <StageBar workspace={workspace} requestClear={() => setDialog({ kind: 'clear-stage' })} />
        <StatusBar workspace={workspace} />
      </div>
      <Notices notices={workspace.notices} dismiss={workspace.dismissNotice} />
      {dialog?.kind === 'help' && <HelpPanel workspace={workspace} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'shortcuts' && <ShortcutDialog values={workspace.shortcuts} groups={workspace.groups}
        onSave={workspace.saveShortcuts} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'groups' && <GroupsDialog initial={workspace.groups} focusShortcut={dialog.focusShortcut} shortcuts={workspace.shortcuts}
        chooseOutputFolder={workspace.chooseOutputFolder} onSave={workspace.saveGroups} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'preferences' && <PreferencesDialog preferences={preferences} onSave={workspace.savePreferences} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'original-export' && <OriginalExportDialog api={api} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'clear-stage' && <Dialog title="清空暂存" busy={workspace.stageBusy} onClose={() => setDialog(null)}>
        <p className="dialog-body">清空此目录的未提交标记。已提交的变更保留。</p>
        <footer className="dialog-footer dialog-footer--end">
          <button type="button" className="button" disabled={workspace.stageBusy} onClick={() => setDialog(null)}>取消</button>
          <button type="button" className="button button--danger" disabled={workspace.stageBusy} onClick={async () => {
            await workspace.recoverStage(false)
            setDialog(null)
          }}>清空标记</button>
        </footer>
      </Dialog>}
      {!dialog && workspace.stage.recovered && <StagingRecoveryDialog count={workspace.stage.items.length} busy={workspace.stageBusy}
        restore={() => workspace.recoverStage(true)} discard={() => workspace.recoverStage(false)} />}
    </div>
  )
}

createRoot(document.getElementById('root')).render(<App />)
