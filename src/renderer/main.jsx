import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { DEFAULT_SHORTCUTS, shortcutFromEvent } from '../shared/shortcuts.js'
import { BatchView, batchColumnCount, moveBatchFocus } from './batch-view.jsx'
import { GroupsDialog, ShortcutDialog } from './dialogs.jsx'
import { ManagementView } from './management.jsx'
import { FolderPlaceholder, Preview, useAdjacentPreviews } from './preview.jsx'
import { FIT_ZOOM, PIXEL_ZOOM } from './preview-geometry.js'
import { GroupPanel, Notices, StatusBar, ThumbnailRail, Toolbar, WorkflowBar } from './workspace-controls.jsx'
import { useWorkspace } from './use-workspace.js'
import './styles.css'

const directions = { previous: 'ArrowLeft', next: 'ArrowRight', batchUp: 'ArrowUp', batchDown: 'ArrowDown' }

function useBrowsingKeyboard(workspace, dialog, openFolder) {
  const handler = useRef(null)
  useLayoutEffect(() => {
    handler.current = (event) => {
      if (dialog || event.defaultPrevented || event.isComposing || workspace.opening) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('input:not([type=checkbox]), textarea, select, dialog, [contenteditable]:not([contenteditable="false"])')) return

      const shortcut = shortcutFromEvent(event)
      if (!shortcut) return
      const action = Object.keys(workspace.shortcuts).find((name) => workspace.shortcuts[name] === shortcut)
      if (action === 'undo') {
        if (workspace.manager?.kind === 'favorites') return
        event.preventDefault()
        if (!event.repeat) void workspace.undoLast()
        return
      }
      if (workspace.deleting) return
      if (workspace.manager) {
        if (action === 'openFolder' && !event.repeat) {
          event.preventDefault()
          void openFolder()
        }
        return
      }

      const batch = workspace.mode === 'batch'
      const control = target instanceof HTMLElement ? target.closest('button, summary') : null
      if (control && (shortcut === 'Enter' || shortcut === 'Space')) {
        const mayConfirm = batch && control.hasAttribute('data-batch-id') && action === 'batchConfirm'
        if (!mayConfirm) return
      }
      const group = Object.hasOwn(workspace.groups.bindings, shortcut) || /^\d$/.test(shortcut)
      if (!action && !group) return
      if (!batch && ['batchUp', 'batchDown', 'batchSelect', 'batchConfirm'].includes(action)) return
      event.preventDefault()
      if (event.repeat && !directions[action]) return

      if (group) workspace.groupCurrent(shortcut)
      else if (action === 'openFolder') openFolder()
      else if (action === 'favorite') workspace.favoriteCurrent()
      else if (batch) {
        const focus = workspace.batchFocus?.id
        if (directions[action]) {
          const id = moveBatchFocus(workspace.batchPhotos, focus, directions[action], batchColumnCount(workspace.batch.size, window.innerWidth))
          if (id) workspace.focusBatch(id)
        } else if (action === 'delete') workspace.changeDraft(focus, 'remove')
        else if (action === 'batchSelect') workspace.changeDraft(focus, 'keep')
        else if (action === 'batchConfirm') workspace.commit('move')
      } else if (action === 'previous') workspace.navigate(-1)
      else if (action === 'next') workspace.navigate(1)
      else if (action === 'delete') workspace.deleteCurrent()
    }
  })

  useEffect(() => {
    const listen = (event) => handler.current?.(event)
    window.addEventListener('keydown', listen)
    return () => window.removeEventListener('keydown', listen)
  }, [])
}

