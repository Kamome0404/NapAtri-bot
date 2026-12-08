/**
 * B站搜索：用无头浏览器抓搜索结果（标题/链接/播放量）
 * 用法：node bili-search.mjs <关键词> [页数]
 * 输出：JSON [{title, url, views, duration}]
 */
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const kw = process.argv[2] || '猎奇'
const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
]
const exe = CANDIDATES.find(p => existsSync(p))

let browser
try {
  browser = await chromium.launch({
    executablePath: exe, headless: true,
    chromiumSandbox: true
  })
  const ctx = await browser.newContext({
    locale: 'zh-CN',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    viewport: { width: 1366, height: 900 }
  })
  const page = await ctx.newPage()
  const order = process.argv[3] || 'pubdate'
  const pageNo = Number(process.argv[4] || 1)
  const url = `https://search.bilibili.com/all?keyword=${encodeURIComponent(kw)}&order=${order}&page=${pageNo}`
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForTimeout(4000)

  const items = await page.evaluate(() => {
    const out = []
    const cards = document.querySelectorAll('.bili-video-card, .video-list-item, .bili-video-card__wrap')
    for (const c of cards) {
      const a = c.querySelector('a[href*="/video/"]')
      if (!a) continue
      const title = (c.querySelector('.bili-video-card__info--tit, .title')?.textContent || a.getAttribute('title') || '').trim()
      const stat = (c.querySelector('.bili-video-card__stats--item, .so-icon.watch-later, .bili-video-card__stats')?.textContent || '').trim()
      const dur = (c.querySelector('.bili-video-card__stats__duration')?.textContent || '').trim()
      out.push({ title, url: a.href.split('?')[0], stat, duration: dur })
      if (out.length >= 30) break
    }
    return out
  }).catch(() => [])

  console.log(JSON.stringify({ ok: items.length > 0, count: items.length, title: await page.title().catch(() => ''), items }))
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 200) }))
} finally {
  try { await browser?.close() } catch {}
}
