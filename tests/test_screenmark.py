"""用合成窗口与模拟相机做回归测试，不能替代显示器和手机实拍。"""

import io

import cv2
import numpy as np
import pytest
from PIL import Image

from company_chat.screenmark import HEIGHT, WIDTH, identify, overlay_png

KEY = bytes(range(32))
USERS = [f"@tester{i}:test.invalid" for i in range(12)]


def window(seed: int, marked: bool = True) -> np.ndarray:
    rng = np.random.default_rng(seed)
    w, h = [(1280, 800), (1024, 720), (1632, 930)][seed % 3]
    dark = seed % 2 == 0
    background = 29 if dark else 251
    rgb = np.full((h, w, 3), background, np.uint8)
    rgb[:, : w // 5] = [39, 41, 48] if dark else [234, 237, 240]
    color = (225, 219, 214) if dark else (23, 21, 44)
    for row in range(40, h - 10, 36):
        for left in (12, w // 5 + 58):
            n = 8 if left == 12 else int(rng.integers(6, 48))
            text = "".join(rng.choice(list("abcdeABCDE01234 "), n))
            cv2.putText(rgb, text, (left, row), cv2.FONT_HERSHEY_SIMPLEX, 0.65, color, 1, cv2.LINE_AA)
        cv2.circle(rgb, (w // 5 + 25, row - 8), 12, (22, 172, 150), -1)
    if not marked:
        return rgb
    png = overlay_png(KEY, USERS[seed % len(USERS)])
    layer = np.asarray(Image.open(io.BytesIO(png))).astype(np.float32)
    layer = cv2.resize(layer, (w, h))
    return np.rint(rgb + (layer[:, :, :3] - rgb) * layer[:, :, 3:] / 255).astype(np.uint8)


def camera(rgb: np.ndarray, seed: int, quality: int = 91) -> tuple[bytes, list[list[float]]]:
    rng = np.random.default_rng(seed)
    h, w = rgb.shape[:2]
    dst = np.float32([[0.09, 0.09], [0.93, 0.07], [0.91, 0.94], [0.08, 0.87]])
    dst += rng.uniform(-0.05, 0.05, size=(4, 2))
    sw = int(rng.integers(1250, 2000))
    sh = int(sw * 0.68)
    pts = np.float32([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]])
    transform = cv2.getPerspectiveTransform(pts, dst * np.float32([sw - 1, sh - 1]))
    img = cv2.warpPerspective(rgb, transform, (sw, sh)).astype(np.float32)
    img = cv2.GaussianBlur(img, (0, 0), rng.uniform(0.55, 1.35))
    img *= np.float32([0.91, 0.96, 0.89])
    img += np.linspace(1, 9, sw, dtype=np.float32)[None, :, None]
    img += rng.normal(0, 2.1, img.shape).astype(np.float32)
    img = np.clip(img, 0, 255).astype(np.uint8)
    _, encoded = cv2.imencode(".jpg", cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, quality])
    corners = dst + rng.uniform(-2, 2, size=(4, 2)) / [sw, sh]
    return encoded.tobytes(), corners.tolist()


def test_low_amplitude_and_account_binding():
    png = overlay_png(KEY, USERS[0])
    layer = np.asarray(Image.open(io.BytesIO(png)))
    assert layer.shape == (HEIGHT, WIDTH, 4)
    assert np.max(layer[:, :, 3]) <= 4
    assert np.ptp(layer[:, :, :2]) == 0
    assert png == overlay_png(KEY, USERS[0])
    assert png != overlay_png(KEY, USERS[1])
    assert png != overlay_png(KEY[::-1], USERS[0])
    for seed in (0, 1):
        change = window(seed).astype(float) - window(seed, False)
        assert np.abs(change).max() <= 4
        # 只对纯色区域计算可感知的纹理振幅，避免把文字自身的明暗算进去。
        assert np.std(change[:20, 400:, :2]) < 0.6


@pytest.mark.parametrize("seed", range(6))
def test_known_and_unknown_account(seed):
    photo, corners = camera(window(seed), seed)
    assert identify(photo, KEY, USERS, corners).user_id == USERS[seed]
    assert identify(photo, KEY, USERS[seed + 1 :], corners).user_id is None
    assert identify(photo, KEY[::-1], USERS, corners).user_id is None


def test_reject_ordinary_photo_and_ambiguous_evidence():
    for photo in (window(0, False), window(1, False), (window(2) // 2 + window(8) // 2)):
        image, corners = camera(photo, 4)
        assert identify(image, KEY, USERS, corners).user_id is None


def test_reject_invalid_boundaries():
    photo, _ = camera(window(0), 0)
    for corners in ([[0, 0]] * 4, [[-1, 0], [1, 0], [1, 1], [0, 1]], [[0, 0]]):
        with pytest.raises(ValueError):
            identify(photo, KEY, USERS, corners)


def test_weak_signal_requires_contributions_from_separate_regions():
    from tests.photo_stress import exposure

    settings = (0.64, 0.90, 70, 1.7)
    weak = exposure(9, *settings)
    assert identify(weak, KEY, USERS).user_id == USERS[9]
    assert identify(weak, KEY, USERS[:9]).user_id is None
    assert identify(exposure(9, *settings, marked=False), KEY, USERS).user_id is None
    # 亮色背景彻底过曝时不可勉强给出账号。
    assert identify(exposure(9, 0.88, 1.15, 90, 1.1), KEY, USERS).user_id is None
