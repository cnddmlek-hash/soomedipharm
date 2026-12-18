"""수메디팜 홈페이지 브랜드 자산(SMP 심볼) 생성기.

원본: downloads/business-cards-soomedicare27/assets/symbol.png (공식 SMP 심볼, 투명 PNG)
결과: projects/soomedipharm-repo/assets/brand/
  - smp-symbol.png / smp-symbol-white.png  : 헤더·푸터·방명록 마크용 (가로 600px)
  - favicon-16/32/48.png, favicon.ico       : 네이비 타일 + 흰색 SMP (브라우저 탭)
  - smp-icon-512.png                        : 구조화 데이터(JSON-LD) 로고
  - apple-touch-icon.png                    : iOS 홈 화면 (꽉 찬 네이비 정사각형, 180px)
  - og-image.png                            : SNS 링크 미리보기 (1200×630)

실행(워크스페이스 루트):
  python3 projects/soomedipharm-repo/tools/make-brand-assets.py
"""
import math
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SRC = "downloads/business-cards-soomedicare27/assets/symbol.png"
FONT_DIR = "downloads/business-cards-soomedicare27/assets"
OUT = "projects/soomedipharm-repo/assets/brand"

NAVY = (8, 25, 42)
NAVY_TOP = (13, 38, 62)
NAVY_DEEP = (5, 15, 28)
WHITE = (255, 255, 255)
MINT = (143, 240, 212)
TEAL = (46, 196, 182)
EMERALD = (34, 197, 139)
INK_LIGHT = (232, 242, 250)

SS = 6  # supersampling for vector-ish shapes


def load_symbol():
    im = Image.open(SRC).convert("RGBA")
    return im


def white_version(sym):
    alpha = sym.split()[3]
    out = Image.new("RGBA", sym.size, (255, 255, 255, 255))
    out.putalpha(alpha)
    return out


def save_symbol(sym, out_dir):
    w = 600
    h = round(sym.height * w / sym.width)
    sym.resize((w, h), Image.LANCZOS).save(os.path.join(out_dir, "smp-symbol.png"), optimize=True)
    white_version(sym).resize((w, h), Image.LANCZOS).save(
        os.path.join(out_dir, "smp-symbol-white.png"), optimize=True
    )


