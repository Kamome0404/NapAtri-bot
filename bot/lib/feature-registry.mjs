// 最小可选功能注册表：不热插拔、不安装外部插件、不建服务。
// 必选核心仍由 main 静态加载；这里只隔离可选功能的加载/初始化/调用失败。
export function createFeatureRegistry({ log = () => {}, timeoutMs = 3000 } = {}) {
  const definitions = new Map()
  const instances = new Map()
  let logger = log

  function withExitGuard(fn) {
    const original = process.exit
    try {
      process.exit = (code) => { throw new Error(`process.exit(${code}) blocked`) }
      return fn()
    } finally { process.exit = original }
  }

  function withTimeout(value, ms, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms)
      Promise.resolve(value).then(
        v => { clearTimeout(timer); resolve(v) },
        e => { clearTimeout(timer); reject(e) },
      )
    })
  }

  function setLogger(fn) { if (typeof fn === 'function') logger = fn }

  function register(def) {
    if (!def || typeof def.name !== 'string' || !def.name) throw new Error('feature: name required')
    if (definitions.has(def.name)) throw new Error(`feature: duplicate ${def.name}`)
    if (typeof def.load !== 'function' && !def.module) throw new Error(`feature: ${def.name} load required`)
    if (typeof def.init !== 'function') throw new Error(`feature: ${def.name} init required`)
    definitions.set(def.name, { ...def, optional: def.optional !== false })
    return def.name
  }

  async function initAll() {
    for (const def of definitions.values()) {
      try {
        const mod = def.module || await withTimeout(Promise.resolve().then(() => withExitGuard(() => def.load())), timeoutMs, `${def.name}.load`)
        const api = await withTimeout(Promise.resolve().then(() => withExitGuard(() => def.init(mod))), timeoutMs, `${def.name}.init`)
        if (api == null) throw new Error('init returned null')
        instances.set(def.name, api)
      } catch (e) {
        if (!def.optional) throw e
        try { logger(`[应急] 功能 ${def.name} 不可用：${String(e?.message || e || 'unknown').slice(0, 160)}`) } catch {}
      }
    }
  }

  function call(name, fn, fallback = null) {
    const api = instances.get(name)
    if (!api) return fallback
    try { return withExitGuard(() => fn(api)) } catch (e) {
      try { logger(`[应急] 功能 ${name} 调用失败：${String(e?.message || e || 'unknown').slice(0, 160)}`) } catch {}
      return fallback
    }
  }

  async function callAsync(name, fn, fallback = null) {
    const api = instances.get(name)
    if (!api) return fallback
    try { return await withTimeout(Promise.resolve().then(() => withExitGuard(() => fn(api))), timeoutMs, `${name}.hook`) } catch (e) {
      try { logger(`[应急] 功能 ${name} 调用失败：${String(e?.message || e || 'unknown').slice(0, 160)}`) } catch {}
      return fallback
    }
  }

  function get(name) { return instances.get(name) || null }

  async function dispose() {
    for (const [name, api] of instances) {
      try { if (typeof api?.dispose === 'function') await api.dispose() } catch (e) {
        try { logger(`[应急] 功能 ${name} 卸载失败：${String(e?.message || e || 'unknown').slice(0, 160)}`) } catch {}
      }
    }
  }

  return { register, initAll, call, callAsync, get, dispose, setLogger, _defs: definitions }
}
