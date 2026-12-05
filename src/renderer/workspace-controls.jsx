import { useLayoutEffect, useRef, useState } from 'react'
import { DEFAULT_GROUP_ORDER, formatShortcut, shortcutAlias } from '../shared/shortcuts.js'
import { RecentFolderList } from './help-panel.jsx'
import { Icon } from './icons.jsx'
import { stageSummary } from './workflow.js'

const platform = navigator.platform

function actionHint(action, workspace) {
  const { shortcuts, groups, mode, manager } = workspace
  const alias = shortcutAlias(action, shortcuts, groups, manager?.kind ?? mode)
  return [shortcuts[action], alias].filter(Boolean).map((key) => key === 'Shift+/' ? '?' : formatShortcut(key, platform)).join(' / ')
}

function Toolbutton({ icon, text, shortcut, hint, display, primary, className = '', pressed, ...props }) {
  const key = hint ?? formatShortcut(shortcut, platform)
  const title = key ? `${text}（${key}）` : text
  return (
    <button type="button" className={`button toolbar-button ${primary ? 'button--primary' : ''} ${className}`}
      title={title} aria-label={text} aria-pressed={pressed} {...props}>
      {icon && <Icon name={icon} size={20} filled={icon === 'star' && pressed} />}
      <span>{display ?? text}</span>
    </button>
  )
}

export function Toolbar({ workspace, zoom, openFolder, openRecent, fit, actual, showShortcuts, showHelp, immersive, toggleImmersive }) {
  const { current, path, shortcuts, opening, refreshing, deleting, canOperate, navigate, mode, manager, target } = workspace
  const openActions = useRef(null)
  const recentButton = useRef(null)
  const [recentsOpen, setRecentsOpen] = useState(false)
  const blocked = opening || refreshing || deleting
  const pair = mode === 'pair' && !manager
  const batch = mode === 'batch' && !manager
  useLayoutEffect(() => {
    if (!recentsOpen) return undefined
    function closeOnOutside(event) {
      if (!openActions.current?.contains(event.target)) setRecentsOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutside)
    return () => document.removeEventListener('pointerdown', closeOnOutside)
  }, [recentsOpen])
  return (
    <header className="toolbar">
      <h1>快速选图</h1>
      <div className="source-path" title={path ?? '未打开源文件夹'}>
        <Icon name="folder" />
        <span className="source-path__label">当前文件夹</span>
        <span className="source-path__value">{path || '未打开'}</span>
      </div>
      <div className="toolbar-actions" role="group" aria-label="照片操作">
        <div className="open-actions" ref={openActions} onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setRecentsOpen(false)
        }} onKeyDown={(event) => {
          if (recentsOpen && event.key === 'Escape') {
            event.preventDefault()
            setRecentsOpen(false)
            recentButton.current.focus()
          }
        }}>
          <Toolbutton primary icon="folder" text="打开文件夹" shortcut={shortcuts.openFolder}
            className="toolbar-button--open" onClick={() => { setRecentsOpen(false); openFolder() }} disabled={blocked} />
          <button type="button" ref={recentButton} className="button button--primary open-actions__toggle" title="最近打开的文件夹"
            aria-label="最近打开的文件夹" aria-expanded={recentsOpen} disabled={blocked} onClick={() => setRecentsOpen((open) => !open)}>▾</button>
          {recentsOpen && <div className="recent-popover" aria-label="最近打开的文件夹">
            <h2>最近打开的文件夹</h2>
            <RecentFolderList folders={workspace.recentFolders} onOpen={(folder) => { setRecentsOpen(false); openRecent(folder) }}
              onRemove={workspace.removeRecentFolder} />
          </div>}
        </div>
        {path && !manager && <Toolbutton display="↻" text="刷新当前目录" className="toolbar-button--compact" shortcut={shortcuts.refresh}
          onClick={() => workspace.refreshFolder()} disabled={blocked} />}
        {pair && <>
          <Toolbutton icon="left" text="上一张" shortcut={shortcuts.previous} onClick={() => navigate(-1)} disabled={opening || deleting || !workspace.canNavigatePrevious} />
          <Toolbutton icon="right" text="下一张" shortcut={shortcuts.next} onClick={() => navigate(1)} disabled={opening || deleting || !workspace.canNavigateNext} />
        </>}
        {(pair || batch) && !workspace.starMode && <>
          <Toolbutton icon="star" text={target?.favorite ? '取消收藏' : '收藏'} shortcut={shortcuts.favorite} onClick={() => workspace.favoriteCurrent()}
            disabled={!canOperate} pressed={Boolean(target?.favorite)} />
          <Toolbutton icon="trash" text={pair ? '删除' : '标记待移走'} shortcut={shortcuts.delete}
            onClick={() => pair ? workspace.deleteCurrent() : workspace.changeDraft(target?.id, 'remove')} disabled={!canOperate} />
        </>}
        {pair && <>
          <Toolbutton icon="fit" text="适应" shortcut={shortcuts.pairZoom} onClick={fit} disabled={!current} pressed={zoom.base === 'fit' && zoom.factor === 1} />
          <Toolbutton text="100%" shortcut={shortcuts.pairZoom} onClick={actual} disabled={!current} pressed={zoom.base === 'pixels' && zoom.factor === 1} />
        </>}
        {path && !manager && <Toolbutton icon="fit" display="" text="沉浸看图" className="toolbar-button--compact" hint={actionHint('immersive', workspace)}
          onClick={toggleImmersive} pressed={immersive} disabled={opening || deleting} />}
        <Toolbutton icon="keyboard" text="快捷键" onClick={showShortcuts} disabled={opening || deleting} />
        <Toolbutton display="?" text="操作说明与快捷键" className="toolbar-button--compact" hint={actionHint('help', workspace)}
          onClick={showHelp} />
      </div>
    </header>
  )
}

