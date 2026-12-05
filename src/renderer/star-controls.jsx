import { useEffect, useRef, useState } from 'react'
import { Dialog, getMessage } from './dialogs.jsx'

const rounds = [
  { id: 'first', stars: 1, name: '初筛', promote: '初筛通过', keep: '跳过' },
  { id: 'second', stars: 2, name: '二筛', promote: '值得精修', keep: '保留 1 星' },
  { id: 'third', stars: 3, name: '三筛', promote: '确认定稿', keep: '保留 2 星' },
]

export function StarControls({ workspace }) {
  const { starStage, starCounts, starFilter, starBusy, target, canRate, opening, refreshing } = workspace
  const round = rounds.find((item) => item.id === starStage)
  const disabled = opening || refreshing || starBusy
  return <section className="star-controls" aria-label="星级选片流程">
    <div className="star-controls__group" role="group" aria-label="筛选轮次">
      {rounds.map((item) => <button key={item.id} type="button" className="button" aria-pressed={starStage === item.id}
        disabled={disabled} onClick={() => workspace.setStarStage(item.id)}>
        {item.name} <span className="star-controls__count">{starCounts?.[item.id] ?? 0}</span>
      </button>)}
      <button type="button" className="button" aria-pressed={starStage === 'all'} disabled={disabled}
        onClick={() => workspace.setStarStage('all')}>全部照片</button>
    </div>
    <div className="star-controls__group">
      {starStage === 'all' && <label className="star-filter"><span>星级</span>
        <select aria-label="按星级筛选" value={starFilter} disabled={disabled} onChange={(event) => workspace.setStarFilter(event.target.value)}>
          <option value="all">全部星级</option>
          <option value="unrated">未评级</option>
          <option value="skipped">已跳过</option>
          {[1, 2, 3].map((stars) => <option key={stars} value={String(stars)}>恰好 {stars} 星</option>)}
          {[1, 2, 3].map((stars) => <option key={stars} value={stars + '+'}>至少 {stars} 星</option>)}
        </select></label>}
      {round && <>
        <button type="button" className="button button--primary" disabled={disabled || !canRate}
          onClick={() => workspace.rateCurrent(round.stars)}>{round.promote}<kbd>{round.stars}★</kbd></button>
        <button type="button" className="button" disabled={disabled || !canRate}
          onClick={() => workspace.reviewCurrent()}>{round.keep}</button>
      </>}
      {!round && [1, 2, 3].map((stars) => <button key={stars} type="button" className="button" aria-label={`评为 ${stars} 星`}
        aria-pressed={target?.rating === stars} disabled={disabled || !canRate} onClick={() => workspace.rateCurrent(stars)}>{stars}★</button>)}
      <button type="button" className="button" title="清除评分（0）" disabled={disabled || !canRate || (!target?.rating && !target?.skipped)}
        onClick={() => workspace.rateCurrent(0)}>清除评分</button>
    </div>
  </section>
}

export function StarEmpty({ workspace }) {
  const { starStage, viewOptions, photos, unfilteredStarMatches } = workspace
  const next = starStage === 'first' ? 'second' : starStage === 'second' ? 'third' : 'all'
  const nextRound = rounds.find((round) => round.id === next)
  const format = { raw: '仅 RAW', jpg: '仅 JPG' }[viewOptions.format]
  const otherFormats = Boolean(format && !photos.length && unfilteredStarMatches > 0)
  return <div className="folder-placeholder">
    <div className="folder-placeholder__contents">
      <h2>{starStage === 'all' ? '没有符合条件的照片' : '本轮暂无待筛照片'}</h2>
      {format && <p>当前范围：{format}</p>}
      <div className="star-controls__group">
        {format && <button type="button" className={otherFormats ? 'button button--primary' : 'button'} onClick={() => workspace.changeView({ format: 'all' })}>显示全部格式</button>}
        {starStage === 'all' && workspace.starFilter !== 'all' && <button type="button" className="button" onClick={() => workspace.setStarFilter('all')}>清除星级筛选</button>}
        {starStage !== 'all' && !photos.length && <button type="button" className={otherFormats ? 'button' : 'button button--primary'}
          onClick={() => workspace.setStarStage(next)}>{nextRound ? `进入${nextRound.name}` : '查看全部照片'}</button>}
      </div>
    </div>
  </div>
}

