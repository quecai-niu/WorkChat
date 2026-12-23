# SPDX-License-Identifier: AGPL-3.0-only
"""重复纹理采用四个定位频率。平移只影响相位，裁掉窗口边框也能估算旋转和缩放。"""

from __future__ import annotations

import hashlib
import hmac
from collections.abc import Iterable

import numpy as np

# 统一使用 CSS 像素，屏幕缩放、拍摄距离和相机角度由解码器估算。
PERIOD = 352
MIN_SCORE = 0.48
_SIZE = 64
_PHASES = 32
_PILOTS = np.float32([[5, 0], [0, 5], [4, 4], [-4, 4]])
_XY = np.indices((_SIZE, _SIZE), dtype=np.float32)[::-1].transpose(1, 2, 0)
_GRID = (_XY + _SIZE // 2) % _SIZE - _SIZE // 2
_RADII = np.linalg.norm(_GRID, axis=2)
_BAND = (_RADII >= 2.5) & (_RADII <= 9.5)
# 定位频率和周围的泄漏区不能参与账号打分，避免所有账号都得分。
for _point in np.concatenate([_PILOTS, -_PILOTS]):
    _BAND &= np.linalg.norm(_GRID - _point, axis=2) > 1.45
_FREQ = _GRID[_BAND]
_X, _Y = _FREQ.astype(int).T
_HALF = (_Y > 0) | ((_Y == 0) & (_X > 0))
_SYNC = np.cos(_XY @ _PILOTS.T * (np.pi * 2 / _SIZE) + np.float32([0.3, 1.8, -2.4, 0.7])).sum(axis=2)


def tile(secret: bytes, user_id: str) -> np.ndarray:
    """确定性的单账号图块。在 JPEG 色度降采样后保留中低频分量。"""
    if len(secret) < 32 or not user_id.startswith("@") or ":" not in user_id:
        raise ValueError("需要至少 32 字节的密钥和完整的 Matrix 账号")
    seed = hmac.digest(secret, b"screen-v2\0" + user_id.encode("utf-8"), "sha256")
    data = hashlib.shake_256(seed).digest(_SIZE * _SIZE)
    noise = np.frombuffer(data, np.uint8).reshape(_SIZE, _SIZE)
    wave = np.fft.ifft2(np.fft.fft2(noise) * _BAND).real
    return (wave / wave.std() + _SYNC * 0.67 > 0).astype(np.uint8)


def _spectrum(rgb: np.ndarray, channel: str | None) -> tuple[np.ndarray, np.ndarray, int, float]:
    import cv2

    # 半个气泡只有一两个周期。统一近拍尺寸，保留足够的频谱采样点。
    limit = 416 if channel else 1152
    scale = min(1.0, limit / max(rgb.shape[:2]))
    img = cv2.resize(rgb, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA).astype(np.float32)
    h, w = img.shape[:2]
    side = 512 if channel else (1536 if max(w, h) > 740 else 1024)
    # JPEG 压缩后蓝黄色差可能被抹掉，独立核对明暗和色差，避免把文字边缘当作信号。
    if channel == "luma":
        signal = img @ np.float32([0.25, 0.6, 0.15])
    else:
        signal = img[:, :, 2] - 0.5 * (img[:, :, 0] + img[:, :, 1])
    if channel:
        smooth = cv2.GaussianBlur(signal, (0, 0), 0.72)
        detail = smooth - cv2.GaussianBlur(smooth, (0, 0), 3.8)
        power = cv2.blur(detail * detail, (5, 5))
        signal = np.clip(detail, -8, 8) / np.sqrt(6 + power) * np.minimum(1, 250 / (power + 10))
    else:
        smooth = cv2.GaussianBlur(signal, (0, 0), 1.6)
        detail = smooth - cv2.GaussianBlur(smooth, (0, 0), min(16, max(w, h) / 60))
        power = cv2.blur(detail * detail, (23, 23))
        signal = np.clip(detail, -5, 5) / (1.5 + power)
    for axis, length in enumerate((h, w)):
        fade = np.minimum(1, (1 - np.abs(np.linspace(-1, 1, length))) * (8 if channel else 6))
        signal *= fade[:, None] if axis == 0 else fade
    buf = np.zeros((side, side), np.float32)
    buf[(side - h) // 2 : (side - h) // 2 + h, (side - w) // 2 : (side - w) // 2 + w] = signal
    fft = cv2.dft(buf, flags=cv2.DFT_COMPLEX_OUTPUT)
    # 只保留有用的低频区域。相位原点移到照片中央，便于亚像素插值。
    indices = np.arange(-200, 200)
    cut = fft[indices[:, None], indices]
    cut[1::2] *= -1
    cut[:, 1::2] *= -1
    return cut, cv2.magnitude(cut[:, :, 0], cut[:, :, 1]), side, scale


def _peaks(amp: np.ndarray, side: int) -> tuple[np.ndarray, np.ndarray]:
    import cv2

    center = amp.shape[0] // 2
    dy, dx = np.ogrid[-center:center, -center:center]
    distance = np.hypot(dx, dy)
    background = cv2.GaussianBlur(amp, (0, 0), 8.0)
    relative = amp / (background + 0.03 * amp.mean() + 1e-5)
    maxima = amp == cv2.dilate(amp, np.ones((5, 5), np.float32))
    # 小范围近拍时频峰靠近中心，相邻分量会抬高局部背景。只放宽几何候选，
    # 同时考虑峰值强度，后续账号相关性、相位和唯一性条件保持一致。
    prominent = (relative > 1.8) | ((distance < 21) & (relative > 1.1))
    # 64 像素气泡纹理的定位峰比旧版全屏纹理离中心更远。
    radius = side / (5.8 if side == 512 else 14)
    y, x = np.where(maxima & (distance > 5.25) & (distance < radius) & prominent)
    priority = relative[y, x] * np.sqrt(1 + 0.1 * amp[y, x] / (amp.mean() + 1e-6))
    order = priority.argsort()[::-1][:112]
    x, y = x[order], y[order]

    def offset(a, b, c):
        return (a - c) / np.minimum(2 * (a - 2 * b + c), -1e-5)

    xx = x - center + offset(amp[y, x - 1], amp[y, x], amp[y, x + 1])
    yy = y - center + offset(amp[y - 1, x], amp[y, x], amp[y + 1, x])
    return np.stack([xx, yy], axis=1).astype(np.float32), relative


def _bases(amp: np.ndarray, side: int) -> list[np.ndarray]:
    import cv2

    points, relative = _peaks(amp, side)
    # 两组近似正交的定位峰，允许非等比缩放和斜拍。任意一组可提出候选。
    p = points[points[:, 0] >= 0]
    area = p[:, 0, None] * points[:, 1] - p[:, 1, None] * points[:, 0]
    lengths = (p * p).sum(axis=1)[:, None] + (points * points).sum(axis=1)
    i, j = np.where(area > 0.458 * lengths)
    if not len(i):
        return []
    axes = np.stack([p[i], points[j]], axis=1)
    diagonal = np.float32([[0.625, -0.625], [0.625, 0.625]]) @ axes
    basis = np.concatenate([axes, diagonal]) / 5
    predicted = _PILOTS @ basis

    def strength(field):
        dilated = cv2.dilate(field, np.ones((3, 3), np.float32))
        return cv2.remap(dilated, predicted + amp.shape[0] // 2, None, cv2.INTER_LINEAR)

    shape = np.linalg.det(basis) / (basis * basis).sum(axis=(1, 2))
    scores = (np.minimum(strength(relative), 8) ** 1.1).sum(axis=1)
    scores *= np.minimum(1, 10 * (shape - 0.39)) * (np.median(strength(amp), axis=1) + 1)
    results = []
    for index in scores.argsort()[::-1][:70]:
        error = np.linalg.norm(predicted[index, :, None, :] - points[None, :, :], axis=2)
        found = error.min(axis=1) < 1.65
        matrix, _, rank, _ = np.linalg.lstsq(_PILOTS[found], points[error.argmin(axis=1)[found]], rcond=None)
        if rank < 2:
            continue
        # 四种直角旋转在账号匹配时统一处理。
        angle = np.arctan2(matrix[0, 1], matrix[0, 0])
        quarter = np.float32([[0, 1], [-1, 0]])
        matrix = np.linalg.matrix_power(quarter, -int(np.rint(angle / (np.pi / 2)))) @ matrix
        if any(np.linalg.norm(matrix - old) < 0.16 for old in results):
            continue
        results.append(matrix)
        if len(results) == 10:
            break
    return results


def _sample(fft: np.ndarray, coords: np.ndarray) -> np.ndarray:
    import cv2

    values = cv2.remap(fft, coords.astype(np.float32) + fft.shape[0] // 2, None, cv2.INTER_LINEAR)
    return values[:, :, 0] + 1j * values[:, :, 1]


def _peak_shift(surface: np.ndarray, x: int, y: int) -> np.ndarray:
    """对离散峰做抛物线插值。避免同一张图因恰好落在两格中间而错失峰值。"""
    def refine(line, k):
        left, middle, right = line[k - 1], line[k], line[(k + 1) % _PHASES]
        return k + (left - right) / min(2 * (left - 2 * middle + right), -1e-6)

    return np.float32([refine(surface[y], x), refine(surface[:, x], y)]) * (2 * np.pi / _PHASES)


def _conflicting(fft, size, side, scale, pose, accounts, secret, candidate) -> bool:
    """在相同拍摄角度和位移下核对画面不同部分，避免把两个账号的叠图归给其中一人。"""
    basis, rotation, shift, main = pose
    h, w = size
    # 由频谱相邻采样直接得到整张、两侧、上下及四个角的平滑加权信号。
    spacing = 0.65 * side / (np.array([w, h]) * scale)
    offsets = np.mgrid[-1:2, -1:2].reshape(2, -1).T * spacing
    coords = np.concatenate([_FREQ, _PILOTS]) @ basis
    patch = _sample(fft, coords + offsets[:, None, :]).reshape(3, 3, -1)
    windows = np.complex64([[0, 1, 0], [-0.5j, 1, 0.5j], [0.5j, 1, -0.5j]])
    local = np.einsum("ij,kl,jln->ikn", windows, windows, patch).reshape(9, -1)
    pilots = local[:, -4:]
    phase = np.angle(pilots[1:] * pilots[0].conj())
    delta = -phase @ np.linalg.pinv(_PILOTS).T
    local = local[:, :-4]
    local[1:] *= np.exp(1j * (np.clip(delta, -0.25, 0.25) @ _FREQ.T))
    local /= np.maximum(abs(local), np.median(abs(local), axis=1)[:, None] * 2 + 1e-4)
    local /= np.linalg.norm(local, axis=1)[:, None] + 1e-5
    aligned = local * np.exp(1j * (_FREQ @ shift))
    strength = (aligned * main.conj()).real.sum(axis=1)
    residual = aligned - main * strength[:, None]
    residual /= np.linalg.norm(residual, axis=1)[:, None] + 1e-5

    # 去掉首选账号的信号，如果仍有独立纹理，或某块存在势均力敌的另一账号，则拒绝归因。
    for account in accounts:
        if account == candidate:
            continue
        bits = np.rot90(tile(secret, account), rotation)
        other = np.fft.fft2(bits)[_BAND]
        other /= np.linalg.norm(other)
        support = (residual * other.conj()).real.sum(axis=1)
        competing = (aligned * other.conj()).real.sum(axis=1) > strength - 0.06
        if np.any(support > 0.34) or np.any((support > 0.29) & competing):
            return True
    return False


def match_tiles(
    rgb: np.ndarray, secret: bytes, accounts: Iterable[str], channel: str | None = None,
) -> tuple[str | None, float, float, int]:
    """在频域直接校正角度与缩放，比较各账号在全部平移位置的相关性。"""
    fft, amp, side, scale = _spectrum(rgb, channel)
    bases = _bases(amp, side)
    if not bases:
        return None, 0.0, 0.0, 0
    signal = _sample(fft, _FREQ @ np.asarray(bases))
    signal /= np.maximum(abs(signal), np.median(abs(signal), axis=1)[:, None] * 2 + 1e-4)
    signal /= np.linalg.norm(signal, axis=1)[:, None] + 1e-5
    carriers = _sample(fft, _PILOTS @ np.asarray(bases))
    carriers /= abs(carriers) + 1e-5
    cube = np.zeros((len(bases), 4, _PHASES, _PHASES), np.complex64)
    best = second = 0.0
    votes = 0
    candidate = None
    pose = None
    confirmed = 0
    accounts = tuple(accounts)
    for account in accounts:
        pattern = tile(secret, account).astype(np.float32)
        template = np.fft.fft2(np.stack([np.rot90(pattern, k) for k in range(4)]))
        target = template[:, _BAND]
        target /= np.linalg.norm(target, axis=1)[:, None]
        correlation = signal[:, None, :] * target.conj()
        cube[:, :, _Y, _X] = correlation
        matches = np.fft.ifft2(cube).real * (_PHASES * _PHASES)
        index = np.unravel_index(matches.argmax(), matches.shape)
        i, rotation, y, x = index
        shift = _peak_shift(matches[i, rotation], x, y)
        aligned = (correlation[i, rotation] * np.exp(1j * (_FREQ @ shift))).real
        score = float(aligned.sum())
        px, py = _PILOTS.astype(int).T
        reference = template[rotation, py, px]
        phase = carriers[i] * reference.conj() / (abs(reference) + 1e-5)
        agreement = (phase * np.exp(1j * (_PILOTS @ shift))).real.mean()
        if score >= 0.41 and agreement >= 0.6:
            confirmed += 1
        if score <= best:
            second = max(second, score)
            continue
        best, second = score, best
        pose = (bases[i], rotation, shift, target[rotation])
        # 实信号的共轭点只能投一次票。定位相位与身份数据必须指向同一平移。
        evidence = aligned[_HALF]
        groups = np.bincount(np.arange(evidence.size) % 16, weights=evidence)
        votes = int(np.count_nonzero(groups > 0))
        candidate = account if agreement >= 0.65 else None

    margin = best - second
    threshold, min_gap = (0.50, 0.09) if channel else (MIN_SCORE, 0.075)
    if confirmed != 1 or best < threshold or margin < min_gap or votes < 13:
        candidate = None
    elif candidate and pose and len(accounts) > 1:
        if _conflicting(fft, rgb.shape[:2], side, scale, pose, accounts, secret, candidate):
            candidate = None
    return candidate, best, margin, votes