export function WorkflowBar({ workspace, back, groupsOpen, toggleGroups, showPreferences, showOriginalExport }) {
  const { path, mode, manager, opening, deleting, undo, undoing, shortcuts, starMode, starBusy, canUndoRating } = workspace
  const blocked = opening || deleting || starBusy || !path
  const undoKey = formatShortcut(shortcuts.undo, platform)
  return <div className="workflow-bar" aria-label="选片模式和文件管理">
    <div className="workflow-modes" role="group" aria-label="选片模式">
      {workspace.hasBackFolder && <button type="button" className="button" onClick={back} disabled={blocked}><Icon name="left" size={16} />返回源目录</button>}
      {path && !manager && <button type="button" className="button button--primary" aria-pressed={starMode}
        onClick={() => workspace.setStarMode(!starMode)} disabled={blocked}>{starMode ? '返回文件管理' : '星级选片'}</button>}
      <button type="button" className="button" aria-pressed={!manager && mode === 'pair'} onClick={() => workspace.setMode('pair')} disabled={blocked}>{starMode ? '双图对比' : '双图初筛'}</button>
      <button type="button" className="button" aria-pressed={!manager && mode === 'batch'} onClick={() => workspace.setMode('batch')} disabled={blocked}>多图精选</button>
      {!manager && mode === 'batch' && workspace.batch.scopeKeys && <button type="button" className="button" onClick={workspace.leaveBurst} disabled={blocked}>退出连拍组</button>}
      {!starMode && !manager && mode === 'batch' && <button type="button" className="button" aria-expanded={groupsOpen} onClick={toggleGroups} disabled={blocked}>分组面板</button>}
    </div>
    <div className="workflow-management">
      {starMode ? (showOriginalExport && <button type="button" className="button" onClick={showOriginalExport} disabled={blocked}>导出原图</button>) : <>
        <button type="button" className="button" aria-pressed={manager?.kind === 'recent'} onClick={() => workspace.openManager('recent')} disabled={blocked}>最近删除</button>
        <button type="button" className="button" aria-pressed={manager?.kind === 'favorites'} onClick={() => workspace.openManager('favorites')} disabled={blocked}>收藏文件夹</button>
      </>}
      <button type="button" className="button workflow-undo" onClick={workspace.undoLast}
        disabled={starMode ? !canUndoRating || blocked : !undo || undoing || opening || manager?.kind === 'favorites'}
        title={!starMode && undo?.label ? undo.label + ' · ' + undoKey : undoKey}>
        撤销{undoKey && <kbd aria-hidden="true">{undoKey}</kbd>}
      </button>
      {!starMode && undo && <span className="workflow-undo-label" title={undo.label}>{undo.pending ? '处理中 · ' : ''}{undo.label}</span>}
      <button type="button" className="button" onClick={showPreferences} disabled={opening || deleting}><Icon name="settings" size={15} />选片设置</button>
    </div>
  </div>
}

