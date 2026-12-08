// Keep the portable-memory contract when a nested sendTo segment is skipped.
export function makeChildSkipHandler({ onSkipped, pilotTurn, shadowTurn } = {}) {
  return () => {
    try { onSkipped?.() } catch {}
    try { pilotTurn?.unsupported() } catch {}
    try { shadowTurn?.unsupported() } catch {}
  }
}
