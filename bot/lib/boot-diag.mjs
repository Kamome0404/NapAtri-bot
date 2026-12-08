// ============================================================
//  boot-diag.mjs
//  2026-12-05 诊断补丁（DSH）：把启动链每一步和每个异常写入
//  bot/data/boot-diagnostics.log，便于在 UI 无回显时定位问题。
//  该模块只做同步追加写，任何失败都静默吞掉，绝不影响主流程。
// ============================================================
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DIAG_LOG = join(HERE, '..', 'data', 'boot-diagnostics.log')

function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

function fmt(detail) {
  if (detail === undefined) return ''
  if (typeof detail === 'string') return ' :: ' + detail
  try { return ' :: ' + JSON.stringify(detail) } catch { return ' :: [unserializable]' }
}

export function diag(step, detail) {
  try {
    mkdirSync(dirname(DIAG_LOG), { recursive: true })
    const line = `[${stamp()}] [pid ${process.pid}] ${step}${fmt(detail)}\n`
    appendFileSync(DIAG_LOG, line, 'utf8')
    if (process.env.NAPCATRI_DIAG_ECHO === '1') process.stderr.write(line)
  } catch {}
}

export function diagError(step, err) {
  const text = err?.stack || err?.message || String(err)
  diag(step, text)
}

export function installDiagHandlers() {
  try {
    process.on('uncaughtException', (e) => {
      diagError('uncaughtException', e)
      try { console.error(e?.stack || e?.message || String(e)) } catch {}
      process.exit(1)
    })
    process.on('unhandledRejection', (e) => {
      diagError('unhandledRejection', e)
    })
    diag('process start', { argv: process.argv, cwd: process.cwd(), node: process.version, platform: process.platform })
  } catch {}
}
