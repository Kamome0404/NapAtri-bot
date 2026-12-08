import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

def main():
    digits, dest = sys.argv[1:]
    if not (1 <= len(digits) <= 12 and digits.isascii() and digits.isdigit()):
        raise ValueError('invalid digits')
    image = Image.new('RGB', (max(480, len(digits) * 170 + 80), 300), '#fffaf1')
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype('C:/Windows/Fonts/arialbd.ttf', 200)
    box = draw.textbbox((0, 0), digits, font=font, stroke_width=2)
    x = (image.width - (box[2] - box[0])) // 2
    y = (image.height - (box[3] - box[1])) // 2 - box[1]
    draw.text((x, y), digits, font=font, fill='#384a75', stroke_width=2)
    image.save(Path(dest), format='PNG')

if __name__ == '__main__':
    main()
