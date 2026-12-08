// Scale the existing output limit once, at request encoding. Context budgets,
// retry decisions and provider defaults/sentinels are not generation limits.
export function outputTokenBudget(base) {
  const n = typeof base === 'number' || (typeof base === 'string' && base.trim()) ? Number(base) : NaN
  return Number.isSafeInteger(n) && n > 0 && n <= Math.floor(Number.MAX_SAFE_INTEGER / 2) ? n * 2 : base
}
