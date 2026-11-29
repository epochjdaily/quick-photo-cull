import { useId, useLayoutEffect, useRef, useState } from 'react'
import {
  DEFAULT_SHORTCUTS, DEFAULT_GROUP_ORDER, formatShortcut, shortcutFromEvent,
  SHORTCUT_ACTIONS, validateGroupShortcuts, validateShortcuts,
} from '../shared/shortcuts.js'
import { Icon } from './icons.jsx'
import { SHORTCUT_NAMES } from './workspace-controls.jsx'

const platform = navigator.platform

export function getMessage(error) {
  return (error?.message || String(error)).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
}

export function Dialog({ title, className = '', busy, onClose, children }) {
  const ref = useRef(null)
  const label = useId()

  useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    dialog.querySelector('[data-initial-focus]')?.focus()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  return (
    <dialog ref={ref} className={'dialog ' + className} aria-labelledby={label} onCancel={(event) => {
      event.preventDefault()
      if (!busy) onClose()
    }}>
      <header className="dialog-header">
        <h2 id={label}>{title}</h2>
        <button type="button" className="icon-button" aria-label="关闭设置" disabled={busy} onClick={onClose}><Icon name="close" /></button>
      </header>
      {children}
    </dialog>
  )
}

function RecordKey({ value, label, disabled, onChange }) {
  const [capturing, setCapturing] = useState(false)

  function record(event) {
    if (!capturing || event.key === 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') {
      setCapturing(false)
      return
    }
    if (event.repeat) return
    const shortcut = shortcutFromEvent(event)
    if (!shortcut) return
    onChange(shortcut)
    setCapturing(false)
  }

  return <button type="button" className={'button record-key' + (capturing ? ' record-key--active' : '')}
    aria-label={label} disabled={disabled} onClick={() => setCapturing(true)} onBlur={() => setCapturing(false)}
    onKeyDown={record}>
    {capturing ? '请按键…' : value ? <kbd>{formatShortcut(value, platform)}</kbd> : '录入键位'}
  </button>
}

