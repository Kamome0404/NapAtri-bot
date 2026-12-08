# -*- coding: utf-8 -*-
"""PaddleOCR（RapidOCR/ONNX 版）识别图片文字
用法: python ocr_paddle.py <图片路径>
输出: JSON {"ok":true,"text":"...","lines":N,"sec":x}
"""
import json
import sys
import time

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

path = sys.argv[1] if len(sys.argv) > 1 else ""
if not path:
    print(json.dumps({"ok": False, "msg": "缺少图片路径"}, ensure_ascii=False))
    sys.exit(0)

t0 = time.time()
try:
    from rapidocr_onnxruntime import RapidOCR

    engine = RapidOCR()
    out, _ = engine(path)
    lines = []
    for item in (out or []):
        # item: [box, text, score]
        if len(item) >= 3:
            txt = str(item[1]).strip()
            score = float(item[2])
            if txt and score >= 0.4:
                lines.append(txt)
    text = "\n".join(lines)
    print(json.dumps({
        "ok": bool(text),
        "text": text[:1500],
        "lines": len(lines),
        "sec": round(time.time() - t0, 2),
    }, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "msg": f"{type(e).__name__}: {e}"[:200]}, ensure_ascii=False))
