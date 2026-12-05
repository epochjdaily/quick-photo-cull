import { useId, useRef, useState } from 'react'
import { formatShortcut, resolveShortcutAction, SHORTCUT_NAMES, shortcutAlias, shortcutFromEvent } from '../shared/shortcuts.js'
import { Dialog } from './dialogs.jsx'
import { Icon } from './icons.jsx'
import './help-panel.css'

const platform = navigator.platform
const scopeLabels = { pair: '双图初筛', batch: '多图精选', recent: '最近删除', favorites: '收藏文件夹' }
const shortcutSections = [
  ['常用操作', ['openFolder', 'refresh', 'help', 'immersive', 'previous', 'next', 'delete', 'favorite', 'undo',
    'rotateRight', 'rotateLeft', 'info', 'clipping', 'commitStaging']],
  ['双图初筛', ['pairZoom', 'deleteLeft', 'pin', 'promotePin', 'burst']],
  ['多图精选', ['batchUp', 'batchDown', 'batchSelect', 'batchConfirm', 'batchKeepOnly']],
]
const helpTabs = ['快捷键速查', '功能与流程说明']
const fileActions = new Set(['delete', 'deleteLeft', 'favorite', 'commitStaging'])
const startKeys = ['openFolder', 'previous', 'next', 'delete', 'favorite', 'undo']
const workflows = [
  ['按三轮星级选片', '打开「星级选片」，1 星通过初筛、2 星标为值得精修、3 星确认采用原图。可仅看 RAW 或 JPG，最后在「导出原图」按精确星级或最低星级复制。'],
  ['先快速初筛，再做多图精选', '在双图中逐张比较、收藏和归类。打开归类子目录后切换到多图精选，可用整组缩放查看同一部位。双击最满意的照片后，本组其余原图移入最近删除，并进入下一组。'],
  ['固定左图作参考', '把满意的照片锁在左侧，方向键只切换右侧候选。候选更好时可以晋升为新参考。锁定时用 Tab 在两个画面之间切换操作焦点。'],
  ['恢复移走的照片', '删除会把原件移进当前目录的最近删除，可以在应用内恢复。清空时由应用核验登记的照片并送入系统回收站或废纸篓。'],
  ['选择什么时候改动文件', '即时模式适合在本机快速操作。外接硬盘、读卡器或网络盘较慢时，可先暂存，核对删除、收藏和分组标记后统一提交。'],
  ['一起处理 RAW 与 JPG', '同一目录下的同名 RAW 与 JPG 默认合并显示，删除和恢复一起处理。收藏和分组复制的格式范围可在设置中调整。'],
  ['选择独立副本或硬链接', '复制默认生成独立副本。同卷硬链接共享文件内容，适合节省磁盘空间。用后期软件原地修改其中一份时，其他链接的内容也会改变。'],
]

function Keycap({ shortcut }) {
  return <kbd>{shortcut === 'Shift+/' ? '?' : formatShortcut(shortcut, platform)}</kbd>
}

function ShortcutKeys({ action, workspace, scope }) {
  const alias = shortcutAlias(action, workspace.shortcuts, workspace.groups, scope)
  return <span className="help-keys"><Keycap shortcut={workspace.shortcuts[action]} />
    {alias && <Keycap shortcut={alias} />}
  </span>
}

export function RecentFolderList({ folders, onOpen, onRemove }) {
  if (!folders?.length) return <p className="recent-folders-empty">打开过的文件夹会显示在这里。</p>
  return <ul className="recent-folders-list">
    {folders.map(({ path, progress, available }) => {
      const name = path.split(/[\\/]/).filter(Boolean).at(-1) || path
      return <li key={path} className="recent-folder">
        <button type="button" className="recent-folder-open" title={path} onClick={() => onOpen(path)}>
          <Icon name="folder" size={18} />
          <span className="recent-folder-caption"><strong>{name}</strong><span>{path}</span></span>
          <span className="recent-folder-progress">{available === false ? '目录已不可用' : progress?.total ? `${progress.index} / ${progress.total}` : '待筛选'}</span>
        </button>
        <button type="button" className="icon-button recent-folder-remove" title="从最近打开中移除"
          aria-label={`从最近打开中移除 ${name}`} onClick={() => onRemove(path)}><Icon name="close" size={15} /></button>
      </li>
    })}
  </ul>
}

