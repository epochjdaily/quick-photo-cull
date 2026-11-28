import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { DEFAULT_SHORTCUTS, shortcutFromEvent } from '../shared/shortcuts.js'
import { GroupsDialog, ShortcutDialog } from './dialogs.jsx'
import { FolderPlaceholder, Preview, useAdjacentPreviews } from './preview.jsx'
import { FIT_ZOOM, PIXEL_ZOOM } from './preview-geometry.js'
import { GroupPanel, Notices, StatusBar, ThumbnailRail, Toolbar } from './workspace-controls.jsx'
import { useWorkspace } from './use-workspace.js'
import './styles.css'

function useBrowsingKeyboard(workspace, dialog, openFolder) {
  const handler = useRef(null)
  useLayoutEffect(() => {
    handler.current = (event) => {
      if (dialog || event.defaultPrevented || event.isComposing || workspace.deleting || workspace.opening) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('input, textarea, select, dialog, [contenteditable]:not([contenteditable="false"])')) return

      const shortcut = shortcutFromEvent(event)
      if (!shortcut) return
      if (target instanceof HTMLElement && target.closest('button') && (shortcut === 'Enter' || shortcut === 'Space')) return
      const action = Object.keys(workspace.shortcuts).find((name) => workspace.shortcuts[name] === shortcut)
      const digit = /^\d$/.test(shortcut)
      if (!action && !digit) return
      event.preventDefault()
      if (event.repeat && action !== 'previous' && action !== 'next') return

      if (digit) workspace.groupCurrent(shortcut)
      else if (action === 'openFolder') openFolder()
      else if (action === 'previous') workspace.navigate(-1)
      else if (action === 'next') workspace.navigate(1)
      else if (action === 'favorite') workspace.favoriteCurrent()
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
  const { current, previous, path, opening, deleting, photos, index, selection } = workspace
  async function openFolder() {
    if (await workspace.openSource()) setZoom(FIT_ZOOM)
  }
  const favoriteCount = useMemo(() => photos.filter((photo) => photo.favorite).length, [photos])
  useBrowsingKeyboard(workspace, dialog, openFolder)
  useAdjacentPreviews(photos, index, workspace.canOperate)

  return (
    <div className="app-shell">
      <Toolbar workspace={workspace} zoom={zoom} openFolder={openFolder} fit={() => setZoom(FIT_ZOOM)}
        actual={() => setZoom(PIXEL_ZOOM)} showShortcuts={() => setDialog({ kind: 'shortcuts' })} />
      <main className="workspace-grid">
        <GroupPanel workspace={workspace} configure={(digit) => setDialog({ kind: 'groups', digit })} />
        <div className="comparison" aria-label="双图预览" tabIndex={0}>
          {current ? (
            <>
              <Preview side="left" photo={previous} zoom={zoom} setZoom={setZoom} />
              <Preview key={selection} side="right" photo={current} zoom={zoom} setZoom={setZoom} onReady={workspace.markPreviewReady} />
            </>
          ) : <FolderPlaceholder opened={Boolean(path)} opening={opening} openSource={openFolder} />}
        </div>
        <ThumbnailRail photos={photos} index={index} disabled={opening || deleting} onSelect={workspace.jumpTo} />
      </main>
      <StatusBar workspace={workspace} favoriteCount={favoriteCount} />
      <Notices notices={workspace.notices} dismiss={workspace.dismissNotice} />
      {dialog?.kind === 'shortcuts' && <ShortcutDialog values={workspace.shortcuts}
        onSave={workspace.saveShortcuts} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'groups' && <GroupsDialog initial={workspace.groups} focusDigit={dialog.digit}
        chooseOutputFolder={workspace.chooseOutputFolder} onSave={workspace.saveGroups} onClose={() => setDialog(null)} />}
    </div>
  )
}

createRoot(document.getElementById('root')).render(<App />)
