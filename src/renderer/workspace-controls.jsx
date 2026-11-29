import { useLayoutEffect, useRef, useState } from 'react'
import { DEFAULT_GROUP_ORDER, formatShortcut } from '../shared/shortcuts.js'
import { Icon } from './icons.jsx'

export const SHORTCUT_NAMES = {
  openFolder: '打开文件夹',
  previous: '上一张',
  next: '下一张',
  delete: '删除',
  favorite: '收藏',
  undo: '撤销',
  batchUp: '多图焦点向上',
  batchDown: '多图焦点向下',
  batchSelect: '多图勾选保留',
  batchConfirm: '确认本组',
}

const platform = navigator.platform

function Toolbutton({ icon, text, shortcut, primary, className = '', pressed, ...props }) {
  const title = shortcut ? `${text}（${formatShortcut(shortcut, platform)}）` : text
  return (
    <button type="button" className={`button toolbar-button ${primary ? 'button--primary' : ''} ${className}`}
      title={title} aria-label={text} aria-pressed={pressed} {...props}>
      {icon && <Icon name={icon} size={20} filled={icon === 'star' && pressed} />}
      <span>{text}</span>
    </button>
  )
}

export function Toolbar({ workspace, zoom, openFolder, fit, actual, showShortcuts }) {
  const { current, path, index, photos, shortcuts, opening, deleting, canOperate, navigate, mode, manager, target } = workspace
  const pair = mode === 'pair' && !manager
  const batch = mode === 'batch' && !manager
  return (
    <header className="toolbar">
      <h1>快速选图</h1>
      <div className="source-path" title={path ?? '未打开源文件夹'}>
        <Icon name="folder" />
        <span className="source-path__label">当前文件夹</span>
        <span className="source-path__value">{path || '未打开'}</span>
      </div>
      <div className="toolbar-actions" role="group" aria-label="照片操作">
        <Toolbutton primary icon="folder" text="打开文件夹" shortcut={shortcuts.openFolder}
          className="toolbar-button--open" onClick={openFolder} disabled={opening || deleting} />
        {pair && <>
          <Toolbutton icon="left" text="上一张" shortcut={shortcuts.previous} onClick={() => navigate(-1)} disabled={opening || deleting || index === 0} />
          <Toolbutton icon="right" text="下一张" shortcut={shortcuts.next} onClick={() => navigate(1)} disabled={opening || deleting || index >= photos.length - 1} />
        </>}
        {(pair || batch) && <>
          <Toolbutton icon="star" text={target?.favorite ? '取消收藏' : '收藏'} shortcut={shortcuts.favorite} onClick={() => workspace.favoriteCurrent()}
            disabled={!canOperate} pressed={Boolean(target?.favorite)} />
          <Toolbutton icon="trash" text={pair ? '删除' : '标记待移走'} shortcut={shortcuts.delete}
            onClick={() => pair ? workspace.deleteCurrent() : workspace.changeDraft(target?.id, 'remove')} disabled={!canOperate} />
        </>}
        {pair && <>
          <Toolbutton icon="fit" text="适应" onClick={fit} disabled={!current} pressed={zoom.base === 'fit' && zoom.factor === 1} />
          <Toolbutton text="100%" onClick={actual} disabled={!current} pressed={zoom.base === 'pixels' && zoom.factor === 1} />
        </>}
        <Toolbutton icon="keyboard" text="快捷键" onClick={showShortcuts} disabled={opening || deleting} />
      </div>
    </header>
  )
}

export function WorkflowBar({ workspace, back, groupsOpen, toggleGroups }) {
  const { path, mode, manager, opening, deleting, undo, undoing, shortcuts } = workspace
  const blocked = opening || deleting || !path
  const undoKey = formatShortcut(shortcuts.undo, platform)
  return <div className="workflow-bar" aria-label="选片模式和文件管理">
    <div className="workflow-modes" role="group" aria-label="选片模式">
      {workspace.hasBackFolder && <button type="button" className="button" onClick={back} disabled={blocked}><Icon name="left" size={16} />返回源目录</button>}
      <button type="button" className="button" aria-pressed={!manager && mode === 'pair'} onClick={() => workspace.setMode('pair')} disabled={blocked}>双图初筛</button>
      <button type="button" className="button" aria-pressed={!manager && mode === 'batch'} onClick={() => workspace.setMode('batch')} disabled={blocked}>多图精选</button>
      {!manager && mode === 'batch' && <button type="button" className="button" aria-expanded={groupsOpen} onClick={toggleGroups} disabled={blocked}>分组面板</button>}
    </div>
    <div className="workflow-management">
      <button type="button" className="button" aria-pressed={manager?.kind === 'recent'} onClick={() => workspace.openManager('recent')} disabled={blocked}>最近删除</button>
      <button type="button" className="button" aria-pressed={manager?.kind === 'favorites'} onClick={() => workspace.openManager('favorites')} disabled={blocked}>收藏文件夹</button>
      <button type="button" className="button workflow-undo" onClick={workspace.undoLast}
        disabled={!undo || undoing || opening || manager?.kind === 'favorites'} title={undo?.label ? undo.label + ' · ' + undoKey : undoKey}>
        撤销{undoKey && <kbd aria-hidden="true">{undoKey}</kbd>}
      </button>
      {undo && <span className="workflow-undo-label" title={undo.label}>{undo.pending ? '处理中 · ' : ''}{undo.label}</span>}
    </div>
  </div>
}

