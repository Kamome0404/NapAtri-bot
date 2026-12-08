// 从私聊里只提炼一个可公开的生活话题标签，不搬原文。
// 这是 Qzone 的选题器，不是记忆层；不读库、不调模型。
const TOPICS = [
  [/海边|看海/, '海边'],
  [/废墟/, '废墟'],
  [/男木岛/, '男木岛'],
  [/旅游|旅行|出去玩/, '出去玩'],
  [/游戏|开黑/, '游戏'],
  [/作业|论文|复习/, '作业'],
  [/考试|成绩|上课|老师/, '学校'],
  [/食堂|好吃|吃饭|外卖|奶茶/, '吃的'],
  [/下雨|天气|好热|好冷|降温/, '天气'],
  [/画画|画图|涂鸦/, '画画'],
  [/音乐|歌|耳机/, '音乐'],
]

const SENSITIVE = /[\d@]|暗号|密码|地址|手机号|身份证|银行卡|主人|老婆|老公|喜欢你|爱你|钱|元|块|加我|QQ|微信/i

export function pickQzoneTopic(rows = []) {
  const items = (Array.isArray(rows) ? rows : [])
    .map(r => String(typeof r === 'string' ? r : (r?.them || r?.text || '')).trim())
    .filter(Boolean)
    .reverse()
  for (const text of items) {
    if (text.length < 4 || text.length > 60) continue
    if (SENSITIVE.test(text)) continue
    for (const [re, label] of TOPICS) {
      if (re.test(text)) return { label, source: 'private_public_topic' }
    }
  }
  return null
}
