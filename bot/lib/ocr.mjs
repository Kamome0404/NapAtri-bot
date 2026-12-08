// OCR：PaddleOCR、PowerShell OCR、URL→压缩→OCR。不碰视觉模型/语音。
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function createOcr({ cfg = {}, here, log = () => {}, execFileSync, fetchAndCompress, cleanupCache } = {}) {
  if (!here || !execFileSync) throw new Error('ocr: here/execFileSync required')

  function ocrPaddle(p) {
    try {
      if (!p || !existsSync(p)) return ''
      const pyExe = cfg.vision?.pythonPath || 'python'
      const out = execFileSync(pyExe, [join(here, 'lib', 'ocr_paddle.py'), p],
        { encoding: 'utf8', timeout: 90000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
      const j = JSON.parse(String(out || '{}'))
      if (j && j.ok && j.text) {
        log(`[OCR] PaddleOCR 读到 ${j.lines} 行（${j.sec}s）`)
        return String(j.text).replace(/\s*\n\s*/g, '\n').trim()
      }
      if (j && !j.ok) log('[OCR] PaddleOCR 没读到字：', String(j.msg || '').slice(0, 60))
      return ''
    } catch (e) {
      log('[OCR] PaddleOCR 调用失败：', String(e.message).slice(0, 60))
      return ''
    }
  }

  function ocrPath(p) {
    try {
      if (!p || !existsSync(p)) return ''
      const winPath = String(p).replace(/\//g, '\\')
      const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', join(here, 'lib', 'ocr.ps1'), '-Path', winPath],
        { encoding: 'utf8', timeout: 30000, windowsHide: true })
      return String(out || '')
        .replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim()
    } catch (e) {
      log('[OCR] 失败：', String(e.message).slice(0, 40))
      return ''
    }
  }

  function ocrLocal(url, key = '') {
    try {
      const got = fetchAndCompress(url, 'ocr', key)
      if (!got.hit && got.beforeKB !== got.afterKB) log(`图片压缩 ${got.beforeKB}KB → ${got.afterKB}KB`)
      const winPath = got.path.replace(/\//g, '\\')
      const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', join(here, 'lib', 'ocr.ps1'), '-Path', winPath],
        { encoding: 'utf8', timeout: 30000, windowsHide: true })
      return String(out || '')
        .replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim()
    } catch (e) {
      log('读图失败：', String(e.message).slice(0, 60))
      return ''
    } finally {
      if (typeof cleanupCache === 'function') cleanupCache()
    }
  }

  return { ocrPaddle, ocrPath, ocrLocal }
}