def rounded_tile(size, glyph, bg=NAVY, gw_ratio=0.80, radius_ratio=0.22, square=False, top=None):
    """네이비 타일 위에 SMP 글리프. square=True면 모서리를 깎지 않은 꽉 찬 정사각형."""
    n = size * SS
    im = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    mask = Image.new("L", (n, n), 0)
    md = ImageDraw.Draw(mask)
    if square:
        md.rectangle([0, 0, n - 1, n - 1], fill=255)
    else:
        md.rounded_rectangle([0, 0, n - 1, n - 1], radius=int(n * radius_ratio), fill=255)
    if top is None:
        bg_im = Image.new("RGBA", (n, n), bg + (255,))
    else:
        bg_im = Image.new("RGBA", (n, n), (0, 0, 0, 0))
        bd = ImageDraw.Draw(bg_im)
        for y in range(n):
            t = y / (n - 1)
            col = tuple(round(top[i] + (bg[i] - top[i]) * t) for i in range(3))
            bd.line([(0, y), (n, y)], fill=col + (255,))
    im.paste(bg_im, (0, 0), mask)
    gw = round(n * gw_ratio)
    gh = round(gw * glyph.height / glyph.width)
    g = glyph.resize((gw, gh), Image.LANCZOS)
    im.alpha_composite(g, ((n - gw) // 2, (n - gh) // 2))
    return im.resize((size, size), Image.LANCZOS)


def make_icons(sym, out_dir):
    white = white_version(sym)
    # 브라우저 탭용 (네이비 라운드 타일 + 흰색 SMP)
    for s in (16, 32, 48):
        rounded_tile(s, white).save(os.path.join(out_dir, f"favicon-{s}.png"), optimize=True)
    ico_master = rounded_tile(256, white)
    ico_master.save(os.path.join(out_dir, "favicon.ico"), sizes=[(16, 16), (32, 32), (48, 48)])
    rounded_tile(512, white).save(os.path.join(out_dir, "smp-icon-512.png"), optimize=True)
    # iOS 홈 화면: 꽉 찬 정사각형(시스템이 모서리를 둥글게 깎음)
    rounded_tile(180, white, gw_ratio=0.74, square=True, bg=NAVY, top=NAVY_TOP).convert("RGB").save(
        os.path.join(out_dir, "apple-touch-icon.png"), optimize=True
    )


# ---------------------------------------------------------------- OG image
def text_w(draw, font, text, tracking=0.0):
    if tracking == 0:
        return draw.textlength(text, font=font)
    return sum(draw.textlength(ch, font=font) + tracking for ch in text) - tracking


def draw_text(draw, xy, text, font, fill, tracking=0.0):
    x, y = xy
    if tracking == 0:
        draw.text((x, y), text, font=font, fill=fill)
        return x + draw.textlength(text, font=font)
    for ch in text:
        draw.text((x, y), ch, font=font, fill=fill)
        x += draw.textlength(ch, font=font) + tracking
    return x - tracking


def draw_grad_text(base, xy, text, font, c0, c1, tracking=0.0):
    """가로 그라데이션 글자: 마스크에 그라데이션을 입혀 합성."""
    dummy = ImageDraw.Draw(base)
    w = int(math.ceil(text_w(dummy, font, text, tracking))) + 4
    asc, desc = font.getmetrics()
    h = asc + desc + 4
    mask = Image.new("L", (w, h), 0)
    md = ImageDraw.Draw(mask)
    draw_text(md, (0, 0), text, font, 255, tracking)
    grad = np.zeros((h, w, 4), dtype=np.uint8)
    for x in range(w):
        t = x / max(1, w - 1)
        col = [round(c0[i] + (c1[i] - c0[i]) * t) for i in range(3)]
        grad[:, x, 0] = col[0]
        grad[:, x, 1] = col[1]
        grad[:, x, 2] = col[2]
    grad[:, :, 3] = np.array(mask)
    gim = Image.fromarray(grad, "RGBA")
    base.alpha_composite(gim, (int(xy[0]), int(xy[1])))


def og_background(w, h):
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    u = xx / (w - 1)
    v = yy / (h - 1)
    # 세로 그라데이션: 위 #123654 → 중 #08192a → 아래 #050f1c
    img = np.zeros((h, w, 3), dtype=np.float32)
    for i in range(3):
        img[:, :, i] = np.interp(v, [0.0, 0.45, 1.0], [(18, 54, 84)[i], NAVY[i], NAVY_DEEP[i]])

    def glow(cx, cy, rx, ry, color, strength, stop=0.62):
        d = np.sqrt(((u - cx) / rx) ** 2 + ((v - cy) / ry) ** 2)
        a = np.clip(1 - d / stop, 0, 1) ** 1.6 * strength
        for i in range(3):
            img[:, :, i] = img[:, :, i] * (1 - a) + color[i] * a

    glow(0.78, 0.08, 0.60, 0.70, TEAL, 0.30)
    glow(0.08, 0.88, 0.48, 0.60, EMERALD, 0.16)

    # 그리드 (68px) + 가운데로 갈수록 진하고 가장자리로 페이드
    grid = np.zeros((h, w), dtype=np.float32)
    step = 68
    grid[::step, :] = 1.0
    grid[:, ::step] = 1.0
    d = np.sqrt(((u - 0.62) / 0.75) ** 2 + ((v - 0.35) / 0.70) ** 2)
    mask = np.clip((0.78 - d) / (0.78 - 0.05), 0, 1)
    a = (grid * mask * 0.045)[:, :, None]
    img = img * (1 - a) + 255 * a
    return Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), "RGB").convert("RGBA")


