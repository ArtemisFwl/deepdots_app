"""
Generates the Android app icons, notification icon and splash screens for Deepdots.
Run from the repo root:  python scripts/make_android_assets.py   (needs: pip install pillow)
"""
import os
from PIL import Image, ImageDraw

RES = os.path.join(os.path.dirname(__file__), '..', 'android', 'app', 'src', 'main', 'res')
BG = '#0f1420'
DENSITIES = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}

def draw_mark(d, cx, cy, r, ring_w, colorful=True):
    """The Deepdots mark: a progress ring with three dots inside (same as icons/icon.svg)."""
    k = r / 150
    box = [cx - r, cy - r, cx + r, cy + r]
    d.ellipse(box, outline='#232d47' if colorful else None, width=ring_w)
    d.arc(box, start=-90, end=180, fill='#6ea8ff' if colorful else 'white', width=ring_w)
    for x, y, rr, col in [(-30, -10, 44, '#ff8fa3'), (44, 34, 30, '#7ee0b5'), (34, -42, 20, '#ffd27a')]:
        d.ellipse([cx + (x - rr) * k, cy + (y - rr) * k, cx + (x + rr) * k, cy + (y + rr) * k], fill=col if colorful else 'white')

def render(size, fn):
    s = 4  # draw big, then shrink for smooth edges
    im = Image.new('RGBA', (size * s, size * s), (0, 0, 0, 0))
    fn(ImageDraw.Draw(im), size * s)
    return im.resize((size, size), Image.LANCZOS)

def save(im, *parts):
    path = os.path.join(RES, *parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im.save(path)

for name, f in DENSITIES.items():
    # Legacy square icon (rounded) and round icon
    n = int(48 * f)
    def square(d, S):
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=S * 0.22, fill=BG)
        draw_mark(d, S / 2, S / 2, S * 0.30, int(S * 0.068))
    def roundi(d, S):
        d.ellipse([0, 0, S - 1, S - 1], fill=BG)
        draw_mark(d, S / 2, S / 2, S * 0.28, int(S * 0.064))
    save(render(n, square), f'mipmap-{name}', 'ic_launcher.png')
    save(render(n, roundi), f'mipmap-{name}', 'ic_launcher_round.png')
    # Adaptive icon foreground (108dp canvas, art inside the 66dp safe zone)
    a = int(108 * f)
    save(render(a, lambda d, S: draw_mark(d, S / 2, S / 2, S * 0.21, int(S * 0.046))), f'mipmap-{name}', 'ic_launcher_foreground.png')
    # Notification icon: white silhouette on transparent (Android tints it)
    m = int(24 * f)
    save(render(m, lambda d, S: draw_mark(d, S / 2, S / 2, S * 0.40, int(S * 0.11), colorful=False)), f'drawable-{name}', 'ic_stat_deepdots.png')

# Splash screens: dark background with the mark in the middle
def splash(w, h):
    im = Image.new('RGB', (w, h), BG)
    side = int(min(w, h) * 0.34)
    mark = render(side, lambda d, S: draw_mark(d, S / 2, S / 2, S * 0.42, int(S * 0.09)))
    im.paste(mark, ((w - side) // 2, (h - side) // 2), mark)
    return im
sizes = {'mdpi': (320, 480), 'hdpi': (480, 800), 'xhdpi': (720, 1280), 'xxhdpi': (960, 1600), 'xxxhdpi': (1280, 1920)}
for name, (w, h) in sizes.items():
    save(splash(w, h), f'drawable-port-{name}', 'splash.png')
    save(splash(h, w), f'drawable-land-{name}', 'splash.png')
save(splash(480, 320), 'drawable', 'splash.png')
print('Android icons and splash screens generated.')
