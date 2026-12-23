"""C 档半个气泡、旧版叠层及冲突账号测试。只使用模拟画面。"""

import io

import cv2
import numpy as np
import pytest
from PIL import Image

from company_chat.screenmark import identify, overlay_png
from tests.test_screenmark import KEY, USERS
from tests.test_screenmark_tiles import jpeg


def layer(user, detail=True):
    data = overlay_png(KEY, user, True, bubble=detail)
    return np.asarray(Image.open(io.BytesIO(data)))


def crop(user, seed=0, size=(140, 74), zoom=1.5, marked=True):
    w, h = size
    rgb = np.full((h, w, 3), (233, 245, 254), np.uint8)
    fill = (198, 245, 227) if seed % 2 else (38, 59, 72)
    if seed % 2 == 0:
        rgb[:] = (16, 31, 42)
    rgb[7:, 5:] = fill
    ink = (30, 45, 55) if seed % 2 else (226, 236, 246)
    cv2.putText(rgb, "Test message", (16, 32), cv2.FONT_HERSHEY_SIMPLEX, 0.52, ink, 1, cv2.LINE_AA)
    cv2.putText(rgb, "2 read", (16, 62), cv2.FONT_HERSHEY_SIMPLEX, 0.4, ink, 1, cv2.LINE_AA)
    rgb = cv2.resize(rgb, None, fx=zoom, fy=zoom)
    if marked:
        h, w = rgb.shape[:2]
        for detail, n in ((True, round(64 * zoom)), (False, 384)):
            rgba = cv2.resize(layer(user, detail), (n, n))
            y, x = np.indices((h, w))
            region = rgba[(y + seed * 31) % n, (x + seed * 13) % n].astype(np.float32)
            rgb = np.rint(rgb + (region[:, :, :3] - rgb) * region[:, :, 3:] / 255).astype(np.uint8)
    return rgb


def test_bubble_strength_and_identity():
    first = layer(USERS[0])
    assert first.shape == (64, 64, 4)
    assert np.all(first[:, :, 3] == 14)
    span = np.ptp(first[:, :, :3], axis=(0, 1)).astype(float) * 14 / 255
    np.testing.assert_allclose(span, [6, 6, 14], atol=0.05)
    assert not np.array_equal(first, layer(USERS[1]))


@pytest.mark.parametrize("seed,zoom", [(0, 1), (1, 1.25), (2, 1.5), (3, 1.75), (4, 2)])
def test_half_bubble(seed, zoom):
    target = USERS[seed]
    sample = crop(target, seed, zoom=zoom)
    image = jpeg(sample, 90)
    result = identify(image, KEY, USERS)
    assert result.user_id == target
    assert result.version == 4
    assert identify(image, KEY, [u for u in USERS if u != target]).user_id is None
    assert identify(jpeg(crop(target, seed, zoom=zoom, marked=False), 90), KEY, USERS).user_id is None


def test_partial_rotation_and_conflict():
    image = crop(USERS[1], 1, (180, 96))
    matrix = cv2.getRotationMatrix2D((135, 72), 18, 1)
    matrix[:, 2] += [20, 50]
    turned = cv2.warpAffine(image, matrix, (310, 244), borderMode=cv2.BORDER_REPLICATE)
    assert identify(jpeg(cv2.GaussianBlur(turned, (0, 0), 0.92), 70), KEY, USERS).user_id == USERS[1]
    mixed = cv2.addWeighted(image, 0.5, crop(USERS[2], 1, (180, 96)), 0.5, 0)
    assert identify(jpeg(mixed, 98), KEY, USERS).user_id is None