export function OriginalExportDialog({ api, onClose }) {
  const [rating, setRating] = useState(3)
  const [condition, setCondition] = useState('exact')
  const [format, setFormat] = useState('all')
  const [preview, setPreview] = useState(null)
  const [previewRevision, setPreviewRevision] = useState(0)
  const [progress, setProgress] = useState(null)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [canceling, setCanceling] = useState(false)
  const [showFiles, setShowFiles] = useState(false)
  const running = useRef(false)
  const filterKey = `${condition}:${rating}:${format}`
  const activePreview = preview?.key === filterKey ? preview : null

  useEffect(() => {
    let active = true
    api.previewOriginalExport({ condition, rating, format }).then((plan) => {
      if (active) setPreview({ key: filterKey, plan })
    }, (failure) => {
      if (active) setPreview({ key: filterKey, error: getMessage(failure) })
    })
    return () => { active = false }
  }, [api, condition, filterKey, format, previewRevision, rating])

  useEffect(() => api.onOriginalExportProgress?.((value) => {
    if (running.current) setProgress(value)
  }), [api])

  function change(setter, value) {
    setPreview(null)
    setResult(null)
    setError('')
    setter(value)
  }

  function reloadPreview() {
    setPreview(null)
    setPreviewRevision((previous) => previous + 1)
  }

  async function start(event) {
    event.preventDefault()
    if (running.current || !activePreview?.plan?.fileCount) return
    running.current = true
    setBusy(true)
    setError('')
    setProgress(null)
    let refreshPreview = true
    try {
      const response = await api.exportOriginals({ token: activePreview.plan.token })
      if (response?.completedCount != null) setResult(response)
      else if (response?.canceled) refreshPreview = false
    } catch (failure) {
      setResult(null)
      setError(getMessage(failure))
    } finally {
      running.current = false
      setBusy(false)
      setCanceling(false)
      if (refreshPreview) reloadPreview()
    }
  }

  async function cancelExport() {
    if (!running.current || canceling) return
    setCanceling(true)
    try {
      if (!await api.cancelOriginalExport()) setCanceling(false)
    } catch (failure) {
      setCanceling(false)
      setError(getMessage(failure))
    }
  }

  const plan = activePreview?.plan
  const skipped = plan?.skipped ?? []
  const failures = result?.failed ?? []
  return <Dialog title="导出原图" busy={busy} onClose={onClose} closeLabel="关闭导出窗口" className="original-export">
    <form onSubmit={start}>
      <div className="dialog-body original-export__body">
        <div className="original-export__options">
          <label>匹配方式<select data-initial-focus value={condition} disabled={busy} onChange={(event) => change(setCondition, event.target.value)}>
            <option value="exact">恰好</option><option value="at-least">至少</option>
          </select></label>
          <label>星级<select value={rating} disabled={busy} onChange={(event) => change(setRating, Number(event.target.value))}>
            {[1, 2, 3].map((stars) => <option key={stars} value={stars}>{stars} 星</option>)}
          </select></label>
          <label>原件格式<select value={format} disabled={busy} onChange={(event) => change(setFormat, event.target.value)}>
            <option value="all">全部原件</option><option value="raw">仅 RAW</option><option value="jpg">仅 JPG</option>
          </select></label>
        </div>
        <p role="status" className="original-export__summary">{plan ? `命中 ${plan.matchedCount} 张 · 可导出 ${plan.fileCount} 个文件 · 跳过 ${skipped.length} 张`
          : activePreview?.error ? '无法读取导出预览' : '正在计算导出范围…'}</p>
        {plan && (plan.items?.length || skipped.length) > 0 && <details onToggle={(event) => setShowFiles(event.currentTarget.open)}>
          <summary>查看文件明细</summary>
          {showFiles && <ul className="original-export__files">
            {plan.items?.map((item) => <li key={item.id} title={item.path}>{item.files.map((file) => file.name).join(' · ')}</li>)}
            {skipped.map((item) => <li key={item.id} title={item.path}>{item.name} · {item.reason}</li>)}
          </ul>}
        </details>}
        {busy && <div role="status">
          {progress ? <><progress aria-label="导出进度" max={progress.total || 1} value={progress.current} /> {progress.current} / {progress.total}</> : '等待选择输出文件夹…'}
        </div>}
        {result && !busy && <div role="status" className="original-export__result">
          <strong>{result.canceled ? '已停止 · ' : ''}完成 {result.completedCount} 张 · 失败 {failures.length} 张</strong>
          <p>本次跳过 {result.skipped?.length ?? 0} 张 · 新复制 {result.copiedCount} 个文件 · 复用 {result.reusedCount} 个文件</p>
          <p>{result.outputFolder}</p>
          {failures.length > 0 && <ul>{failures.map((failure) => <li key={failure.id ?? failure.path ?? failure.name}>
            {failure.name} · {failure.reason ?? failure.message ?? failure.error}
          </li>)}</ul>}
        </div>}
        {(error || activePreview?.error) && <p role="alert" className="dialog-error">{error || activePreview.error}</p>}
        {activePreview?.error && <button type="button" className="button" disabled={busy} onClick={reloadPreview}>重试导出预览</button>}
      </div>
      <footer className="dialog-footer dialog-footer--end">
        {busy && progress && api.cancelOriginalExport ? <button type="button" className="button" disabled={canceling || progress.current >= progress.total}
          onClick={cancelExport}>{canceling ? '正在停止…' : '停止导出'}</button>
          : <button type="button" className="button" disabled={busy} onClick={onClose}>关闭</button>}
        <button type="submit" className="button button--primary" disabled={busy || !plan?.fileCount}>选择文件夹并导出</button>
      </footer>
    </form>
  </Dialog>
}
