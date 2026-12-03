"""Synthetic test images, generated in code (nothing is committed or downloaded).

Every generator returns the PNG bytes of an 8-bit greyscale image, which is what the worker always
receives (core converts every upload to greyscale). Same call, same bytes.

- `colour_png`, `uniform_grey_png`, `noise_png`, `text_screenshot_png`, `ct_like_png`: images that
  are not chest X-rays (`NON_CHEST` lists them by name).
- `e2e_chest_xray_png`: an exact port of `syntheticChestXray()` of the stack E2E fixtures.
- `synthetic_cxr`: the rough chest-like picture of the real-model smoke test.
"""

from __future__ import annotations

import io
from collections.abc import Callable

import numpy as np
from PIL import Image, ImageDraw, ImageFont


def png_bytes(pixels: np.ndarray) -> bytes:
    """8-bit greyscale PNG of a 2D array (values are clipped to 0..255)."""
    arr = np.clip(np.asarray(pixels), 0, 255).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(arr, mode="L").save(buf, format="PNG")
    return buf.getvalue()


def _grid(height: int, width: int) -> tuple[np.ndarray, np.ndarray]:
    yy, xx = np.mgrid[0:height, 0:width]
    return xx.astype(np.float64), yy.astype(np.float64)


def colour_png(size: int = 512) -> bytes:
    """A colourful synthetic picture (gradients, a disc, stripes), decoded to greyscale."""
    xx, yy = _grid(size, size)
    red = 255 * xx / (size - 1)
    green = 255 * yy / (size - 1)
    blue = 128 + 127 * np.sin(xx / 17.0) * np.cos(yy / 23.0)
    disc = np.hypot(xx - size * 0.3, yy - size * 0.6) < size * 0.18
    red = np.where(disc, 250, red)
    green = np.where(disc, 40, green)
    blue = np.where(disc, 30, blue)
    rgb = np.stack([red, green, blue], axis=-1).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").convert("L").save(buf, format="PNG")
    return buf.getvalue()


def uniform_grey_png(size: int = 512, value: int = 128) -> bytes:
    return png_bytes(np.full((size, size), value))


def noise_png(size: int = 512, seed: int = 0) -> bytes:
    rng = np.random.default_rng(seed)
    return png_bytes(rng.integers(0, 256, (size, size)))


def text_screenshot_png(width: int = 640, height: int = 480) -> bytes:
    """Black text lines on a light page, drawn with PIL's built-in font."""
    img = Image.new("L", (width, height), 245)
    draw = ImageDraw.Draw(img)
    font = ImageFont.load_default()
    lines = [
        "def score(image):",
        "    pixels = decode(image)",
        "    return model(pixels)",
        "",
        "Patient name is not here.",
        "The quick brown fox jumps over the lazy dog.",
    ]
    for row in range(height // 20 - 1):
        draw.text((12, 10 + row * 20), lines[row % len(lines)], fill=20, font=font)
    return png_bytes(np.asarray(img))


def ct_like_png(size: int = 512, seed: int = 0) -> bytes:
    """An axial CT-like slice: round body with a bright rim, dark lungs, a spine, black outside."""
    xx, yy = _grid(size, size)
    cx, cy = size / 2, size * 0.52
    body = np.hypot((xx - cx) / (size * 0.42), (yy - cy) / (size * 0.32))
    img = np.zeros((size, size))
    img[body < 1.0] = 235  # skin and fat rim
    img[body < 0.93] = 120  # soft tissue
    for lx in (0.36, 0.64):
        lung = np.hypot((xx - size * lx) / (size * 0.12), (yy - cy) / (size * 0.17))
        img[lung < 1.0] = 25
    img[np.hypot(xx - cx, yy - size * 0.68) < size * 0.04] = 225  # vertebra
    img = img + np.random.default_rng(seed).normal(0, 4, img.shape) * (body < 1.0)
    return png_bytes(img)


def e2e_chest_xray_array(size: int = 512) -> np.ndarray:
    """Port of `syntheticChestXray(size)` (frontend/e2e/fixtures/png.ts), pixel for pixel."""
    xx, yy = _grid(size, size)
    c = size / 2
    body = np.where(np.hypot((xx - c) / (c * 0.9), (yy - c) / (c * 0.95)) < 1, 150, 20)

    def lung(cx: float) -> np.ndarray:
        return np.hypot((xx - cx) / (size * 0.16), (yy - c) / (size * 0.3)) < 1

    opacity = np.hypot(xx - size * 0.68, yy - size * 0.42) < size * 0.05
    out = np.where(lung(size * 0.33) | lung(size * 0.67), 60, body)
    return np.where(opacity, 200, out)


def e2e_chest_xray_png(size: int = 512) -> bytes:
    return png_bytes(e2e_chest_xray_array(size))


def synthetic_cxr(width: int = 600, height: int = 480) -> bytes:
    """Rough chest-X-ray-like picture: dark lungs inside a bright body, a spine, some noise."""
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    img = np.full((height, width), 40.0, dtype=np.float32)
    body = ((xx - width / 2) / (width * 0.45)) ** 2 + ((yy - height * 0.55) / (height * 0.5)) ** 2
    img[body < 1] = 190
    for cx in (0.33, 0.67):
        dx = (xx - width * cx) / (width * 0.14)
        dy = (yy - height * 0.5) / (height * 0.3)
        lung = dx**2 + dy**2
        img[lung < 1] = 70
    img[:, int(width * 0.48) : int(width * 0.52)] = 220
    img += np.random.default_rng(0).normal(0, 6, img.shape)
    buf = io.BytesIO()
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(buf, format="PNG")
    return buf.getvalue()


# the five images criterion 3 asks for (none is a chest X-ray)
NON_CHEST: dict[str, Callable[[], bytes]] = {
    "synthetic colour image": colour_png,
    "synthetic uniform grey": uniform_grey_png,
    "synthetic random noise": noise_png,
    "synthetic text screenshot": text_screenshot_png,
    "synthetic CT-like slice": ct_like_png,
}
