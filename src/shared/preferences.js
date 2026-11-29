export const DEFAULT_PREFERENCES = Object.freeze({
  commitMode: 'immediate',
  pairRawWithJpg: true,
  rawCopyScope: 'both',
  copyStrategy: 'copy',
  includeSubdirectories: false,
  diskThumbnailCache: false,
  burstGapSeconds: 2,
  burstHash: false,
  sharpness: false,
  watchFolder: false,
  autoAdvanceAfterGroup: false,
  hideProcessed: false,
  showContextHints: true,
});

const choices = {
  commitMode: ['immediate', 'staged'],
  rawCopyScope: ['both', 'jpg-only', 'raw-only'],
  copyStrategy: ['copy', 'hardlink'],
};

export function normalizePreferences(input) {
  const values = { ...DEFAULT_PREFERENCES };
  for (const [name, fallback] of Object.entries(DEFAULT_PREFERENCES)) {
    const value = input?.[name];
    if (typeof fallback === 'boolean' && typeof value === 'boolean') values[name] = value;
    else if (choices[name]?.includes(value)) values[name] = value;
  }
  const seconds = input?.burstGapSeconds;
  if (typeof seconds === 'number' && Number.isFinite(seconds)) values.burstGapSeconds = Math.max(0.1, Math.min(60, seconds));
  return values;
}
