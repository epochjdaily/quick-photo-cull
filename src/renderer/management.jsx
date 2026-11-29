import { useState } from 'react'
import { Dialog } from './dialogs.jsx'
import { Icon } from './icons.jsx'

const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function formatDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : dates.format(date)
}

function ManagedThumbnail({ entry }) {
  const [failed, setFailed] = useState(false)
  const url = entry.thumbnailUrl || entry.url
  return <div className="managed-thumbnail">
    {url && !failed
      ? <img src={url} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
      : <Icon name={entry.available === false ? 'warning' : 'image'} size={24} />}
  </div>
}

export function ManagementView({ manager, busy, onBack, restore, clear, openFavoritesFolder, syncFavorites }) {
  const [selected, setSelected] = useState({})
  const [confirm, setConfirm] = useState(false)
  const { kind, entries = [], folderPath, sourcePath, loading, error, pendingCount = 0, exists } = manager
  const deleting = kind === 'recent'
  const title = deleting ? '最近删除' : '收藏文件夹'
  const actionable = entries.filter((entry) => entry.available !== false)
  const ids = actionable.filter((entry) => selected[entry.id]).map((entry) => entry.id)
  const folder = folderPath || sourcePath

  async function restoreEntries(idsToRestore) {
    await restore(idsToRestore)
    setSelected((values) => Object.fromEntries(Object.entries(values).filter(([id]) => !idsToRestore.includes(id))))
  }

  return <main className="management-view" aria-label={title}>
    <div className="management-heading">
      <button className="button" type="button" onClick={onBack} disabled={busy}><Icon name="left" size={18} />返回选片</button>
      <div className="management-title"><h2>{title}</h2><span title={folder}>{folder}</span></div>
      {deleting ? <div className="management-actions">
        <button className="button" type="button" onClick={() => restoreEntries(actionable.map((entry) => entry.id))} disabled={busy || !actionable.length}>恢复全部</button>
        <button className="button button--primary" type="button" onClick={() => restoreEntries(ids)} disabled={busy || !ids.length}>恢复所选{ids.length > 0 && `（${ids.length}）`}</button>
        <button className="button management-clear" type="button" onClick={() => setConfirm(true)} disabled={busy || !(exists ?? entries.length)}><Icon name="trash" size={18} />清空最近删除</button>
      </div> : <div className="management-actions">
        {pendingCount > 0 && <button className="button" type="button" onClick={syncFavorites} disabled={busy}>重试同步（{pendingCount}）</button>}
        <button className="button button--primary" type="button" onClick={openFavoritesFolder} disabled={busy}><Icon name="folder" size={18} />打开实际文件夹</button>
      </div>}
    </div>
    {pendingCount > 0 && !deleting && <p className="management-message" role="status"><Icon name="warning" size={18} />还有 {pendingCount} 张照片的收藏副本待同步。</p>}
    {error && <p className="management-message management-message--error" role="alert"><Icon name="warning" size={18} />{error}</p>}
    {loading ? <div className="management-empty"><span className="busy-spinner" />正在读取{title}…</div> : entries.length ? (
      <div className="managed-list" aria-label={`${title}照片`}>
        {entries.map((entry) => <article className="managed-row" key={`${entry.id}:${entry.thumbnailUrl || entry.url || ''}`}>
          {deleting && <input type="checkbox" aria-label={`选择 ${entry.name}`} checked={Boolean(selected[entry.id])}
            disabled={busy || entry.available === false}
            onChange={(event) => { const checked = event.target.checked; setSelected((old) => ({ ...old, [entry.id]: checked })) }} />}
          <ManagedThumbnail entry={entry} />
          <div className="managed-file"><strong>{entry.name}</strong><span title={entry.path}>{entry.path || entry.originalPath}</span>
            {entry.originalPath && entry.originalPath !== entry.path && <small title={entry.originalPath}>原位置 {entry.originalPath}</small>}
            {entry.available === false && <small className="managed-warning">{entry.reason || '无法核验此照片'}</small>}
          </div>
          {deleting && <time className="managed-time">{formatDate(entry.movedAt)}</time>}
        </article>)}
      </div>
    ) : <div className="management-empty"><Icon name={deleting ? 'trash' : 'star'} size={31} />{deleting ? '暂无删除记录' : '暂无收藏照片'}</div>}
    {confirm && <Dialog title="清空最近删除" busy={busy} onClose={() => setConfirm(false)}>
      <div className="dialog-body">
        <p>此目录登记了 {entries.length} 张待删除照片。可核验的照片会移入系统回收站或废纸篓。</p>
        <p className="managed-confirm-path">{folder}</p>
      </div>
      <footer className="dialog-footer dialog-footer--end">
        <button className="button" type="button" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
        <button className="button button--danger" type="button" disabled={busy} onClick={async () => { await clear(); setConfirm(false) }}>确认清空</button>
      </footer>
    </Dialog>}
  </main>
}