def make_og(sym, out_dir):
    W, H = 1200, 630
    base = og_background(W, H)

    # 브랜드 칩 (흰 라운드 배지 위 컬러 SMP)
    chip_h, pad_x, logo_h = 118, 34, 60
    chip_w = round(pad_x * 2 + logo_h * sym.width / sym.height)
    chip = Image.new("RGBA", (chip_w * 2, chip_h * 2), (0, 0, 0, 0))
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    cx0, cy0 = 84, 78
    sd.rounded_rectangle([cx0, cy0 + 10, cx0 + chip_w, cy0 + chip_h + 10], radius=24, fill=(0, 0, 0, 110))
    shadow = shadow.filter(ImageFilter.GaussianBlur(16))
    base = Image.alpha_composite(base, shadow)
    cd = ImageDraw.Draw(chip)
    cd.rounded_rectangle([0, 0, chip_w * 2 - 1, chip_h * 2 - 1], radius=48, fill=WHITE + (255,))
    chip = chip.resize((chip_w, chip_h), Image.LANCZOS)
    logo_w = round(logo_h * sym.width / sym.height)
    logo = sym.resize((logo_w, logo_h), Image.LANCZOS)
    chip.alpha_composite(logo, (pad_x, (chip_h - logo_h) // 2))
    base.alpha_composite(chip, (cx0, cy0))

    # 오른쪽 여백에 은은한 워터마크 SMP (본문을 가리지 않도록 아주 옅게)
    wm_w = 500
    wm_h = round(wm_w * sym.height / sym.width)
    wm = white_version(sym).resize((wm_w, wm_h), Image.LANCZOS)
    wm.putalpha(wm.split()[3].point(lambda a: round(a * 0.085)))
    base.alpha_composite(wm, (W - wm_w - 60, 250))

    d = ImageDraw.Draw(base)
    bold = lambda s: ImageFont.truetype(os.path.join(FONT_DIR, "NotoSansKR-Bold.ttf"), s)
    med = lambda s: ImageFont.truetype(os.path.join(FONT_DIR, "NotoSansKR-Medium.ttf"), s)
    reg = lambda s: ImageFont.truetype(os.path.join(FONT_DIR, "NotoSansKR-Regular.ttf"), s)

    tx = cx0 + chip_w + 30
    draw_text(d, (tx, 78 - 6), "수메디팜", bold(72), WHITE + (255,), tracking=2)
    draw_text(d, (tx + 3, 78 + 74), "SOOMEDIPHARM", med(23), (255, 255, 255, 150), tracking=9)

    # 헤드라인
    hx, hy = 84, 252
    draw_text(d, (hx, hy), "부산·경남 거점", bold(60), WHITE + (255,), tracking=-1)
    draw_grad_text(base, (hx, hy + 78), "전문 의약품 CSO 파트너", bold(60), MINT, (94, 227, 182), tracking=-1)
    d = ImageDraw.Draw(base)

    draw_text(d, (hx, 452), "의원급 커버리지 · 수액 클리닉 세팅 · 학술 디테일링 · 투명 정산",
              med(25), INK_LIGHT + (185,), tracking=0)

    # 하단 구분선 + 주소·신고정보
    d.line([(hx, 524), (W - 84, 524)], fill=(255, 255, 255, 34), width=2)
    draw_text(d, (hx, 548), "soomedipharm.co.kr", bold(26), (143, 240, 212, 255), tracking=0.5)
    note = "의약품 판촉영업자 신고 완료 · 제 경자청 2026-8 호"
    nf = reg(20)
    nw = d.textlength(note, font=nf)
    draw_text(d, (W - 84 - nw, 554), note, nf, (232, 242, 250, 145))

    base.convert("RGB").save(os.path.join(out_dir, "og-image.png"), optimize=True)


def main():
    os.makedirs(OUT, exist_ok=True)
    sym = load_symbol()
    save_symbol(sym, OUT)
    make_icons(sym, OUT)
    make_og(sym, OUT)
    # 루트 favicon.ico (브라우저 기본 요청 대비)
    ico = os.path.join(OUT, "favicon.ico")
    root_ico = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "favicon.ico")
    with open(ico, "rb") as f, open(root_ico, "wb") as g:
        g.write(f.read())
    for name in sorted(os.listdir(OUT)):
        print(f"{name:24s} {os.path.getsize(os.path.join(OUT, name)):>8,d} bytes")


if __name__ == "__main__":
    main()