export function ShortcutDialog({ values, groups, onSave, onClose }) {
  const [draft, setDraft] = useState(values)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function persist(valuesToSave) {
    if (saving) return
    setError('')
    setSaving(true)
    try {
      const clean = validateShortcuts(valuesToSave)
      if (groups) validateGroupShortcuts(groups, clean)
      await onSave(clean)
      onClose()
    } catch (failure) {
      setError(getMessage(failure))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog title="快捷键设置" busy={saving} onClose={onClose} className="shortcut-dialog">
      <form noValidate onSubmit={(event) => { event.preventDefault(); persist(draft) }}>
        <div className="dialog-body">
          <p className="dialog-intro">点击键位，再按下新的单键或组合键。</p>
          <div className="shortcut-grid">
            {SHORTCUT_ACTIONS.map((action) => (
              <div className="shortcut-row" key={action}>
                <span>{SHORTCUT_NAMES[action]}</span>
                <RecordKey label={'录入' + SHORTCUT_NAMES[action] + '快捷键'} value={draft[action]} disabled={saving}
                  onChange={(shortcut) => { setDraft((current) => ({ ...current, [action]: shortcut })); setError('') }} />
              </div>
            ))}
          </div>
          <p className="dialog-note">单独按数字键用于照片分组。分组键在当前目录的分组设置中修改。</p>
          {error && <p className="dialog-error" role="alert"><Icon name="warning" size={17} />{error}</p>}
        </div>
        <footer className="dialog-footer">
          <button type="button" className="button button--quiet" onClick={() => persist(DEFAULT_SHORTCUTS)} disabled={saving}>恢复默认</button>
          <div className="dialog-footer__actions">
            <button type="button" className="button" onClick={onClose} disabled={saving}>取消</button>
            <button type="submit" className="button button--primary" disabled={saving}>{saving ? '正在保存…' : '保存'}</button>
          </div>
        </footer>
      </form>
    </Dialog>
  )
}

export function GroupsDialog({ initial, focusShortcut, shortcuts, chooseOutputFolder, onSave, onClose }) {
  const [outputRoot, setOutputRoot] = useState(initial.outputRoot)
  const [rows, setRows] = useState(() => [...new Set([...(initial.order ?? DEFAULT_GROUP_ORDER), ...Object.keys(initial.bindings)])]
    .map((shortcut, index) => ({ id: index, shortcut, name: initial.bindings[shortcut] ?? '', canRemove: index >= DEFAULT_GROUP_ORDER.length })))
  const [choosing, setChoosing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const nextId = useRef(rows.length)
  const busy = choosing || saving

  function changeRow(id, patch) {
    setRows((current) => current.map((row) => row.id === id ? { ...row, ...patch } : row))
    setError('')
  }

  function addRow() {
    const id = nextId.current++
    setRows((current) => [...current, { id, shortcut: '', name: '', canRemove: true }])
  }

  async function choose() {
    setError('')
    setChoosing(true)
    try {
      const selected = await chooseOutputFolder()
      if (selected) setOutputRoot(selected)
    } catch (failure) {
      setError(getMessage(failure))
    } finally {
      setChoosing(false)
    }
  }

  async function persist(event) {
    event.preventDefault()
    if (busy) return
    setError('')
    const normalized = rows.map((row) => ({ ...row, name: row.name.trim() }))
    const incomplete = normalized.find((row) => row.name && !row.shortcut)
    const unnamed = normalized.find((row) => row.canRemove && row.shortcut && !row.name)
    const keys = normalized.map((row) => row.shortcut).filter(Boolean)
    const repeated = keys.find((key, index) => keys.indexOf(key) !== index)
    const bindings = Object.fromEntries(normalized.filter((row) => row.name && row.shortcut).map((row) => [row.shortcut, row.name]))

    if (incomplete || unnamed) {
      setError('请为新增分组填写文件夹名并录入快捷键。')
      return
    }
    if (repeated) {
      setError(formatShortcut(repeated, platform) + ' 已绑定到另一个分组。')
      return
    }
    if (Object.keys(bindings).length && !outputRoot) {
      setError('请选择用于存放分组的输出文件夹。')
      return
    }

    setSaving(true)
    try {
      await onSave(validateGroupShortcuts({ outputRoot, bindings, order: keys }, shortcuts))
      onClose()
    } catch (failure) {
      setError(getMessage(failure))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog title="编辑分组" busy={busy} onClose={onClose} className="groups-dialog">
      <form noValidate onSubmit={persist}>
        <div className="dialog-body">
          <div className="dialog-folder">
            <div><span>输出文件夹</span><strong title={outputRoot}>{outputRoot || '尚未选择'}</strong></div>
            <button type="button" className="button" onClick={choose} disabled={busy}><Icon name="folder" size={17} />选择文件夹</button>
          </div>
          <p className="dialog-intro">点击键位可重新绑定。填写子文件夹名称后启用该分组。</p>
          <div className="group-edit-grid group-edit-grid--record">
            {rows.map((row, index) => (
              <div className="group-edit-row" key={row.id}>
                <RecordKey label={'录入分组 ' + (row.name || (row.shortcut ? formatShortcut(row.shortcut, platform) : index + 1)) + ' 快捷键'}
                  value={row.shortcut} disabled={busy} onChange={(shortcut) => changeRow(row.id, { shortcut })} />
                <input type="text" aria-label={/^\d$/.test(row.shortcut) ? '数字 ' + row.shortcut + ' 的文件夹名' : '分组 ' + (index + 1) + ' 的文件夹名'}
                  data-initial-focus={focusShortcut && focusShortcut === row.shortcut ? '' : undefined}
                  placeholder="文件夹名" value={row.name} autoComplete="off" spellCheck={false} disabled={busy}
                  onChange={(event) => changeRow(row.id, { name: event.target.value })} />
                {row.canRemove && <button type="button" className="icon-button" aria-label={'移除分组 ' + (row.name || index + 1)}
                  disabled={busy} onClick={() => setRows((current) => current.filter((item) => item.id !== row.id))}><Icon name="close" size={16} /></button>}
              </div>
            ))}
          </div>
          <button type="button" className="button group-add" onClick={addRow} disabled={busy}>添加分组</button>
          {error && <p className="dialog-error" role="alert"><Icon name="warning" size={17} />{error}</p>}
        </div>
        <footer className="dialog-footer dialog-footer--end">
          <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="button button--primary" disabled={busy}>{saving ? '正在保存…' : '保存分组'}</button>
        </footer>
      </form>
    </Dialog>
  )
}
