/**
 * 受限 Python 执行器
 * ------------------------------------------------------------
 * 目的：让她能算东西/写小脚本，但**不能碰系统**。
 * 护栏：
 *   1) 只在她自己的文件夹里跑（cwd 固定，写文件也只能落在这里）
 *   2) 静态检查：禁用 os/subprocess/socket/shutil/ctypes/winreg/urllib/requests/importlib 等
 *   3) 禁用危险调用：open 绝对路径、exec/eval/compile、__import__、rmtree/remove/rename
 *   4) 超时 10 秒、输出截断 3000 字、不接 stdin
 *   5) 不继承 API key 等敏感环境变量
 *   6) 每次执行都记日志
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const PYTHON = process.env.PYEXEC_PYTHON || fileURLToPath(new URL('../../tools/gpt-sovits/venv312/Scripts/python.exe', import.meta.url))

/** 危险 import / 调用（宁可错杀，不可放过） */
const BANNED_IMPORTS = [
  // os / glob 已放行（2026-11-01，做数据统计要用）；危险的 os.* 改由 BANNED_PATTERNS 拦
  'subprocess', 'socket', 'shutil', 'ctypes', 'winreg', '_winreg', 'win32api', 'win32con',
  'urllib', 'requests', 'httpx', 'aiohttp', 'ftplib', 'smtplib', 'telnetlib', 'paramiko',
  'importlib', 'pkgutil', 'sysconfig', 'tempfile', 'multiprocessing', 'threading',
  'pty', 'fcntl', 'resource', 'signal', 'asyncio', 'platform', 'getpass', 'pwd', 'grp',
  'site', 'runpy', 'code', 'codeop', 'builtins', 'pickle', 'marshal', 'shelve', 'dbm',
]

