"""生成 YoLen 品牌图标 v2：深空霓虹科幻风。

设计：
  - 深空渐变圆角方块（径向：中心深蓝 → 边缘近黑）
  - 微弱点阵网格（数据/科技纹理）
  - 冰蓝霓虹发光「Y」形（高斯模糊光晕 + 亮核）
  - Y 形端点与中心为发光数据节点

输出：
  build/icon.ico          多尺寸 Windows 图标（16-256）
  build/icon.png          512x512 打包用 PNG（electron-builder 用）
  src/renderer/src/assets/icon.png  128x128 应用内 logo（关于页等）

用法：python scripts/generate-icon.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

SIZE = 512
RADIUS = 112
Y_WIDTH = 34

# 品牌色系
NEON = (56, 189, 248)        # 冰蓝（主霓虹）
NEON_LIGHT = (125, 211, 252)  # 亮冰蓝（线条亮核）
NODE = (224, 242, 254)        # 节点高光
GRID = (125, 211, 252)        # 点阵网格

# 背景径向渐变：中心深蓝 → 边缘近黑
BG_CENTER = (20, 41, 77)
BG_EDGE = (6, 11, 22)

# Y 形关键点
P_LEFT = (166, 128)
P_RIGHT = (346, 128)
P_CENTER = (252, 248)
P_BOTTOM = (252, 392)
Y_POINTS = (P_LEFT, P_RIGHT, P_CENTER, P_BOTTOM)


def draw_grid(draw: ImageDraw.ImageDraw, size: int) -> None:
    """点阵网格：半透明小圆点矩阵"""
    step = 26
    r = 2
    color = (*GRID, 26)
    for x in range(step // 2, size, step):
        for y in range(step // 2, size, step):
            draw.ellipse([x - r, y - r, x + r, y + r], fill=color)


def draw_neon_y(img: Image.Image, draw: ImageDraw.ImageDraw) -> None:
    """霓虹发光 Y 形：先画光晕层模糊叠加，再画亮核与节点"""
    glow = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.line([P_LEFT, P_CENTER], fill=(*NEON, 170), width=Y_WIDTH)
    gd.line([P_RIGHT, P_CENTER], fill=(*NEON, 170), width=Y_WIDTH)
    gd.line([P_CENTER, P_BOTTOM], fill=(*NEON, 170), width=Y_WIDTH)
    for p in Y_POINTS:
        r = Y_WIDTH // 2
        gd.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=(*NEON, 170))

    # 外层光晕
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(22)))
    # 内层更强光晕
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(8)))

    # 亮核
    draw.line([P_LEFT, P_CENTER], fill=NEON_LIGHT, width=max(4, Y_WIDTH // 2))
    draw.line([P_RIGHT, P_CENTER], fill=NEON_LIGHT, width=max(4, Y_WIDTH // 2))
    draw.line([P_CENTER, P_BOTTOM], fill=NEON_LIGHT, width=max(4, Y_WIDTH // 2))
    for p in Y_POINTS:
        r = Y_WIDTH // 4
        draw.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=NODE)


def build_icon(size: int) -> Image.Image:
    """按目标尺寸绘制图标（先画 512 再缩放，保证清晰度）"""
    img = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))

    # 背景：径向渐变（中心亮 → 边缘暗），高斯模糊制造柔和过渡
    bg = Image.new('RGB', (SIZE, SIZE), BG_EDGE)
    bd = ImageDraw.Draw(bg)
    bd.ellipse([90, 90, SIZE - 90, SIZE - 90], fill=BG_CENTER)
    bg = bg.filter(ImageFilter.GaussianBlur(110))

    # 圆角遮罩
    mask = Image.new('L', (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, SIZE - 1, SIZE - 1], radius=RADIUS, fill=255)
    img.paste(bg, (0, 0), mask)

    draw = ImageDraw.Draw(img)
    draw_grid(draw, SIZE)
    draw_neon_y(img, draw)

    return img if size == SIZE else img.resize((size, size), Image.LANCZOS)


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    build_dir = root / 'build'
    assets_dir = root / 'src' / 'renderer' / 'src' / 'assets'
    build_dir.mkdir(exist_ok=True)
    assets_dir.mkdir(exist_ok=True)

    icon = build_icon(SIZE)

    sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    icon.save(build_dir / 'icon.ico', format='ICO', sizes=sizes)
    icon.save(build_dir / 'icon.png', format='PNG')
    build_icon(128).save(assets_dir / 'icon.png', format='PNG')

    print(f'[ok] icon.ico ({len(sizes)} sizes) -> {build_dir / "icon.ico"}')
    print(f'[ok] icon.png 512 -> {build_dir / "icon.png"}')
    print(f'[ok] icon.png 128 -> {assets_dir / "icon.png"}')


if __name__ == '__main__':
    main()