function App() {
  const workspace = useWorkspace(window.photos, DEFAULT_SHORTCUTS)
  const [dialog, setDialog] = useState(null)
  const [zoom, setZoom] = useState(FIT_ZOOM)
  const [groupsOpen, setGroupsOpen] = useState(false)
  const { current, previous, path, opening, deleting, photos, index, selection, mode, manager, batch, batchPhotos } = workspace
  const blocked = opening || deleting

  async function openFolder() {
    if (await workspace.openSource()) {
      setZoom(FIT_ZOOM)
      setGroupsOpen(false)
    }
  }

  async function openGroup(shortcut) {
    if (await workspace.openGroup(shortcut)) {
      setZoom(FIT_ZOOM)
      setGroupsOpen(false)
    }
  }

  async function backFolder() {
    if (await workspace.backFolder()) setGroupsOpen(false)
  }

  function configure(focusShortcut) {
    setDialog({ kind: 'groups', focusShortcut })
  }

  const favoriteCount = useMemo(() => photos.filter((photo) => photo.favorite).length, [photos])
  useBrowsingKeyboard(workspace, dialog, openFolder)
  useAdjacentPreviews(mode === 'pair' && !manager ? photos : [], index, workspace.canOperate)

  return (
    <div className="app-shell">
      <div className="app-header">
        <Toolbar workspace={workspace} zoom={zoom} openFolder={openFolder} fit={() => setZoom(FIT_ZOOM)}
          actual={() => setZoom(PIXEL_ZOOM)} showShortcuts={() => setDialog({ kind: 'shortcuts' })} />
        <WorkflowBar workspace={workspace} back={backFolder} groupsOpen={groupsOpen} toggleGroups={() => setGroupsOpen((open) => !open)} />
      </div>
      {manager ? (
        <ManagementView key={manager.kind + ':' + manager.sourcePath} manager={manager} busy={blocked || manager.loading}
          onBack={workspace.closeManager} restore={workspace.restore} clear={workspace.clearRecent}
          openFavoritesFolder={workspace.openFavoritesFolder} syncFavorites={workspace.syncFavorites} />
      ) : mode === 'batch' ? (
        <main className="batch-workspace">
          <BatchView photos={batchPhotos} nextPhotos={workspace.nextBatchPhotos} groupNumber={batch.number}
            groupSize={batch.size} focusId={workspace.batchFocus?.id} drafts={workspace.batchDrafts}
            busy={blocked} progress={workspace.progress} canPrevious={workspace.canPreviousBatch}
            canNext={workspace.canNextBatch} shortcuts={workspace.shortcuts}
            onSetSize={workspace.setBatchSize} onFocus={workspace.focusBatch}
            onPreviousGroup={() => workspace.browseBatch(-1)} onNextGroup={() => workspace.browseBatch(1)}
            onToggle={(id) => workspace.changeDraft(id, 'keep')} onMarkRemove={(id) => workspace.changeDraft(id, 'remove')}
            onFavorite={workspace.favoriteCurrent} onFavoriteSelected={() => workspace.commit('favorite')} onConfirm={() => workspace.commit('move')} />
          {groupsOpen && <div className="batch-group-drawer">
            <GroupPanel workspace={workspace} configure={configure} openGroup={openGroup} onClose={() => setGroupsOpen(false)} />
          </div>}
        </main>
      ) : (
        <main className="workspace-grid">
          <GroupPanel workspace={workspace} configure={configure} openGroup={openGroup} />
          <div className="comparison" aria-label="双图预览" tabIndex={0}>
            {current ? (
              <>
                <Preview side="left" photo={previous} zoom={zoom} setZoom={setZoom} />
                <Preview key={selection} side="right" photo={current} zoom={zoom} setZoom={setZoom} onReady={workspace.markPreviewReady} />
              </>
            ) : <FolderPlaceholder opened={Boolean(path)} opening={opening} openSource={openFolder} />}
          </div>
          <ThumbnailRail photos={photos} index={index} disabled={blocked} onSelect={workspace.jumpTo} />
        </main>
      )}
      <StatusBar workspace={workspace} favoriteCount={favoriteCount} />
      <Notices notices={workspace.notices} dismiss={workspace.dismissNotice} />
      {dialog?.kind === 'shortcuts' && <ShortcutDialog values={workspace.shortcuts} groups={workspace.groups}
        onSave={workspace.saveShortcuts} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'groups' && <GroupsDialog initial={workspace.groups} focusShortcut={dialog.focusShortcut} shortcuts={workspace.shortcuts}
        chooseOutputFolder={workspace.chooseOutputFolder} onSave={workspace.saveGroups} onClose={() => setDialog(null)} />}
    </div>
  )
}

createRoot(document.getElementById('root')).render(<App />)
