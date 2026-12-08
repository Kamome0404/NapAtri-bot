// Ollama 服务开关：平时不开，要看图时才拉起，闲置自动关
// 背景：主人 2026-11-01 说"平时也不看图就不开了，都基本聊天而已"
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const PORT = 11434

/** 端口有没有在听（不依赖外部命令） */
async function portOpen(timeoutMs = 1200, base = `http://127.0.0.1:${PORT}`) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const r = await fetch(`${base}/api/version`, { signal: ctrl.signal })
    clearTimeout(t)
    if (!r.ok) return false
    const j = await r.json().catch(() => ({}))
    return !!(j && (j.version || j.error === undefined))
  } catch { return false }
}

function killOllama() {
  try {
    // 只杀 ollama 进程（serve 和 app）
    execFileSync('taskkill', ['/IM', 'ollama.exe', '/F', '/T'], { windowsHide: true, stdio: 'ignore' })
  } catch {}
  try {
    execFileSync('taskkill', ['/IM', 'ollama app.exe', '/F', '/T'], { windowsHide: true, stdio: 'ignore' })
  } catch {}
}

export class OllamaCtl {
  constructor(ctx) {
    this.ctx = ctx                    // { cfg, log }
    this.lastUsedAt = 0
    this.starting = null
    this.timer = null
    this.manualOff = false            // 面板上手动关掉后，不自动拉起
  }

  cfg() { return (this.ctx.cfg && this.ctx.cfg.vision) || {} }
  external() { return !!this.ctx.cfg?.installation }
  externalBase() { return String(this.cfg().baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/u, '') }

  /** 是否允许自动拉起（配置 vision.lazy !== false） */
  get lazy() { return this.cfg().lazy !== false }

  /** 闲置多久自动关（分钟，默认 10，0 = 永不自动关） */
  get idleMin() { const n = Number(this.cfg().idleStopMin ?? 10); return isNaN(n) ? 10 : n }

  async status() {
    const up = await portOpen(1200, this.external() ? this.externalBase() : undefined)
    return {
      ok: true,
      running: up,
      port: PORT,
      lazy: this.lazy,
      idleStopMin: this.idleMin,
      manualOff: this.manualOff,
      lastUsedAgoSec: this.lastUsedAt ? Math.round((Date.now() - this.lastUsedAt) / 1000) : null,
      model: this.cfg().model || 'qwen2.5vl:3b',
    }
  }

  async start(reason = '手动') {
    if (this.external()) { const ok = await portOpen(1200, this.externalBase()); return { ok, running: ok, msg: ok ? '外部 Ollama 已连接' : '请由操作者启动外部 Ollama' } }
    if (await portOpen()) { this.lastUsedAt = Date.now(); return { ok: true, running: true, already: true } }
    if (this.starting) return this.starting
    const L = this.ctx.log || (() => {})
    // 端口没开但有 ollama 进程 → 是僵尸/多开，先清掉（2026-11-01：主人说"别开那么多 ollama"）
    try {
      const n = (await (await import('node:child_process')).execFileSync ? 1 : 0)
    } catch {}
    try {
      const { execFileSync } = await import('node:child_process')
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq ollama.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' })
      if (String(out).toLowerCase().includes('ollama.exe')) {
        L('[Ollama] 发现没有在服务的 ollama 进程，先清掉再启动')
        killOllama()
        await new Promise(r => setTimeout(r, 800))
      }
    } catch {}
    this.starting = (async () => {
      try {
        L(`[Ollama] 启动（${reason}）`)
        const child = spawn('ollama', ['serve'], {
          detached: true, stdio: 'ignore', windowsHide: true,
          env: Object.assign({}, process.env, {
            OLLAMA_KEEP_ALIVE: '10m',
            OLLAMA_MAX_LOADED_MODELS: '1',   // 只许载一个模型（省显存/内存）
            OLLAMA_NUM_PARALLEL: '1',
          }),
        })
        child.unref()
      } catch (e) {
        L('[Ollama] 启动失败：' + String(e.message).slice(0, 60))
        this.starting = null
        return { ok: false, msg: String(e.message).slice(0, 80) }
      }
      // 等端口起来（最多 20 秒）
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 500))
        if (await portOpen()) {
          this.lastUsedAt = Date.now()
          L('[Ollama] 就绪')
          this.starting = null
          return { ok: true, running: true }
        }
      }
      this.starting = null
      L('[Ollama] 启动超时')
      return { ok: false, msg: '启动超时（20 秒内端口没起来）' }
    })()
    return this.starting
  }

  async stop(reason = '手动', manual = false) {
    if (this.external()) return { ok:false, msg:'NapAtri 不会停止外部 Ollama' }
    const L = this.ctx.log || (() => {})
    if (manual) this.manualOff = true
    // 先让它把模型卸了（省事），再杀进程
    try {
      await fetch(`http://127.0.0.1:${PORT}/api/generate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.cfg().model || 'qwen2.5vl:3b', keep_alive: 0, prompt: '' }),
      })
    } catch {}
    killOllama()
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 400))
      if (!(await portOpen(600))) {
        L(`[Ollama] 已关闭（${reason}）`)
        return { ok: true, running: false }
      }
    }
    return { ok: false, msg: '进程还在（可能有别的程序占用）', running: await portOpen() }
  }

  /** 预热：把模型先载进显存（否则刚启动时第一张图会卡在冷启动上） */
  async warm() {
    const L = this.ctx.log || (() => {})
    try {
      await fetch(`http://127.0.0.1:${PORT}/api/generate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.cfg().model || 'qwen2.5vl:3b', prompt: '', keep_alive: '10m' }),
      })
      L('[Ollama] 模型已预热')
    } catch (e) { L('[Ollama] 预热失败：' + String(e.message).slice(0, 50)) }
  }

  /** 看图前调用：没开就自动拉起（手动关过就不再自动拉） */
  async ensure(reason = '看图') {
    if (this.external()) return portOpen(1200, this.externalBase())
    this.lastUsedAt = Date.now()
    if (await portOpen()) return true
    if (this.manualOff) { (this.ctx.log || (() => {}))('[Ollama] 面板上关着，这次不看图'); return false }
    if (!this.lazy) { (this.ctx.log || (() => {}))('[Ollama] 没开自动启动，这次不看图'); return false }
    const r = await this.start(reason)
    // 预热会立刻占 3G 显存，默认不预热（配置 vision.warmOnDemand=true 才预热）
    if (r && r.ok) {
      if (this.cfg().warmOnDemand === true) await this.warm()
      this.lastUsedAt = Date.now()
    }
    return !!r.ok
  }

  /** 手动开：清掉 manualOff */
  async manualStart() {
    this.manualOff = false
    return this.start('面板开启')
  }

  startIdleWatcher() {
    if (this.external()) return
    if (this.timer) clearInterval(this.timer)
    const L = this.ctx.log || (() => {})
    this.timer = setInterval(async () => {
      try {
        if (this.idleMin <= 0) return
        if (this.manualOff) return
        if (!this.lastUsedAt) return
        const idleMin = (Date.now() - this.lastUsedAt) / 60000
        if (idleMin < this.idleMin) return
        if (!(await portOpen())) { this.lastUsedAt = 0; return }
        L(`[Ollama] 闲置 ${Math.round(idleMin)} 分钟，自动关闭`)
        await this.stop(`闲置 ${Math.round(idleMin)} 分钟`)
        this.lastUsedAt = 0
      } catch {}
    }, 2 * 60000)
    if (this.timer.unref) this.timer.unref()
  }
}
