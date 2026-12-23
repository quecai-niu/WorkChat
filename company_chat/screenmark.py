# SPDX-License-Identifier: AGPL-3.0-only
"""Windows 窗口的低幅度色彩扩频水印。仅对已登记的账号进行匹配。"""

from __future__ import annotations

import hashlib
import hmac
import io
from collections.abc import Iterable
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageOps

from .screenmark_tiles import MIN_SCORE, match_tiles, tile
from .spacing import match_spacing

WIDTH, HEIGHT = 192, 112
# 两种色块的红绿分量完全相同，蓝色合成后最多相差 4 级。
# 亮度变化约为 0.29 级，尽量压低纯色背景上的可见纹理。
COLORS = np.array([[128, 128, 0, 4], [128, 128, 255, 4]], dtype=np.uint8)
# C 档。两色合成后的红绿分量各相差 6 级，蓝色相差 14 级。
BUBBLE_COLORS = np.array([[73, 73, 0, 14], [182, 182, 255, 14]], dtype=np.uint8)
MAX_PIXELS = 32_000_000
MAX_BYTES = 16 * 1024 * 1024


def _pattern(secret: bytes, user_id: str) -> np.ndarray:
    if len(secret) < 32 or not user_id.startswith("@") or ":" not in user_id:
        raise ValueError("需要至少 32 字节的密钥和完整的 Matrix 账号")
    seed = hmac.digest(secret, b"screen-v1\x00" + user_id.encode("utf-8"), "sha256")
    data = hashlib.shake_256(seed).digest(WIDTH * HEIGHT // 8)
    return np.unpackbits(np.frombuffer(data, dtype=np.uint8)).reshape(HEIGHT, WIDTH)


def overlay_png(secret: bytes, user_id: str, tiled: bool = False, *, bubble: bool = False) -> bytes:
    """只下发当前登录账号的透明图块。旧版全屏标记和气泡层可独立使用。"""
    bits = tile(secret, user_id) if tiled or bubble else _pattern(secret, user_id)
    colors = BUBBLE_COLORS if bubble else COLORS
    image = Image.fromarray(colors[bits])
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


@dataclass(frozen=True)
class Match:
    user_id: str | None
    score: float
    margin: float
    supporting_regions: int
    version: int = 1


def _read_photo(data: bytes) -> np.ndarray:
    if not data or len(data) > MAX_BYTES:
        raise ValueError("请选择不超过 16 MB 的照片")
    with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as photo:
        if photo.width * photo.height > MAX_PIXELS or min(photo.size) < 16:
            raise ValueError("照片过小或超过 3200 万像素")
        return np.asarray(ImageOps.exif_transpose(photo).convert("RGB"))


def _rectify(rgb: np.ndarray, corners: list[list[float]] | None) -> np.ndarray:
    import cv2

    h, w = rgb.shape[:2]
    if corners is None:
        corners = [[0, 0], [1, 0], [1, 1], [0, 1]]
    pts = np.asarray(corners, np.float32)
    if pts.shape != (4, 2) or not np.isfinite(pts).all() or pts.min() < 0 or pts.max() > 1:
        raise ValueError("需要窗口的四个归一化坐标")
    pts *= [w - 1, h - 1]
    if not cv2.isContourConvex(pts) or cv2.contourArea(pts, oriented=True) < 100_000:
        raise ValueError("请从左上角顺时针选择完整聊天窗口的四角，保证足够清晰")
    out_w, out_h = WIDTH * 4, HEIGHT * 4
    dst = np.float32([[0, 0], [out_w - 1, 0], [out_w - 1, out_h - 1], [0, out_h - 1]])
    transform = cv2.getPerspectiveTransform(pts, dst)
    return cv2.warpPerspective(rgb, transform, (out_w, out_h), flags=cv2.INTER_LINEAR)


def _residual(rectified: np.ndarray) -> np.ndarray:
    import cv2

    # 先去掉背景和大范围的光照变化，再分别对亮度及蓝黄色差做限幅。
    # 强文字边缘不能淹没平坦区域仅有几个灰阶的信号。
    rgb = rectified.astype(np.float32)
    rg = (rgb[:, :, 0] + rgb[:, :, 1]) * 0.5
    blue = rgb[:, :, 2]
    residual = np.zeros_like(rg)
    for channel, weight in ((blue - rg, 1.0), (blue * 0.25 + rg * 0.75, 0.65)):
        smooth = cv2.GaussianBlur(channel, (0, 0), 1.0)
        detail = smooth - cv2.GaussianBlur(smooth, (0, 0), 4.0)
        power = cv2.blur(detail * detail, (11, 11))
        residual += weight * np.clip(detail, -5, 5) / (1.5 + power)
    return cv2.resize(residual, (WIDTH * 2, HEIGHT * 2), interpolation=cv2.INTER_AREA)


def _score(signal: np.ndarray, bits: np.ndarray) -> tuple[float, int]:
    import cv2

    # 分区估计小范围位移以容忍四角选择误差与轻微镜头畸变。
    # 每区只投一票，避免一处强相关导致整张照片被错误归因。
    template = cv2.resize(bits.astype(np.float32) * 2 - 1, (WIDTH * 2, HEIGHT * 2))
    scores = []
    for y in range(0, 2 * HEIGHT, 56):
        for x in range(0, 2 * WIDTH, 96):
            region = signal[y : y + 56, x : x + 96]
            sample = template[y + 4 : y + 52, x + 4 : x + 92]
            corr = cv2.matchTemplate(region, sample, cv2.TM_CCORR_NORMED)
            scores.append(corr * np.float32(np.sqrt(sample.size / 4)))
    grid = np.stack(scores)
    peaks = grid.max(axis=(1, 2))
    independent = float(np.median(peaks))

    # 有损压缩后单区的信号偏弱。如果多个区域在完全相同的位移上同时
    # 命中，累加各区的有符号证据。单块贡献最多 0.5，反向证据也计入。
    # 保留独立峰值方案，应对镜头畸变造成的区域位移差异。
    coherent = np.clip(grid, -4, 4).sum(axis=0) / 8
    y, x = np.unravel_index(coherent.argmax(), coherent.shape)
    votes = int(np.count_nonzero(grid[:, y, x] > 2.5))
    if votes >= 10 and coherent[y, x] > independent:
        return float(coherent[y, x]), votes
    return independent, int(np.count_nonzero(peaks > 4))


def identify(
    photo: bytes,
    secret: bytes,
    accounts: Iterable[str],
    corners: list[list[float]] | None = None,
) -> Match:
    """自动匹配新版图块，保留旧版完整窗口和已传入四角的识别能力。"""
    rgb = _read_photo(photo)
    accounts = list(dict.fromkeys(accounts))
    if corners is None:
        h, w = rgb.shape[:2]
        spacing = match_spacing(rgb, secret, accounts)
        if min(h, w) >= 200:
            user, correlation, gap, groups = match_tiles(rgb, secret, accounts)
            if correlation >= MIN_SCORE:
                if spacing and user != spacing[0]:
                    return Match(None, 0.0, 0.0, 0, 3)
                return Match(user, round(correlation, 3), round(gap, 3), groups, 2)
        if min(h, w) >= 45 and max(h, w) <= 12 * min(h, w):
            results = [match_tiles(rgb, secret, accounts, channel) for channel in ("luma", "chroma")]
            strong = [hit for hit in results if hit[1] >= 0.5]
            if strong:
                user, correlation, gap, groups = max(strong, key=lambda hit: hit[1])
                if not user or any(hit[0] != user for hit in strong) or (spacing and spacing[0] != user):
                    return Match(None, 0.0, 0.0, 0, 4)
                if not spacing:
                    return Match(user, round(correlation, 3), round(gap, 3), groups, 4)
        if spacing:
            return Match(*spacing, 3)
        if min(h, w) < 200 or (h - 1) * (w - 1) < 100_000:
            return Match(None, 0.0, 0.0, 0, 4)
    signal = _residual(_rectify(rgb, corners))
    best = second = 0.0
    supported = 0
    candidate = None
    for user_id in accounts:
        score, regions = _score(signal, _pattern(secret, user_id))
        if score > best:
            best, second = score, best
            candidate, supported = user_id, regions
        else:
            second = max(second, score)
    margin = best - second
    if best < 5.0 or margin < 1.75 or supported < 10:
        candidate = None
    return Match(candidate, round(best, 2), round(margin, 2), supported)
