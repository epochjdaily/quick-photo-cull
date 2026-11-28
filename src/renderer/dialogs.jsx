import { useLayoutEffect, useRef, useState } from 'react'
import { DEFAULT_SHORTCUTS, formatShortcut, shortcutFromEvent, SHORTCUT_ACTIONS, validateShortcuts } from '../shared/shortcuts.js'
import { Icon } from './icons.jsx'
import { DIGITS, SHORTCUT_NAMES } from './workspace-controls.jsx'

const platform = navigator.platform

function getMessage(error) {
  return (error?.message || String(error)).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
}

function Dialog({ title, className = '', busy, onClose, children }) {
  const ref = useRef(null)

  useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    dialog.querySelector('[data-initial-focus]')?.focus()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  return (
    <dialog ref={ref} className={`dialog ${className}`} aria-labelledby="settings-title" onCancel={(event) => {
      event.preventDefault()
      if (!busy) onClose()
    }}>
      <header className="dialog-header">
        <h2 id="settings-title">{title}</h2>
        <button type="button" className="icon-button" aria-label="关闭设置" disabled={busy} onClick={onClose}><Icon name="close" /></button>
      </header>
      {children}
    </dialog>
  )
}

export function ShortcutDialog({ values, onSave, onClose }) {
  const [draft, setDraft] = useState(values)
  const [capturing, setCapturing] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  function record(event, action) {
    if (capturing !== action || event.key === 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') {
      setCapturing(null)
      return
    }
    if (event.repeat) return
    const shortcut = shortcutFromEvent(event)
    if (!shortcut) return
    setDraft((current) => ({ ...current, [action]: shortcut }))
    setCapturing(null)
    setError('')
  }

  async function persist(valuesToSave) {
    if (saving) return
    setCapturing(null)
    setError('')
    setSaving(true)
    try {
      await onSave(validateShortcuts(valuesToSave))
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
                <button type="button" className={`button record-key ${capturing === action ? 'record-key--active' : ''}`}
                  aria-label={`录入${SHORTCUT_NAMES[action]}快捷键`} disabled={saving}
                  onClick={() => { setCapturing(action); setError('') }}
                  onBlur={() => setCapturing((value) => value === action ? null : value)}
                  onKeyDown={(event) => record(event, action)}>
                  {capturing === action ? '请按键…' : <kbd>{formatShortcut(draft[action], platform)}</kbd>}
                </button>
              </div>
            ))}
          </div>
          <p className="dialog-note">单独按 <kbd>0–9</kbd> 用于照片分组。</p>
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

export function GroupsDialog({ initial, focusDigit, chooseOutputFolder, onSave, onClose }) {
  const [outputRoot, setOutputRoot] = useState(initial.outputRoot)
  const [bindings, setBindings] = useState(initial.bindings)
  const [choosing, setChoosing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const busy = choosing || saving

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
    const filled = Object.fromEntries(DIGITS.filter((digit) => bindings[digit]?.trim())
      .map((digit) => [digit, bindings[digit].trim()]))
    if (Object.keys(filled).length && !outputRoot) {
      setError('请选择用于存放分组的输出文件夹。')
      return
    }

    setSaving(true)
    try {
      await onSave({ outputRoot, bindings: filled })
      onClose()
    } catch (failure) {
      setError(getMessage(failure))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog title="编辑数字分组" busy={busy} onClose={onClose} className="groups-dialog">
      <form noValidate onSubmit={persist}>
        <div className="dialog-body">
          <div className="dialog-folder">
            <div><span>输出文件夹</span><strong title={outputRoot}>{outputRoot || '尚未选择'}</strong></div>
            <button type="button" className="button" onClick={choose} disabled={busy}><Icon name="folder" size={17} />选择文件夹</button>
          </div>
          <p className="dialog-intro">为数字填写子文件夹名称。留空的数字不分组。</p>
          <div className="group-edit-grid">
            {DIGITS.map((digit) => (
              <label className="group-edit-row" key={digit}>
                <kbd aria-hidden="true">{digit}</kbd>
                <input type="text" aria-label={`数字 ${digit} 的文件夹名`} data-initial-focus={focusDigit === digit ? '' : undefined}
                  placeholder="文件夹名" value={bindings[digit] ?? ''} autoComplete="off" spellCheck={false} disabled={busy}
                  onChange={(event) => {
                    setBindings((values) => ({ ...values, [digit]: event.target.value }))
                    setError('')
                  }} />
              </label>
            ))}
          </div>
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
