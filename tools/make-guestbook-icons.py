"""수메디팜 방명록 PWA 아이콘 생성기.

앱 아이콘은 홈 화면에서 알아보기 쉬워야 해서, 브랜드 색(네이비·민트·에메랄드) 위에
'서명이 들어간 방명록 용지'를 그린다. 브랜드 마크(S 리본)는 앱 안 헤더·문서 하단에 들어간다.
"""
import numpy as np
from PIL import Image, ImageDraw

NAVY_A = (14, 41, 66)
NAVY_B = (8, 25, 42)
WHITE = (255, 255, 255)
LINE = (203, 216, 228)
MINT = (143, 240, 212)
EMERALD = (34, 197, 139)
S = 8  # supersampling factor


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def grad(size):
    arr = np.zeros((size, size, 3), dtype=np.uint8)
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            arr[y, x] = lerp(NAVY_A, NAVY_B, t)
    return Image.fromarray(arr, "RGB")


def cubic(p0, p1, p2, p3, n=80):
    pts = []
    for i in range(n + 1):
        t = i / n
        mt = 1 - t
        pts.append((mt**3 * p0[0] + 3 * mt**2 * t * p1[0] + 3 * mt * t**2 * p2[0] + t**3 * p3[0],
                    mt**3 * p0[1] + 3 * mt**2 * t * p1[1] + 3 * mt * t**2 * p2[1] + t**3 * p3[1]))
    return pts


def draw_art(size, maskable=False):
    """returns RGBA image of the artwork (sheet + signature) at `size`, transparent bg"""
    w = size * S
    img = Image.new("RGBA", (w, w), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    scale = 0.62 if maskable else 0.70   # share of the tile the sheet occupies
    sw = w * scale
    ox = (w - sw) / 2
    oy = (w - sw) / 2
    u = sw / 100.0  # unit

    def R(x, y):
        return (ox + x * u, oy + y * u)

    # sheet
    x0, y0, x1, y1 = R(16, 8)[0], R(16, 8)[1], R(84, 92)[0], R(84, 92)[1]
    rad = 8 * u
    # soft drop shadow
    sh = Image.new("RGBA", (w, w), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sh)
    sd.rounded_rectangle([x0, y0 + 3 * u, x1, y1 + 3 * u], radius=rad, fill=(0, 0, 0, 90))
    from PIL import ImageFilter
    sh = sh.filter(ImageFilter.GaussianBlur(6 * u))
    img = Image.alpha_composite(img, sh)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([x0, y0, x1, y1], radius=rad, fill=WHITE)

    # header title bar (mint)
    d.rounded_rectangle([R(26, 20)[0], R(26, 20)[1], R(63, 26)[0], R(63, 26)[1]],
                        radius=3 * u, fill=EMERALD)
    # text lines
    for i, (lw, ly) in enumerate(([34, 36], [46, 46], [40, 56])):
        d.rounded_rectangle([R(26, ly)[0], R(26, ly)[1], R(26 + lw, ly + 3)[0], R(26 + lw, ly + 3)[1]],
                            radius=1.5 * u, fill=LINE)

    # signature baseline + stroke
    d.line([R(26, 82), R(74, 82)], fill=LINE, width=max(2, int(1.6 * u)))
    sig = (cubic((29, 78), (33, 66), (36, 72), (40, 74))
           + cubic((40, 74), (45, 76), (48, 62), (53, 70))
           + cubic((53, 70), (57, 76), (62, 72), (71, 66)))
    pts = [R(x, y) for x, y in sig]
    lw = max(3, int(round(3.4 * u)))
    d.line(pts, fill=EMERALD, width=lw, joint="curve")
    for p in pts:
        d.ellipse([p[0] - lw / 2, p[1] - lw / 2, p[0] + lw / 2, p[1] + lw / 2], fill=EMERALD)
    # brand dot
    r = 4.2 * u
    cxx, cyy = R(74, 20)
    d.ellipse([cxx - r, cyy - r, cxx + r, cyy + r], fill=MINT)
    return img


def make(size, path, maskable=False):
    base = grad(size).convert("RGBA")
    if maskable:
        tile = base
    else:
        mask = Image.new("L", (size * 4, size * 4), 0)
        md = ImageDraw.Draw(mask)
        md.rounded_rectangle([0, 0, size * 4 - 1, size * 4 - 1], radius=int(size * 4 * 0.215), fill=255)
        mask = mask.resize((size, size), Image.LANCZOS)
        tile = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        tile.paste(base, (0, 0), mask)
    art = draw_art(size, maskable).resize((size, size), Image.LANCZOS)
    out = Image.alpha_composite(tile, art)
    if not maskable:
        out.save(path, "PNG")
    else:
        out.convert("RGB").save(path, "PNG")
    print("wrote", path, out.size)


if __name__ == "__main__":
    out = "projects/soomedipharm-repo/guestbook/"
    make(512, out + "icon-512.png")
    make(192, out + "icon-192.png")
    make(180, out + "icon-180.png")
    make(512, out + "icon-maskable-512.png", maskable=True)
    # small-size previews for checking legibility
    for n in (192, 512):
        im = Image.open(out + f"icon-{n}.png").convert("RGBA")
        im.resize((64, 64), Image.LANCZOS).save(f".scratch/icon-preview-{n}-64.png")