const GROUP_STATUS = { pending: '正在复制', copied: '已归类', exists: '已归类', failed: '复制失败', staged: '待提交' }

export function GroupPanel({ workspace, configure, openGroup, onClose }) {
  const { path, groups, canOperate, opening, refreshing, deleting, getCopyStatus, preferences } = workspace
  const locked = opening || refreshing || deleting || !path
  const order = [...new Set([...(groups.order ?? DEFAULT_GROUP_ORDER), ...Object.keys(groups.bindings)])]
  return (
    <aside className="side-panel group-panel" aria-label="照片分组">
      <header className="side-heading">
        <h2>分组</h2>
        <div className="group-heading-actions">
          <button type="button" className="icon-button" aria-label="编辑分组" title="编辑分组" onClick={() => configure()} disabled={locked}>
            <Icon name="settings" size={17} />
          </button>
          {onClose && <button type="button" className="icon-button" aria-label="关闭分组面板" onClick={onClose}><Icon name="close" size={17} /></button>}
        </div>
      </header>
      <div className="group-output">
        <span className="group-output__label">输出文件夹</span>
        <button type="button" className="button output-button" onClick={() => configure()} disabled={locked}
          title={groups.outputRoot || '设置输出文件夹'}>
          <span>{groups.outputRoot || '设置输出文件夹'}</span>
          <Icon name="folder" size={18} />
        </button>
        <label className="group-auto-advance" title="按住 Shift 归类时停在当前照片">
          <input type="checkbox" checked={preferences.autoAdvanceAfterGroup} disabled={locked}
            onChange={(event) => void workspace.savePreferences({ autoAdvanceAfterGroup: event.target.checked }).catch((error) => workspace.toast(error.message, 'error'))} />
          归类后自动下一张
        </label>
      </div>
      <div className="group-list">
        {order.map((shortcut) => {
          const folder = groups.bindings[shortcut]
          const status = getCopyStatus(shortcut)
          const applied = status === 'copied' || status === 'exists'
          const keycap = formatShortcut(shortcut, platform)
          const label = folder ? `归类到${folder}` : `设置 ${keycap} 的分组`
          return (
            <div key={shortcut} className="group-entry">
              <button type="button" className={`group-row ${applied ? 'group-row--applied' : ''}`}
                disabled={locked || (Boolean(folder) && (!canOperate || status === 'pending'))}
                title={`${status ? `${folder} · ${GROUP_STATUS[status]}` : label}（${keycap}）`}
                aria-label={status ? `${label}，${GROUP_STATUS[status]}` : label}
                onClick={folder ? (event) => workspace.groupCurrent(shortcut, event.shiftKey) : () => configure(shortcut)}>
                <kbd title={keycap}>{keycap}</kbd>
                <span className={folder ? 'group-name' : 'group-name group-name--unbound'}>{folder || '未绑定'}</span>
                {applied && <span className="group-state group-state--done"><Icon name="check" size={17} /></span>}
                {status === 'pending' && <span className="busy-spinner group-state" aria-hidden="true" />}
                {status === 'staged' && <span className="group-state group-state--staged" aria-hidden="true">待提交</span>}
                {status === 'failed' && <span className="group-state group-state--error"><Icon name="warning" size={17} /></span>}
              </button>
              {folder && <details className="group-menu">
                <summary aria-label={folder + ' 的分组菜单'} title={folder + ' 的分组菜单'}>···</summary>
                <button type="button" className="button" disabled={locked} onClick={(event) => {
                  event.currentTarget.closest('details').open = false
                  openGroup(shortcut)
                }}>在多图精选中打开</button>
              </details>}
            </div>
          )
        })}
      </div>
    </aside>
  )
}

