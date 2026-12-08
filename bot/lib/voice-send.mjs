// 语音发送/归档：发 QQ record、归档 wav、保留最近 200 条。
// 不合成、不探活；TTS 在 voice-tts.mjs。
import { copyFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { oneBotSucceeded, oneBotMessageId } from '../atri-pilot/portable-memory-core/onebot-receipt.mjs'

export function createVoiceSend({
  VOICE = {}, cfg = {}, log = () => {}, sendWithRetry, mutedTarget = () => '',
  claimGroupSend = () => true, groupAuthorize = () => true, permRememberQueued = () => {},
  beginGroupOutput = () => undefined, groupProjectionCurrent = () => true,
  now = () => new Date(),
} = {}) {
  if (typeof sendWithRetry !== 'function') throw new Error('voice-send: sendWithRetry required')

  function archiveVoice(wavPath, text) {
    try {
      const dir = VOICE.archiveDir || fileURLToPath(new URL('../../她的语音/', import.meta.url))
      mkdirSync(dir, { recursive: true })
      const d = now()
      const stamp = d.getFullYear()
        + String(d.getMonth() + 1).padStart(2, '0')
        + String(d.getDate()).padStart(2, '0') + '-'
        + String(d.getHours()).padStart(2, '0')
        + String(d.getMinutes()).padStart(2, '0')
        + String(d.getSeconds()).padStart(2, '0')
      const safe = String(text || '').replace(/[\\/:*?"<>|\r\n\t]/g, '').slice(0, 14) || '语音'
      const dst = join(dir, `${stamp}-${safe}.wav`)
      copyFileSync(wavPath, dst)
      log(`[语音] 已归档：${dst.split('\\').pop()}`)
      const files = readdirSync(dir).filter(f => f.endsWith('.wav'))
        .map(f => ({ f, t: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
      for (const x of files.slice(200)) {
        try { unlinkSync(join(dir, x.f)) } catch {}
      }
    } catch (e) {
      log('[语音] 归档失败：', String(e.message).slice(0, 60))
    }
  }

  let lastReceipt = null

  async function sendVoice(data, wavPath, onSent) {
    const runtime = data?.message_type === 'group' && onSent?._atoriGroupRuntime === true
    const transient = onSent?._voiceTransient === true
    if (data?.message_type !== 'private' && cfg.addressing?.clean === true && !groupAuthorize(data?._cleanScope, { gid: data.group_id, msgId: data.message_id, uid: data.user_id, kind: 'voice' })) { log('[寻址clean] scope 无效，拒绝语音'); return 'not_attempted' }
    const blockedV = mutedTarget(data)
    if (blockedV) { log(`[静音] ${blockedV}，语音不发`); return 'not_attempted' }
    const settle = data.message_type === 'group' ? beginGroupOutput(data, undefined, runtime) : undefined
    if (settle === null) return 'not_attempted'
    if (runtime || transient) {
      let valid = false
      try { valid = onSent._pilotValidate?.() === true } catch {}
      if (!valid) { settle?.(); return 'not_attempted' }
    }
    if (data.message_type !== 'private' && data?._p3Claimed && !claimGroupSend(data, 'voice:' + String(wavPath), 'voice')) {
      settle?.()
      log('[发送] P3 语音子动作已发送，跳过重复'); return 'not_attempted'
    }
    try {
      const file = 'file:///' + wavPath.replace(/\\/g, '/')
      const seg = { type: 'record', data: { file } }
      const isPrivate = data.message_type === 'private'
      data._voiceReceipt = null
      if (runtime) onSent._pilotAttempt?.(data._voiceText)
      const receipt = await sendWithRetry(isPrivate
        ? { message_type: 'private', user_id: data.user_id, message: [seg] }
        : { message_type: 'group', group_id: data.group_id, message: [seg] })
      settle?.(receipt)
      if (transient && (!oneBotSucceeded(receipt) || !oneBotMessageId(receipt))) return 'unknown'
      log('[语音] 已发出')
      if (runtime) {
        try { onSent(data._voiceText, receipt, 'voice') } catch {}
        return 'sent'
      }
      if (!isPrivate && !groupProjectionCurrent(data)) return 'sent'
      lastReceipt = receipt
      try { data._voiceReceipt = lastReceipt } catch {}
      if (!transient) {
        archiveVoice(wavPath, data._voiceText || '')
        try { permRememberQueued({ type: 'voice', gid: String(data.group_id || 'private'), uid: String(data.user_id || ''), text: String(data._voiceText || '').slice(0, 120) }) } catch {}
      }
      return 'sent'
    } catch (e) {
      settle?.()
      log('[语音] 发送结果未确认，不自动回退：', String(e.message).slice(0, 60))
      throw e
    }
  }

  return { archiveVoice, sendVoice, lastReceipt: () => lastReceipt }
}
