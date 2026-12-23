# SPDX-License-Identifier: AGPL-3.0-only
"""只读取字格的几何位移。无需 OCR、消息正文或精确选择窗口四角。"""

from __future__ import annotations

import hmac
import math

import numpy as np

PERIOD = 48


def _pattern(secret: bytes, user_id: str) -> np.ndarray:
    # 与客户端收到的四段不可见标记使用相同顺序，跳过每段的序号。
    digest = hmac.digest(secret, b"text-v1\0" + user_id.encode("utf-8"), "sha256")
    return np.unpackbits(np.frombuffer(digest[:PERIOD // 8], np.uint8)).astype(np.float32) * 2 - 1


def _deskew(rgb: np.ndarray) -> np.ndarray | None:
    import cv2

    scale = min(1.0, 2048 / max(rgb.shape[:2]))
    if min(rgb.shape[:2]) * scale < 10:
        return None
    if scale < 1:
        rgb = cv2.resize(rgb, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    if np.ptp(gray) < 38:
        return None
    _, ink = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
    if cv2.countNonZero(ink) > ink.size / 2:
        ink = 255 - ink
    count = cv2.countNonZero(ink)
    if count < 180 or count > ink.size * 0.43:
        return None
    _, (width, height), angle = cv2.minAreaRect(cv2.findNonZero(ink))
    if height > width:
        angle -= 90
    # 不同 OpenCV 版本可能用 -90 或 +90 表示横排。避免把水平消息额外翻转一次。
    angle = (angle + 90) % 180 - 90
    if abs(angle) < 0.05:
        return ink
    radians = math.radians(angle)
    c, s = abs(math.cos(radians)), abs(math.sin(radians))
    h, w = ink.shape
    out_w, out_h = round(w * c + h * s), round(w * s + h * c)
    matrix = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1)
    matrix[:, 2] += [(out_w - w) / 2, (out_h - h) / 2]
    return cv2.warpAffine(ink, matrix, (out_w, out_h), flags=cv2.INTER_NEAREST)


def _row(projection: np.ndarray, height: int) -> np.ndarray | None:
    import cv2

    # 从等宽汉字的纵向投影找到字格周期。对轻微透视引起的连续缩放拟合二次相位。
    occupied = np.flatnonzero(projection > height * 0.04)
    if not len(occupied):
        return None
    left, right = occupied[[0, -1]]
    width = int(right + 1 - left)
    if width < height * 6:
        return None
    line = projection[left:right + 1]
    wave = line - line.mean()
    size = cv2.getOptimalDFTSize(width * 12)
    spectrum = np.abs(np.fft.rfft(wave, size))
    band = np.arange(round(size / (height * 1.65)), round(size / (height * 0.95)))
    peak = band[np.argmax(spectrum[band])]
    if spectrum[peak] < line.sum() * 0.095:
        return None
    a, b, c = spectrum[peak - 1:peak + 2]
    pitch = size / (peak + (a - c) / min(2 * (a - 2 * b + c), -1e-5))
    x = np.arange(width)
    signal = wave * np.exp(-2j * np.pi * x / pitch)
    curve = (x / (width - 1) - 0.5) ** 2 - 0.25
    bends = np.arange(-14, 15) * 0.18
    sums = (signal[None, :] * np.exp(-2j * np.pi * bends[:, None] * curve)).sum(axis=1)
    best = np.argmax(abs(sums) / (1 + 0.016 * np.abs(bends)))
    phase = (-np.angle(sums[best]) / (2 * np.pi)) % 1
    if phase < 0.1:
        phase += 1
    grid = x / pitch + bends[best] * curve
    positions = np.arange(np.ceil(width / pitch)) + phase
    positions = positions[positions <= grid[-1] + 0.43]
    if not len(positions):
        return None
    centers = left + np.interp(positions, grid, x)
    if positions[-1] > grid[-1]:
        centers[-1] += (positions[-1] - grid[-1]) * pitch

    # 标点、窄字和残缺的字格可占位，但不投票。用每个字左右边界的中点衡量位移。
    samples = np.rint(centers[:, None] + np.arange(-0.47 * pitch, 0.47 * pitch + 0.01)).astype(int)
    dark = projection[np.clip(samples, 0, len(projection) - 1)] > height * 0.065
    idx = np.arange(len(samples))
    start = samples[idx, dark.argmax(axis=1)]
    end = samples[idx, -1 - dark[:, ::-1].argmax(axis=1)]
    widths = (end - start + 1) / pitch
    shift = ((start + end) * 0.5 - centers) / pitch
    valid = (widths > 0.57) & (widths < 0.926) & (abs(shift) < 0.19)
    neg, pos = shift[valid & (shift < 0)], shift[valid & (shift >= 0)]
    if valid.sum() >= 8 and len(neg) and len(pos):
        shift -= np.clip((np.median(neg) + np.median(pos)) * 0.5, -0.05, 0.05)
    return np.where(valid & (abs(shift) > 0.016), np.clip(shift / 0.048, -1, 1), 0)


def _read(ink: np.ndarray) -> np.ndarray | None:
    width = ink.shape[1]
    occupied = np.flatnonzero((ink > 0).sum(axis=1) > max(1, width * 0.012))
    if not len(occupied):
        return None
    rows = []
    for block in np.split(occupied, np.flatnonzero(np.diff(occupied) > 1) + 1):
        if len(block) < 10:
            continue
        row = _row((ink[block] > 0).sum(axis=0), len(block))
        if row is not None:
            rows.append(row)
        if len(rows) >= 24:
            break
    if not rows:
        return None
    # 重复的同一位置只能改善抗噪性，不能凭重复次数抬高独立证据数量。
    values = np.concatenate(rows)
    index = np.arange(len(values)) % PERIOD
    counts = np.bincount(index, weights=values != 0, minlength=PERIOD)
    return np.bincount(index, weights=values, minlength=PERIOD) / np.maximum(counts, 1)


def match_spacing(rgb: np.ndarray, secret: bytes, accounts: list[str]) -> tuple[str, float, float, int] | None:
    """从任意字格起点或倒置照片识别。歧义、短句和无标记样本均拒识。"""
    ink = _deskew(rgb)
    if ink is None or not accounts:
        return None
    score = _read(ink)
    if score is None:
        return None
    support = int((np.abs(score) > 0.34).sum())
    weight = np.abs(score).sum()
    if support < 32 or weight < 27:
        return None
    orientations = np.array([score, -score[::-1]])
    shifts = np.stack([np.roll(orientations, i, axis=1) for i in range(PERIOD)]).reshape(-1, PERIOD)
    patterns = np.stack([_pattern(secret, account) for account in accounts])
    scores = patterns @ shifts.T / weight
    best = scores.max(axis=1)
    idx = int(best.argmax())
    margin = best[idx] - np.delete(best, idx).max(initial=0)
    if best[idx] < 0.88 or margin < 0.12:
        return None
    agreement = shifts[scores[idx].argmax()] * patterns[idx]
    errors = int((agreement < -0.34).sum())
    # 同时考虑所有账号、两种方向和每个循环起点。此筛选不代表真实环境的准确率。
    chance = sum(math.comb(support, i) for i in range(errors + 1)) / 2**support
    if chance * len(accounts) * len(shifts) > 1e-5:
        return None
    return accounts[idx], round(float(best[idx]), 3), round(float(margin), 3), support