function Thumbnail({ photo, onClick, onPhotoContextMenu, disabled, burst }) {
  const [status, setStatus] = useState('loading')
  const name = photo.previewName ?? photo.name
  const favorite = !photo.starMode && (photo.stage?.favorite ?? photo.favorite)
  const rawPair = Boolean(photo.companions?.length)
  const rating = photo.starMode && photo.rating ? `${photo.rating}★` : ''
  return (
    <button type="button" className={`thumbnail${burst?.boundary ? ' thumbnail--burst-start' : ''}`} disabled={disabled} onClick={() => onClick(photo.id)}
      aria-label={`跳至 ${name}`} title={name} onContextMenu={(event) => {
        if (!onPhotoContextMenu) return
        event.preventDefault()
        void onPhotoContextMenu(photo)
      }}>
      {burst?.boundary && <span className="thumbnail-burst-label">连拍 {burst.count} 张</span>}
      <div className="thumbnail-image">
        {status !== 'failed' && <img src={photo.thumbnailUrl || photo.url} alt="" draggable={false}
          decoding="async" fetchPriority="low" onLoad={() => setStatus('ready')} onError={() => setStatus('failed')}
          className={status === 'loading' ? 'thumbnail-image__loading' : ''} />}
        {status === 'loading' && <span className="busy-spinner" aria-hidden="true" />}
        {status === 'failed' && <Icon name="warning" size={26} />}
      </div>
      <span className="thumbnail-name">{name}</span>
      {(photo.groups?.length || photo.stage?.markedDelete || favorite || rawPair || rating) ? <span className="thumbnail-badges">
        {favorite && <span className="thumbnail-badge thumbnail-badge--star" title="已收藏"><Icon name="star" size={13} filled /></span>}
        {rating && <span className="thumbnail-badge thumbnail-badge--star">{rating}</span>}
        {rawPair && <span className="thumbnail-badge">{photo.formatLabel ?? photo.format}</span>}
        {photo.stage?.markedDelete && <span className="thumbnail-badge thumbnail-badge--staged">待移走</span>}
        {photo.groups?.slice(0, 3).map((shortcut) => <span key={shortcut} className="thumbnail-badge" title={`已归类 ${formatShortcut(shortcut, platform)}`}>
          {formatShortcut(shortcut, platform)}</span>)}
        {photo.groups?.length > 3 && <span className="thumbnail-badge">+{photo.groups.length - 3}</span>}
      </span> : null}
    </button>
  )
}

export function ThumbnailRail({ photos, index, disabled, onSelect, onPhotoContextMenu, pinnedId, burstMarks = {}, decorate = (photo) => photo }) {
  const upcoming = photos.slice(index + 1, index + 7).filter((photo) => photo.id !== pinnedId).slice(0, 5)
  const list = useRef(null)
  const currentId = photos[index]?.id
  useLayoutEffect(() => { list.current.scrollTop = 0 }, [currentId])
  return (
    <aside className="side-panel thumbnail-panel" aria-label="后续照片">
      <header className="side-heading"><h2>后续照片</h2></header>
      <div className="thumbnail-list" ref={list}>
        {upcoming.map((photo) => <Thumbnail key={`${photo.id}:${photo.thumbnailUrl ?? ''}:${photo.modifiedAt ?? ''}`} photo={decorate(photo)} disabled={disabled} onClick={onSelect}
          onPhotoContextMenu={onPhotoContextMenu} burst={burstMarks[photo.id]} />)}
        {photos.length > 0 && upcoming.length === 0 && <p className="thumbnail-empty">已到最后一张</p>}
      </div>
    </aside>
  )
}

