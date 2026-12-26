# -*- coding: utf-8 -*-
# 生成应用图标：深黑圆角方块 + 亮绿极简聊天气泡（超采样抗锯齿）
from PIL import Image, ImageDraw

S = 4                 # 超采样倍数
N = 1024              # 最终尺寸
C = N * S
BG = (12, 16, 14, 255)      # #0C100E 偏绿深黑
FG = (34, 224, 122, 255)    # #22E07A 亮绿

img = Image.new("RGBA", (C, C), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 圆角方形底板（占满整张，作为 Windows 图标本体）
r_bg = int(C * 0.225)
d.rounded_rectangle([0, 0, C - 1, C - 1], radius=r_bg, fill=BG)

# 聊天气泡主体：圆角矩形（左下角为尖角，形成极简气泡尾巴）
bx0, by0, bx1, by1 = int(C * 0.24), int(C * 0.27), int(C * 0.76), int(C * 0.705)
rb = int(C * 0.17)
d.rounded_rectangle([bx0, by0, bx1, by1], radius=rb, fill=FG, corners=(True, True, True, False))

img = img.resize((N, N), Image.LANCZOS)
img.save(r"C:\wxarc\app_icon_1024.png")

sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (40, 40), (32, 32), (24, 24), (20, 20), (16, 16)]
frames = [img.resize(sz, Image.LANCZOS) for sz in sizes]
frames[0].save(r"C:\wxarc\app.ico", format="ICO", sizes=sizes, append_images=frames[1:])
print("ok", img.size)