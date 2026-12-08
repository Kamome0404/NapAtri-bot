# -*- coding: utf-8 -*-
"""把抓下来的网页变成纯文本给模型看。
用法: python readable.py <文件> [maxChars]
"""
import sys, re, io

path = sys.argv[1]
limit = int(sys.argv[2]) if len(sys.argv) > 2 else 1500

raw = open(path, "rb").read()

# 猜编码：优先看 meta charset
head = raw[:4096].decode("latin-1", "ignore").lower()
enc = "utf-8"
m = re.search(r"charset\s*=\s*[\"']?([\w\-]+)", head)
if m:
    enc = m.group(1)
elif b"\xd6\xd0\xce\xc4" in raw[:8192]:   # 中文 GBK 的典型字节
    enc = "gbk"

if enc.lower() in ("gb2312", "gbk", "gb18030"):
    enc = "gb18030"

try:
    html = raw.decode(enc, "replace")
except Exception:
    html = raw.decode("utf-8", "replace")

# 去掉脚本、样式、注释
html = re.sub(r"(?is)<script.*?</script>", " ", html)
html = re.sub(r"(?is)<style.*?</style>", " ", html)
html = re.sub(r"(?s)<!--.*?-->", " ", html)
# 换行标签
html = re.sub(r"(?i)<br\s*/?>", "\n", html)
html = re.sub(r"(?i)</(p|div|li|h[1-6]|tr)>", "\n", html)
# 去标签
html = re.sub(r"(?s)<[^>]+>", " ", html)
# 实体
ents = {"&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&mdash;": "—", "&hellip;": "…"}
for k, v in ents.items():
    html = html.replace(k, v)
html = re.sub(r"&#\d+;", " ", html)

# 压空白
html = re.sub(r"[ \t\u3000]+", " ", html)
html = re.sub(r"\n{2,}", "\n", html)

# 去掉导航/菜单这类碎行（短于 6 个字且没有句读的行）
lines = []
for ln in html.split("\n"):
    t = ln.strip()
    # 正文行：够长，或带句末标点。台账式标签（索 引 号：）两种都不满足
    sentencey = any(c in t for c in "。！？!?")
    if not sentencey and len(t) < 20:
        continue
    if t in ("登录", "注册", "首页", "退出", "个人中心", "简", "繁", "EN"):
        continue
    lines.append(t)
text = "\n".join(lines).strip()

if len(text) > limit:
    text = text[:limit] + "…"

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stdout.write(text)
