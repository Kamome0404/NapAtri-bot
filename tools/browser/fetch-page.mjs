/**
 * 无头浏览器取页面正文（用系统 Edge，不额外下载浏览器）
 * 用法：node fetch-page.mjs <url> [等待毫秒]
 * 输出：JSON { ok, title, text, error }
 */
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const url = process.argv[2]
const waitMs = Number(process.argv[3] || 12000)

if (!url) { console.log(JSON.stringify({ ok: false, error: 'no url' })); process.exit(0) }

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
]
const exe = CANDIDATES.find(p => existsSync(p))

let browser
try {
  browser = await chromium.launch({
    executablePath: exe,          // 用系统自带的 Edge/Chrome
    headless: true,
    chromiumSandbox: true
  })
  const ctx = await browser.newContext({
    locale: 'zh-CN',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    viewport: { width: 1280, height: 900 }
  })
  const page = await ctx.newPage()
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })

  const title = await page.title().catch(() => '')
  if (/just a moment|attention required|请稍候|安全验证/i.test(title)) throw Error('网站要求交互验证，未读取正文')

  const text = await page.evaluate(() => {
    const sels = ['#b_results', '.b_algo', '.results', '.mw-parser-output',
                  'article', 'main', '#content', '#main', '.content']
    for (const s of sels) {
      const el = document.querySelector(s)
      const t = (el?.innerText || '').trim()
      if (t.length > 80) return t.replace(/\n{3,}/g, '\n\n')
    }
    return (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim()
  }).catch(() => '')

  console.log(JSON.stringify({ ok: !!text, title, exe, text: String(text).slice(0, 20000) }))
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 200), exe }))
} finally {
  try { await browser?.close() } catch {}
}
