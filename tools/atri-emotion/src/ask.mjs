// 模型调用的小工具：超时 + 失败归一
//
// 两个层（情绪 / 关系）都要问模型，但都不能把异常扔回聊天路径。
// 这里把“模型挂了/超时”统一变成 null，上层据此返回 model_failed。

export function withTimeout (work, ms) {
  let timer
  return Promise.race([
    Promise.resolve().then(work),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('model timeout')), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

export async function askSafely (work, ms, log) {
  try {
    return await withTimeout(work, ms)
  } catch (e) {
    if (typeof log === 'function') {
      log(`[模型] 没回，这次跳过：${String(e && e.message || e).slice(0, 60)}`)
    }
    return null
  }
}
