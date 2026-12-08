// portable 用户配置查询：只读 env，不缓存、不授权、不规范化名单。
export function portableConfiguredFor(uid, env = process.env) {
  try {
    const list = String(env.ATRI_PORTABLE_USERS || '').split(',').map(x => x.trim()).filter(Boolean)
    return list.length === 1 && list[0] === '*' || list.includes(String(uid))
  } catch { return false }
}
