# 把图片缩到适合视觉模型的大小（避免 Ollama 收到超大图后输出乱码）
# 用法: python resize.py <输入> <输出> [maxSide]
import sys
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
maxside = int(sys.argv[3]) if len(sys.argv) > 3 else 1024

img = Image.open(src).convert("RGB")
w, h = img.size
# 小图先放大：模型对 <700px 的图几乎看不清字
SMALL_UPSCALE = 2 if max(w, h) < 700 else 1
if SMALL_UPSCALE > 1:
    img = img.resize((w * SMALL_UPSCALE, h * SMALL_UPSCALE), Image.LANCZOS)
    w, h = img.size
scale = min(1.0, maxside / max(w, h))
if scale < 1.0:
    img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
img.save(dst, "JPEG", quality=92, subsampling=0)
print(f"{img.size[0]}x{img.size[1]}")