const GROUP_STATUS = { pending: '正在复制', copied: '已归类', exists: '已归类', failed: '复制失败' }

export function GroupPanel({ workspace, configure, openGroup, onClose }) {
  const { path, groups, canOperate, opening, deleting, getCopyStatus } = workspace
  const locked = opening || deleting || !path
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
                title={status ? `${folder} · ${GROUP_STATUS[status]}` : label}
                aria-label={status ? `${label}，${GROUP_STATUS[status]}` : label}
                onClick={folder ? () => workspace.groupCurrent(shortcut) : () => configure(shortcut)}>
                <kbd title={keycap}>{keycap}</kbd>
                <span className={folder ? 'group-name' : 'group-name group-name--unbound'}>{folder || '未绑定'}</span>
                {applied && <span className="group-state group-state--done"><Icon name="check" size={17} /></span>}
                {status === 'pending' && <span className="busy-spinner group-state" aria-hidden="true" />}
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

function Thumbnail({ photo, onClick, disabled }) {
  const [status, setStatus] = useState('loading')
  return (
    <button type="button" className="thumbnail" disabled={disabled} onClick={() => onClick(photo.id)}
      aria-label={`跳至 ${photo.name}`} title={photo.name}>
      <div className="thumbnail-image">
        {status !== 'failed' && <img src={photo.thumbnailUrl || photo.url} alt="" draggable={false}
          decoding="async" fetchPriority="low" onLoad={() => setStatus('ready')} onError={() => setStatus('failed')}
          className={status === 'loading' ? 'thumbnail-image__loading' : ''} />}
        {status === 'loading' && <span className="busy-spinner" aria-hidden="true" />}
        {status === 'failed' && <Icon name="warning" size={26} />}
      </div>
      <span className="thumbnail-name">{photo.name}</span>
    </button>
  )
}

export function ThumbnailRail({ photos, index, disabled, onSelect }) {
  const upcoming = photos.slice(index + 1, index + 6)
  const list = useRef(null)
  const currentId = photos[index]?.id
  useLayoutEffect(() => { list.current.scrollTop = 0 }, [currentId])
  return (
    <aside className="side-panel thumbnail-panel" aria-label="后续照片">
      <header className="side-heading"><h2>后续照片</h2></header>
      <div className="thumbnail-list" ref={list}>
        {upcoming.map((photo) => <Thumbnail key={photo.id} photo={photo} disabled={disabled} onClick={onSelect} />)}
        {photos.length > 0 && upcoming.length === 0 && <p className="thumbnail-empty">已到最后一张</p>}
      </div>
    </aside>
  )
}

export function StatusBar({ workspace, favoriteCount }) {
  const { path, index, photos, target, shortcuts, working, groups, getCopyStatus, mode, batch, manager } = workspace
  const applied = target ? Object.keys(groups.bindings).filter((shortcut) => ['copied', 'exists'].includes(getCopyStatus(shortcut))) : []
  const appliedNames = applied.map((shortcut) => groups.bindings[shortcut]).join('、')
  const deleteKey = formatShortcut(shortcuts.delete, platform)
  const favoriteKey = formatShortcut(shortcuts.favorite, platform)
  return (
    <footer className="status-bar">
      <div className="status-details" aria-live="polite">
        <span>{manager ? (manager.kind === 'recent' ? '最近删除' : '收藏文件夹') : mode === 'batch' && path
          ? `第 ${batch.number} 组 / 每组 ${batch.size} 张` : target ? `第 ${index + 1} 张 / 共 ${photos.length} 张` : path ? '共 0 张' : '未打开文件夹'}</span>
        {path && <span className="status-detail">已收藏 {favoriteCount} 张</span>}
        {appliedNames && <span className="status-detail status-detail--groups" title={appliedNames}>已归类 {appliedNames}</span>}
        {working && <span className="status-detail status-detail--working"><span className="busy-spinner" aria-hidden="true" />正在{working}…</span>}
      </div>
      <div className="shortcut-hints" aria-label="常用快捷键">
        {!manager && <>
          <span><kbd title={deleteKey}>{deleteKey}</kbd><span>{mode === 'batch' ? '待移走' : '删除'}</span></span>
          <span><kbd title={favoriteKey}>{favoriteKey}</kbd><span>收藏</span></span>
        </>}
      </div>
    </footer>
  )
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