export function StatusBar({ workspace }) {
  const { path, target, shortcuts, working, refreshing, captureSort, groups, getCopyStatus, mode, batch, manager, counts, preferences, progressIndex } = workspace
  const applied = target && !workspace.starMode ? Object.keys(groups.bindings).filter((shortcut) => ['copied', 'exists'].includes(getCopyStatus(shortcut))) : []
  const appliedNames = applied.map((shortcut) => groups.bindings[shortcut]).join('、')
  const helpKey = shortcutAlias('help', shortcuts, groups, manager?.kind ?? mode) === 'Shift+/' ? '?' : formatShortcut(shortcuts.help, platform)
  const hints = workspace.starMode ? [['0–3', '评级'], [shortcuts.undo, '撤销']] : manager ? manager.kind === 'recent' ? [[shortcuts.undo, '撤销']] : [] : mode === 'batch'
    ? [[shortcuts.batchSelect, '勾选'], [shortcuts.batchKeepOnly, '直选／双击']]
    : [[shortcuts.pairZoom, '100%'], [shortcuts.pin, '锁左图'], [shortcuts.deleteLeft, '删左图']]
  return (
    <footer className="status-bar">
      <div className="status-details" aria-live="polite">
        {path ? <span className="status-progress" title={`当前列表进度 · 源文件夹共 ${counts.total} 张`}>{progressIndex} / {workspace.photos.length}
          {workspace.starMode ? ` · 定稿 ${workspace.starCounts?.three ?? 0} 张` : ` · 已删 ${counts.deleted} · 收藏 ${counts.favorite}`}</span>
          : <span>未打开文件夹</span>}
        {path && mode === 'batch' && !manager && <span className="status-detail">第 {batch.number} 组</span>}
        {path && !manager && target && <span className="status-detail status-detail--target" title={target.previewName ?? target.name}>
          {mode === 'batch' ? '焦点' : workspace.activePane === 'left' ? '左图' : '右图'} · {target.previewName ?? target.name}</span>}
        {appliedNames && <span className="status-detail status-detail--groups" title={appliedNames}>已归类 {appliedNames}</span>}
        {(working || refreshing) && <span className="status-detail status-detail--working"><span className="busy-spinner" aria-hidden="true" />正在{working || '刷新目录'}…</span>}
        {captureSort && <span className="status-detail status-detail--working"><span className="busy-spinner" aria-hidden="true" />正在读取拍摄时间{captureSort.total ? ` ${captureSort.done} / ${captureSort.total}` : '…'}</span>}
      </div>
      {path && preferences.showContextHints && <div className="shortcut-hints" aria-label="常用快捷键">
        {hints.map(([key, label]) => <span key={label}><kbd>{formatShortcut(key, platform)}</kbd><span>{label}</span></span>)}
        <span><kbd>{helpKey}</kbd><span>全部说明</span></span>
      </div>}
    </footer>
  )
}

