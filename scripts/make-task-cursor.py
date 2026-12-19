import struct, sys
from PIL import Image, ImageDraw

S = 512  # master canvas
def master(kind):
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    k = S / 32.0
    P = lambda pts: [(x * k, y * k) for x, y in pts]
    # Classic arrow, tip at (1,1): black outline, white fill.
    arrow = [(1, 1), (1, 21), (6, 16.5), (9.6, 24.5), (12.8, 23), (9.4, 15.4), (16, 15.4)]
    d.polygon(P(arrow), fill=(0, 0, 0, 255))
    inner = [(2.4, 4.2), (2.4, 18), (6.4, 14.2), (10.2, 22.6), (11.2, 22.1), (7.6, 14), (12.8, 14)]
    d.polygon(P(inner), fill=(255, 255, 255, 255))
    # Mini Clippy at the lower right: a paperclip loop with two eyes.
    cx, top = 23.5, 13.0
    w = 1.05 * k
    def loop(x0, y0, x1, y1, col, width):
        d.rounded_rectangle([x0 * k, y0 * k, x1 * k, y1 * k], radius=(x1 - x0) * k / 2, outline=col, width=int(width))
    loop(cx - 4.2, top, cx + 4.2, 31.4, (40, 40, 40, 255), w * 2.3)       # dark rim (visibility)
    loop(cx - 4.2, top, cx + 4.2, 31.4, (176, 184, 194, 255), w * 1.3)    # outer wire, silver
    loop(cx - 2.2, top + 3.2, cx + 2.2, 29.0, (40, 40, 40, 255), w * 2.0)
    loop(cx - 2.2, top + 3.2, cx + 2.2, 29.0, (210, 216, 224, 255), w * 1.0)  # inner wire
    # Eyes (white with black pupils) and brows, on the upper part of the clip.
    for ex in (cx - 2.1, cx + 2.1):
        d.ellipse([(ex - 1.9) * k, (top + 2.2) * k, (ex + 1.9) * k, (top + 6.6) * k], fill=(255, 255, 255, 255), outline=(20, 20, 20, 255), width=int(0.45 * k))
        d.ellipse([(ex - 0.55) * k, (top + 3.9) * k, (ex + 0.95) * k, (top + 5.8) * k], fill=(15, 15, 15, 255))
    d.line([((cx - 3.8) * k, (top + 1.6) * k), ((cx - 0.8) * k, (top + 1.0) * k)], fill=(20, 20, 20, 255), width=int(0.6 * k))
    d.line([((cx + 0.8) * k, (top + 1.0) * k), ((cx + 3.8) * k, (top + 1.6) * k)], fill=(20, 20, 20, 255), width=int(0.6 * k))
    if kind == 'hand':
        # Same pointer with a small blue dot on the arrow: "this is clickable".
        d.ellipse([3.6 * k, 9.0 * k, 6.6 * k, 12.0 * k], fill=(10, 100, 168, 255))
    return im

def dib(img):
    w, h = img.size
    px = img.load()
    rows = []
    for y in range(h - 1, -1, -1):
        rows.append(b''.join(struct.pack('BBBB', px[x, y][2], px[x, y][1], px[x, y][0], px[x, y][3]) for x in range(w)))
    color = b''.join(rows)
    rowbytes = ((w + 31) // 32) * 4
    mask = b''
    for y in range(h - 1, -1, -1):
        bits = 0; row = bytearray(rowbytes)
        for x in range(w):
            if px[x, y][3] == 0:
                row[x // 8] |= 0x80 >> (x % 8)
        mask += bytes(row)
    hdr = struct.pack('<IiiHHIIiiII', 40, w, h * 2, 1, 32, 0, len(color) + len(mask), 0, 0, 0, 0)
    return hdr + color + mask

def write_cur(path, kind, sizes=(32, 48, 64, 96, 128)):
    m = master(kind)
    imgs = [(s, dib(m.resize((s, s), Image.LANCZOS))) for s in sizes]
    out = struct.pack('<HHH', 0, 2, len(imgs))
    off = 6 + 16 * len(imgs)
    body = b''
    for s, data in imgs:
        hx = hy = max(0, round(s / 32.0 * 1))
        out += struct.pack('<BBBBHHII', s if s < 256 else 0, s if s < 256 else 0, 0, 0, hx, hy, len(data), off + len(body))
        body += data
    open(path, 'wb').write(out + body)
    m.resize((128, 128), Image.LANCZOS).save(path.replace('.cur', '-preview.png'))

write_cur(sys.argv[1] + '/clippy-arrow.cur', 'arrow')
write_cur(sys.argv[1] + '/clippy-hand.cur', 'hand')
print('ok')