export function StartGuide({ workspace, onOpen, onRecent, onRemoveRecent, onHelp }) {
  const heading = useId()
  return <section className="start-guide" aria-labelledby={heading}>
    <div className="start-guide-inner">
      <div className="start-guide-intro">
        <Icon name="image" size={30} />
        <h1 id={heading}>开始选图</h1>
        <p>打开或拖入照片文件夹，即可在这里对照筛选。</p>
        <div className="start-guide-actions">
          <button type="button" className="button button--primary" onClick={onOpen}><Icon name="folder" size={17} />打开文件夹</button>
          <button type="button" className="button button--quiet" onClick={onHelp}>查看操作说明</button>
        </div>
      </div>
      <div className="start-guide-columns">
        <section className="start-guide-steps">
          <h2>三步开始</h2>
          <ol>
            <li>打开要筛选的照片文件夹。</li>
            <li>打开「星级选片」，用双图或多图视图比较。</li>
            <li>逐轮标记 1–3 星，再按星级导出原图。</li>
          </ol>
          <dl className="start-guide-keys">{startKeys.map((action) => <div key={action}>
            <dt><Keycap shortcut={workspace.shortcuts[action]} /></dt><dd>{SHORTCUT_NAMES[action].split(' / ')[0]}</dd>
          </div>)}</dl>
        </section>
        <section className="start-guide-recent">
          <h2>最近打开的文件夹</h2>
          <RecentFolderList folders={workspace.recentFolders} onOpen={onRecent} onRemove={onRemoveRecent} />
        </section>
      </div>
    </div>
  </section>
}

export function HelpPanel({ workspace, onClose }) {
  const [tab, setTab] = useState(0)
  const tabBase = useId()
  const tabs = useRef(null)
  const scope = workspace.manager?.kind ?? workspace.mode ?? 'pair'
  const browsing = scope === 'pair' || scope === 'batch'
  const groups = workspace.groups
  const groupKeys = (groups.order ?? Object.keys(groups.bindings)).filter((key) => groups.bindings[key])

  function handleKey(event) {
    const key = shortcutFromEvent(event)
    if (key && (key === workspace.shortcuts.help || key === shortcutAlias('help', workspace.shortcuts, groups, scope))) {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) onClose()
    }
  }

  function navigateTabs(event) {
    let nextTab
    if (event.key === 'Home') nextTab = 0
    else if (event.key === 'End') nextTab = helpTabs.length - 1
    else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') nextTab = 1 - tab
    else return
    event.preventDefault()
    setTab(nextTab)
    tabs.current.children[nextTab].focus()
  }

  return <Dialog title="操作说明与快捷键" closeLabel="关闭操作说明" onClose={onClose} onKeyDown={handleKey} className="help-dialog">
    <div className="help-tabs" role="tablist" aria-label="说明内容" onKeyDown={navigateTabs} ref={tabs}>
      {helpTabs.map((label, index) => <button type="button" key={label} role="tab" id={`${tabBase}-tab-${index}`}
        aria-selected={tab === index} aria-controls={`${tabBase}-content-${index}`} tabIndex={tab === index ? 0 : -1}
        data-initial-focus={index === 0 ? '' : undefined} onClick={() => setTab(index)}>{label}</button>)}
    </div>
    <div className="dialog-body help-content" id={`${tabBase}-content-0`} role="tabpanel"
      aria-labelledby={`${tabBase}-tab-0`} hidden={tab !== 0} tabIndex={0}>
      <p className="help-current">当前界面 <strong>{workspace.starMode ? '星级选片' : scopeLabels[scope]}</strong></p>
      <div className="help-shortcuts">
        {workspace.starMode && <section>
          <h3>星级选片</h3>
          <dl>
            <div className="help-action-current"><dt>清除评级、设为 1–3 星</dt><dd><kbd>0–3</kbd></dd></div>
            <div className="help-action-current"><dt>跳过或保留当前星级</dt><dd><Keycap shortcut={workspace.shortcuts.delete} /></dd></div>
          </dl>
        </section>}
        {shortcutSections.map(([heading, actions]) => <section key={heading}>
          <h3>{heading}</h3>
          <dl>{actions.filter((action) => !workspace.starMode || !fileActions.has(action)).map((action) => {
            const key = workspace.shortcuts[action]
            const active = resolveShortcutAction(workspace.shortcuts, key, scope) === action
            return <div key={action} className={active ? 'help-action-current' : ''}>
              <dt>{SHORTCUT_NAMES[action]}</dt><dd><ShortcutKeys action={action} workspace={workspace} scope={scope} /></dd>
            </div>
          })}</dl>
        </section>)}
        {!workspace.starMode && <section>
          <h3>当前目录的分组</h3>
          {groupKeys.length ? <dl>{groupKeys.map((key) => <div key={key} className={browsing ? 'help-action-current' : ''}>
            <dt>{groups.bindings[key]}</dt><dd><Keycap shortcut={key} /></dd>
          </div>)}</dl> : <p>在「编辑分组」中为照片设置目标子文件夹和快捷键。</p>}
        </section>}
      </div>
    </div>
    <div className="dialog-body help-content" id={`${tabBase}-content-1`} role="tabpanel"
      aria-labelledby={`${tabBase}-tab-1`} hidden={tab !== 1} tabIndex={0}>
      <div className="help-workflows">{workflows.map(([title, description]) => <section key={title}>
        <h3>{title}</h3><p>{description}</p>
      </section>)}</div>
    </div>
  </Dialog>
}