export function ViewControls({ workspace, info, clipping, toggleInfo, toggleClipping, openBurst, focusComparison, rotate }) {
  const { viewOptions, shortcuts, preferences, manager, path, mode, previous, pinnedPhotoId, opening, refreshing, deleting, target } = workspace
  if (!path || manager) return null
  const blocked = opening || refreshing || deleting || workspace.starBusy
  const pair = mode === 'pair'
  return <div className="view-controls" aria-label="浏览与选片辅助">
    <div className="view-controls__section">
      <label><span>排序</span><select aria-label="排序方式" value={viewOptions.sort} disabled={blocked}
        onChange={(event) => void workspace.changeView({ sort: event.target.value })}>
        <option value="name">文件名</option><option value="capturedAt">拍摄时间</option><option value="size">文件大小</option>
      </select></label>
      <button type="button" className="button" disabled={blocked} aria-label="切换排序方向" title={viewOptions.direction === 'desc' ? '当前降序' : '当前升序'}
        onClick={() => void workspace.changeView({ direction: viewOptions.direction === 'desc' ? 'asc' : 'desc' })}>
        {viewOptions.direction === 'desc' ? '降序' : '升序'}</button>
      {workspace.starMode ? <label><span>格式</span><select aria-label="照片格式" value={viewOptions.format ?? 'all'} disabled={blocked}
        onChange={(event) => void workspace.changeView({ format: event.target.value })}>
        <option value="all">全部格式 · {workspace.formatCounts?.all ?? 0} 张</option>
        <option value="raw">仅 RAW · {workspace.formatCounts?.raw ?? 0} 张</option>
        <option value="jpg">仅 JPG · {workspace.formatCounts?.jpg ?? 0} 张</option>
      </select></label> : <><label><span>筛选</span><select aria-label="筛选照片" value={viewOptions.filter} disabled={blocked}
        onChange={(event) => void workspace.changeView({ filter: event.target.value })}>
        <option value="all">全部</option><option value="unprocessed">未处理</option><option value="favorite">已收藏</option><option value="grouped">已分组</option>
      </select></label>
      <button type="button" className="button" aria-pressed={Boolean(preferences.hideProcessed)} disabled={blocked}
        title="在全部和未处理筛选中隐藏已归类或已收藏的照片"
        onClick={() => void workspace.savePreferences({ hideProcessed: !preferences.hideProcessed }).catch((error) => workspace.toast(error.message, 'error'))}>
        隐藏已归类/已收藏</button></>}
    </div>
    <div className="view-controls__section">
      {pair && <button type="button" className="button" aria-pressed={Boolean(pinnedPhotoId)} disabled={blocked || !previous}
        title={formatShortcut(shortcuts.pin, platform)} onClick={() => { workspace.pinReference(); focusComparison() }}>
        {pinnedPhotoId ? '解锁参考' : '锁定参考'}</button>}
      {pair && pinnedPhotoId && <button type="button" className="button" disabled={blocked}
        title={formatShortcut(shortcuts.promotePin, platform)} onClick={() => { workspace.promoteCandidate(); focusComparison() }}>晋级候选</button>}
      {pair && <button type="button" className="button" disabled={blocked || !workspace.current} title={formatShortcut(shortcuts.burst, platform)} onClick={openBurst}>当前连拍</button>}
      <button type="button" className="button view-rotate" aria-label="逆时针旋转" disabled={blocked || !target}
        title={`逆时针旋转（${formatShortcut(shortcuts.rotateLeft, platform)}）`} onClick={() => rotate(-90)}>↶</button>
      <button type="button" className="button view-rotate" aria-label="顺时针旋转" disabled={blocked || !target}
        title={`顺时针旋转（${formatShortcut(shortcuts.rotateRight, platform)}）`} onClick={() => rotate(90)}>↷</button>
      <button type="button" className="button" aria-pressed={info} title={formatShortcut(shortcuts.info, platform)} onClick={toggleInfo}>拍摄信息</button>
      <button type="button" className="button" aria-pressed={clipping} title={formatShortcut(shortcuts.clipping, platform)} onClick={toggleClipping}>高光／暗部</button>
      <button type="button" className="button" aria-pressed={preferences.sharpness} disabled={blocked}
        onClick={() => void workspace.savePreferences({ sharpness: !preferences.sharpness }).catch((error) => workspace.toast(error.message, 'error'))}>锐度参考</button>
      {!workspace.starMode && <>
        {workspace.canExportXmp && <button type="button" className="button" disabled={blocked} onClick={workspace.exportXmp}>导出 XMP</button>}
        <button type="button" className="button" aria-pressed={preferences.commitMode === 'staged'} disabled={blocked} onClick={workspace.toggleStaging}>暂存模式</button>
      </>}
    </div>
  </div>
}

export function StageBar({ workspace, requestClear }) {
  if (!workspace.stage.items.length || workspace.stage.recovered) return null
  const { deletes, favorites, copies } = stageSummary(workspace.stage)
  if (workspace.starMode) {
    return <p className="stage-hint" role="status">还有 {deletes + favorites + copies} 项待提交，返回文件管理执行。</p>
  }
  const committing = workspace.working === '提交暂存'
  const progress = committing && workspace.progress
  return <div className="stage-bar" aria-label="待提交变更">
    <div className="stage-summary" aria-live="polite">
      <span>待移入最近删除 {deletes} 张</span><span>待变更收藏 {favorites} 张</span><span>待分组复制 {copies} 次</span>
      {progress && <progress aria-label="提交进度" value={progress.done} max={Math.max(1, progress.total)} />}
    </div>
    <div className="stage-buttons">
      <button type="button" className="button" disabled={workspace.deleting} onClick={requestClear}>清空暂存</button>
      <button type="button" className="button button--primary" disabled={workspace.deleting} onClick={workspace.commitStaged}
        title={`执行变更（${formatShortcut(workspace.shortcuts.commitStaging, platform)}）`}>
        {committing ? '正在执行…' : '执行变更'}<kbd>{formatShortcut(workspace.shortcuts.commitStaging, platform)}</kbd>
      </button>
    </div>
  </div>
}

export function Notices({ notices, dismiss }) {
  return (
    <div className="notices" aria-live="polite" aria-relevant="additions text">
      {notices.map(({ id, message, tone }) => (
        <div className={`notice notice--${tone}`} key={id}>
          <Icon name={tone === 'success' ? 'check' : tone === 'error' ? 'warning' : 'folder'} size={18} />
          <span>{message}</span>
          <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => dismiss(id)}><Icon name="close" size={15} /></button>
        </div>
      ))}
    </div>
  )
}
