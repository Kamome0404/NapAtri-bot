# 把图切成 2x2 四块，分别保存（给小字/边角细节用）
# 用法: python tile.py <输入图> <输出目录> [maxSide]
import os
import sys

from PIL import Image

src, outdir = sys.argv[1], sys.argv[2]
maxside = int(sys.argv[3]) if len(sys.argv) > 3 else 900

img = Image.open(src).convert("RGB")
w, h = img.size
boxes = [
    (0, 0, w // 2, h // 2),
    (w // 2, 0, w, h // 2),
    (0, h // 2, w // 2, h),
    (w // 2, h // 2, w, h),
]
os.makedirs(outdir, exist_ok=True)
base = os.path.splitext(os.path.basename(src))[0]
for i, box in enumerate(boxes):
    tile = img.crop(box)
    tw, th = tile.size
    scale = min(1.0, maxside / max(tw, th))
    if scale < 1.0:
        tile = tile.resize((max(1, int(tw * scale)), max(1, int(th * scale))), Image.LANCZOS)
    # 小图放大一点，让模型看得清
    if max(tile.size) < 400:
        tile = tile.resize((tile.size[0] * 2, tile.size[1] * 2), Image.LANCZOS)
    p = os.path.join(outdir, f"{base}-tile{i}.jpg")
    tile.save(p, "JPEG", quality=92, subsampling=0)
    print(p)
