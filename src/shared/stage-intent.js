export function stageActions({ action, id, shortcut, ids, keepIds, batchAction }) {
  if (action !== 'batch') return [{ action, id, shortcut }]
  const keep = new Set(keepIds)
  if (batchAction === 'favorite') {
    return ids.filter((member) => keep.has(member)).map((member) => ({ id: member, action: 'favorite', force: true }))
  }
  return ids.map((member) => ({ id: member, action: 'delete', force: !keep.has(member) }))
}

export function hasStageIntents({ markedDelete, favorite, targets }) {
  return markedDelete || favorite !== null || targets.length > 0
}

export function applyStageIntent(item, { action, target, force }, originalFavorite) {
  if (action === 'delete') {
    const markedDelete = force ?? !item.markedDelete
    return markedDelete === item.markedDelete ? item : { ...item, markedDelete }
  }
  if (action === 'favorite') {
    const original = Boolean(originalFavorite)
    const desired = force ?? !(item.favorite ?? original)
    const favorite = desired === original ? null : desired
    return favorite === item.favorite ? item : { ...item, favorite }
  }
  if (action === 'group') {
    const exists = item.targets.some(({ shortcut }) => shortcut === target.shortcut)
    const targets = exists ? item.targets.filter(({ shortcut }) => shortcut !== target.shortcut) : [...item.targets, target]
    return { ...item, targets }
  }
  return item
}
