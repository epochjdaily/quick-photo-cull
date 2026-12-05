export function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') || '请重试。'
}

export function describeFailures(failures) {
  return failures.map((item) => [item.name || item.id, item.error || item.reason, item.path].filter(Boolean).join(' · ')).join('；')
}