const BANNED_PATTERNS = [
  [/\b(os|sys)\s*\.\s*(system|popen|spawn|exec|remove|unlink|rmdir|rename|replace|chmod|kill|exit)\b/, 'os.system 类调用'],
  // 放行 import os 之后，把这些"能跑出去 / 能乱动文件"的接口全拦掉
  [/\bos\s*\.\s*(environ|getenv|putenv|chdir|listdir|walk|scandir|mkdir|makedirs|symlink|link|chown|startfile)\b/, '危险的 os 调用'],
  // glob 不许越级
  [/\bglob\s*\.\s*[a-z_]+\s*\(\s*[rf]?['"][^'"]*\.\./, 'glob 越级路径'],
  [/\bsubprocess\b/, 'subprocess'],
  [/\b(shutil|rmtree)\b/, 'shutil/rmtree'],
  [/\b(socket|urllib|requests|httpx|aiohttp|http\.client)\b/, '网络'],
  [/\b(ctypes|winreg|_winreg|win32api|win32con)\b/, '系统底层'],
  [/(?<![\w.])(?:exec|eval|compile)\s*\(/, '动态执行'],
  [/\b__import__\s*\(/, '动态 import'],
  [/\bopen\s*\(\s*[rbf]?["'][A-Za-z]:[\\/]/, '打开绝对路径'],
  [/\bopen\s*\(\s*["'](?:\.\.|~)/, '越级路径'],
  [/\b(pathlib|path)\b[\s\S]{0,40}\b(absolute|resolve|parent)\b/, '路径遍历'],
  [/\b(globals|locals|vars|getattr|setattr|delattr)\s*\(/, '反射'],
  [/\bplt\s*\.\s*show\s*\(/, 'plt.show() 会卡住（用 savefig）'],
  [/\bmatplotlib\s*\.\s*use\s*\(\s*["'](?!Agg)/, '只允许 Agg 后端'],
  [/\bpip\b|\binstall\b/, '装包'],
]


// 给她的脚本加一段前置补丁：自动建目录、清理非法字符、最后自动保存所有图
const PY_PREAMBLE = [
  'import os as _os, re as _re',
  '# 环境替她兜：工作目录切到 她的空间/创作，相对路径一律落在这里',
  '_SPACE = _os.path.dirname(_os.getcwd())',
  '_CRE = _os.path.join(_SPACE, "创作")',
  'try: _os.makedirs(_CRE, exist_ok=True)',
  'except Exception: pass',
  'try: _os.chdir(_CRE)',
  'except Exception: pass',
  'def _map_path(raw):',
  '    raw = str(raw)',
  '    if _os.path.isabs(raw): return raw',
  '    parts = [p for p in _re.split(r"[\\\\/]", raw) if p not in ("", ".")]',
  '    if parts and parts[0] in ("创作", "代码", "日记", "我的样子", "数据", "数据/", "她的空间", "_旧版", "_tmp"):',
  '        return _os.path.join(_SPACE, *parts)',
  '    clean = [_re.sub(r\'[<>:"|?*]\', "-", p) for p in parts]',
  '    return _os.path.join(_CRE, *clean) if clean else raw',
  'import builtins as _bi',
  'try:',
  '    _orig_open = _bi.open',
  '    def _safe_open(file, mode="r", *a, **kw):',
  '        try:',
  '            if isinstance(file, str) and not _os.path.isabs(file):',
  '                f = _map_path(file)',
  '                d = _os.path.dirname(f)',
  '                if d and any(c in str(mode) for c in ("w", "a", "x")):',
  '                    _os.makedirs(d, exist_ok=True)',
  '                return _orig_open(f, mode, *a, **kw)',
  '        except Exception:',
  '            pass',
  '        return _orig_open(file, mode, *a, **kw)',
  '    _bi.open = _safe_open',
  'except Exception:',
  '    pass',
  'try:',
  '    import matplotlib',
  '    matplotlib.use("Agg")',
  '    from matplotlib.figure import Figure as _Fig',
  '    _orig_save = _Fig.savefig',
  '    def _safe_save(self, fname, *a, **kw):',
  '        try:',
  '            f = _map_path(fname)',
  '            d = _os.path.dirname(f)',
  '            if d: _os.makedirs(d, exist_ok=True)',
  '            return _orig_save(self, f, *a, **kw)',
  '        except Exception:',
  '            return _orig_save(self, fname, *a, **kw)',
  '    _Fig.savefig = _safe_save',
  '    import matplotlib.pyplot as _plt',
  '    _orig_show = _plt.show',
  '    def _safe_show(*a, **kw):',
  '        for _i, _n in enumerate(_plt.get_fignums()):',
  '            try: _plt.figure(_n).savefig("fig_%d.png" % _i)',
  '            except Exception: pass',
  '    _plt.show = _safe_show',
  'except Exception:',
  '    pass',
  '',
].join('\n')

export class PyExec {
  constructor(ctx) {
    this.ctx = ctx                       // {cfg, log, model, dataDir, rootDir}
    this.root = ctx.rootDir              // bot/她的空间/代码
    this.logFile = join(ctx.dataDir || '.', 'python-runs.log')
    // 2026-11-03：解释器可以换（给她单独一个 venv，装画图用的库，不碰 TTS 的 venv）
    this.python = String(ctx.python || process.env.PYEXEC_PYTHON || PYTHON)
    try { mkdirSync(this.root, { recursive: true }) } catch {}
    mkdirSync(join(this.root, '..'), { recursive: true })
  }

  /** 真正能跑吗：开关开着、解释器路径存在（命令名交给运行时判断） */
  get ready() {
    const A = this.ctx?.cfg?.pyexec || {}
    if (A.enabled === false) return false
    const python = String(this.python || '').trim()
    if (!python) return false
    return isAbsolute(python) ? existsSync(python) : true
  }

  /** 检查代码是否安全，返回 null 表示通过 */
  check(code) {
    const src = String(code || '')
    if (src.length > 12000) return '代码太长（>12000 字符）'
    for (const [re, why] of BANNED_PATTERNS) {
      if (re.test(src)) return `被拦：${why}`
    }
    for (const m of src.matchAll(/^\s*(?:from|import)\s+([\w.]+)/gm)) {
      const top = String(m[1]).split('.')[0]
      if (BANNED_IMPORTS.includes(top)) return `被拦：import ${top}`
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(src)) return '出现控制字符'
    return null
  }

  /** 画法库：代码里写了「用画法库」就把库源码自动拼到前面 */
  _preloadLib(code) {
    const src = String(code || '')
    if (!/用画法库|#画法库/.test(src)) return src
    if (this._libSrc === undefined) {
      try {
        this._libSrc = readFileSync(join(this.root, '画法库.py'), 'utf8')
      } catch { this._libSrc = '' }
    }
    if (!this._libSrc) return src
    const body = src.replace(/^.*(用画法库|#画法库).*$/m, '')
    return this._libSrc + '\n\n# ---- 下面是你写的 ----\n' + body
  }

  /** 真正跑一次 */
  async run(code, opts = {}) {
    const C = this.ctx
    const A = C.cfg.pyexec || {}
    if (A.enabled === false) return { ok: false, err: 'Python 执行未开启' }

    const src = this._preloadLib(String(code || ''))
    const bad = this.check(src)
    if (bad) {
      C.log(`[Python] ⛔ ${bad}`)
      this._audit({ code: src, ok: false, err: bad, blocked: true })
      return { ok: false, err: bad, blocked: true }
    }

    const id = randomUUID().slice(0, 8)
    const file = join(this.root, `run_${id}.py`)
    // 修她自己写出来的病句：'''#0d1b2a''' / """#0d1b2a""" 这种多重引号
    let _src = String(src || '')
    _src = _src.replace(/'''+(#[0-9a-fA-F]{3,8})`*'''+/g, "'$1'")
    _src = _src.replace(/'{4,}(#[0-9a-fA-F]{3,8})'{4,}/g, "'$1'")
    _src = _src.replace(/"{4,}(#[0-9a-fA-F]{3,8})"{4,}/g, '"$1"')
    writeFileSync(file, PY_PREAMBLE + _src, 'utf8')

    const before = new Set(this._listFiles())
    const timeout = Math.min(60000, (A.timeoutSec ?? 15) * 1000)   // 2026-11-03：上限 20s → 60s，默认 15s

    // 只传最小环境变量（不继承 API key）
    const env = {
      PATH: process.env.PATH || '',
      SYSTEMROOT: process.env.SYSTEMROOT || 'C:\\Windows',
      TEMP: join(this.root, '.tmp'),
      TMP: join(this.root, '.tmp'),
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1',
      // 画图：强制离屏渲染，缓存写在她自己文件夹
      MPLBACKEND: 'Agg',
      MPLCONFIGDIR: join(this.root, '.mpl'),
      // 中文字体优先，避免中文变方块
      FONTCONFIG_PATH: process.env.FONTCONFIG_PATH || '',
    }
    try { mkdirSync(env.TEMP, { recursive: true }) } catch {}

    const result = await new Promise(resolveP => {
      let out = '', err = '', killed = false
      const child = spawn(this.python, ['-E', '-s', '-B', '-W', 'ignore', '-X', 'utf8', file], {
        cwd: this.root,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const timer = setTimeout(() => { killed = true; try { child.kill('SIGKILL') } catch {} }, timeout)
      child.stdout.on('data', d => { if (out.length < 6000) out += d.toString('utf8') })
      child.stderr.on('data', d => { if (err.length < 3000) err += d.toString('utf8') })
      child.on('error', e => { clearTimeout(timer); resolveP({ out, err: err + '\n' + e.message, killed }) })
      child.on('close', code2 => { clearTimeout(timer); resolveP({ out, err, killed, code: code2 }) })
    })

    const after = this._listFiles()
    const created = after.filter(f => !before.has(f)).slice(0, 10)
    const ok = !result.killed && (result.code === 0)
    const clean = ok
      ? String(result.out).trim().slice(0, 2000)
      : (() => {
          const raw = String(result.err || result.out || '运行失败').trim()
          // traceback 在最后，取尾部才能看到真正原因
          const tail = raw.length > 900 ? raw.slice(-900) : raw
          return tail.split('\n').filter(x => !/sitecustomize|FutureWarning|hasattr\(_np/.test(x)).join('\n').trim().slice(-700) || raw.slice(-400)
        })()

    C.log(`[Python] ${ok ? '✅ 成功' : '⚠️ 失败'}（${result.killed ? '超时' : 'exit ' + result.code}）${clean.slice(0, 40).replace(/\n/g, ' ')}`)
    if (created.length) C.log(`[Python] 新写了文件：${created.join('、')}`)
    this._audit({ code: src, ok, killed: !!result.killed, out: clean, created })
    const spaceRoot = join(this.root, '..')
    // 只认真图（防止 open('x.png','w').write('placeholder') 这种假文件）
    const realImg = (abs) => {
      try {
        const st = statSync(abs)
        if (!st.isFile() || st.size < 2048) return false
        const fd = readFileSync(abs).subarray(0, 12)
        if (!fd || fd.length < 4) return false
        const isPng = fd[0] === 0x89 && fd[1] === 0x50 && fd[2] === 0x4e && fd[3] === 0x47
        const isJpg = fd[0] === 0xff && fd[1] === 0xd8 && fd[2] === 0xff
        const isGif = fd[0] === 0x47 && fd[1] === 0x49 && fd[2] === 0x46
        const isWebp = fd.subarray(0, 4).toString('ascii') === 'RIFF' && fd.subarray(8, 12).toString('ascii') === 'WEBP'
        return isPng || isJpg || isGif || isWebp
      } catch { return false }
    }
    const imgs = created.filter(f => /\.(png|jpg|jpeg|webp|gif)$/i.test(f))
      .map(f => join(spaceRoot, f))
      .filter(realImg)
    const hint = imgs.length
      ? '\n（图存在：' + imgs.map(p => relative(spaceRoot, p).split('\\').join('/')).join('、') + '）'
      : ''
    return { ok, out: clean + hint, killed: !!result.killed, created, images: imgs, id }
  }

  /** 列文件：代码/ 顶层 + 她的空间/创作/ 两层，路径相对 她的空间/ */
  _listFiles() {
    try {
      const out = []
      const space = join(this.root, '..')
      const walk = (dir, prefix, depth) => {
        let ents = []
        try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of ents) {
          if (e.name.startsWith('run_')) continue
          const rel = prefix ? prefix + '/' + e.name : e.name
          if (e.isDirectory()) { if (depth > 0) walk(join(dir, e.name), rel, depth - 1) }
          else out.push(rel)
        }
      }
      walk(this.root, '', 0)
      walk(join(space, '创作'), '创作', 1)
      return out
    } catch { return [] }
  }

  _audit(rec) {
    try {
      appendFileSync(this.logFile, JSON.stringify({ t: Date.now(), ...rec, code: String(rec.code || '').slice(0, 400) }) + '\n', 'utf8')
    } catch {}
  }

  /** 让她自己写代码解决一件事，然后跑 */
  async askAndRun(task, reason = '') {
    const C = this.ctx
    const A = C.cfg.pyexec || {}
    if (A.enabled === false) return null
    let code = ''
    try {
      const out = await C.model([
        { role: 'system', content: '你只输出一段 Python 代码，不要解释，不要 markdown 代码块标记。' },
        {
          role: 'user', content: `要解决的问题：${task}
${reason ? '（背景：' + reason + '）' : ''}

要求：
- 只用标准库里的 math/random/datetime/json/re/statistics/itertools/collections/string（不许 import os、subprocess、socket、shutil、ctypes、urllib、requests）
- 可以用 open('相对文件名','w') 写文件，但只能写相对路径
- 最后用 print() 输出结果（不超过 30 行输出）
- 不要用 exec/eval/__import__
- **如果要画图**：可以用 matplotlib（必须 matplotlib.use('Agg') 或用默认后端）、PIL；
  · 图片保存成相对路径的 png，例如 fig.savefig('图.png', dpi=140, bbox_inches='tight')
  · 不要用 plt.show()
  · 图表里中文可能显示成方块，那就用英文标签，或者自己设置字体
- 代码不超过 60 行

只输出代码。`,
        },
      ], 0.3, 800)
      code = String(out || '').replace(/^```(?:python)?/m, '').replace(/```\s*$/m, '').trim()
    } catch (e) {
      C.log('[Python] 写代码失败：', String(e.message).slice(0, 40))
      return null
    }
    if (!code) return null
    C.log(`[Python] 写好 ${code.split('\n').length} 行，准备执行`)
    return await this.run(code)
  }
}
