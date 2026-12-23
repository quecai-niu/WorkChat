"""独立合成手机拍屏。末轮 JPEG 量化表取自用户提供的微信样张，不包含真实图片或消息。"""

import io

import cv2
import numpy as np
import pytest
from PIL import Image

from company_chat.screenmark import identify, overlay_png
from company_chat.screenmark_tiles import PERIOD
from tests.test_screenmark import KEY, USERS, window


def marked_window(seed, zoom, marked=True):
    w, h = 1560, 1050
    rgb = cv2.resize(window(seed, False), (w, h))
    if marked:
        raw = overlay_png(KEY, USERS[seed % len(USERS)], tiled=True)
        bits = np.asarray(Image.open(io.BytesIO(raw))).astype(np.float32)
        # 与 Windows 客户端保持一致。这里只缩放图块，不改变其颜色或透明度。
        side = round(min(PERIOD, max(256, round(384 / zoom))) * zoom)
        layer = cv2.resize(bits, (side, side))
        layer = np.tile(layer, (h // side + 1, w // side + 1, 1))[:h, :w]
        rgb = np.rint(rgb + (layer[:, :, :3] - rgb) * layer[:, :, 3:] / 255).astype(np.uint8)
    return rgb


def jpeg(image, quality):
    return cv2.imencode(".jpg", image[:, :, ::-1], [cv2.IMWRITE_JPEG_QUALITY, quality])[1].tobytes()


def camera(rgb, seed, angle=-31, fraction=0.74, scale=0.92, perspective=0.045, quality=60):
    """取无窗口边角的照片或带背景的斜拍，模拟相机和转发两次有损保存。"""
    rng = np.random.default_rng(seed + 127)
    h, w = rgb.shape[:2]
    source = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    rotation = cv2.getRotationMatrix2D((0, 0), -angle, scale)[:, :2]
    dest = ((source - np.float32([w, h]) / 2) @ rotation.T).astype(np.float32)
    width, height = int(scale * w * fraction), int(scale * h * fraction)
    dest += [width / 2, height / 2]
    dest += rng.uniform(-1, 1, size=dest.shape) * h * perspective * scale
    warp = cv2.getPerspectiveTransform(source, dest)
    img = cv2.warpPerspective(rgb, warp, (width, height), borderValue=(43, 44, 48))
    img = cv2.GaussianBlur(img.astype(np.float32), (0, 0), 1.2)
    img *= np.float32([0.94, 0.86, 0.855])
    img += rng.normal(0, 2, size=img.shape).astype(np.float32)
    first = jpeg(np.clip(img, 0, 255).astype(np.uint8), 91)
    decoded = cv2.imdecode(np.frombuffer(first, np.uint8), 1)[:, :, ::-1]
    smaller = cv2.resize(decoded, None, fx=0.83, fy=0.83, interpolation=cv2.INTER_AREA)
    return jpeg(smaller, quality)


def test_tile_visibility_limits_and_binding():
    first = overlay_png(KEY, USERS[0], tiled=True)
    logo = np.asarray(Image.open(io.BytesIO(first)))
    assert first != overlay_png(KEY, USERS[1], tiled=True)
    assert first != overlay_png(KEY[::-1], USERS[0], tiled=True)
    assert np.all(logo[:, :, 3] == 4) and np.ptp(logo[:, :, :2]) == 0
    for seed in (0, 1):
        diff = marked_window(seed, 1.5).astype(float) - marked_window(seed, 1.5, False)
        assert np.abs(diff).max() <= 4
        assert np.ptp(diff[:15, 400:, 2]) <= 4


@pytest.mark.parametrize("seed,angle,fraction,zoom", [
    (0, -31, 0.62, 1.5), (1, 24, 0.55, 1.25), (2, 0, 0.5, 1), (3, -93, 0.63, 1.5),
    (4, 135, 0.71, 1), (5, 179, 0.84, 1.5),
])
def test_partial_camera_without_corners(seed, angle, fraction, zoom):
    pic = camera(marked_window(seed, zoom), seed, angle, fraction)
    match = identify(pic, KEY, USERS)
    assert match.version == 2 and match.user_id == USERS[seed]
    assert identify(pic, KEY, USERS[:seed] + USERS[seed + 1:]).user_id is None
    assert identify(pic, KEY[::-1], USERS).user_id is None


def test_partial_geometry_with_three_missing_corners():
    # 根据测试照片的窗口边缘估算拍摄几何，仅使用合成内容和实验密钥。
    points = np.float32([[-406.7, 599.6], [833.1, -164.2], [1339.9, 808.1], [101.3, 1458.5]])
    source = np.float32([[0, 0], [1559, 0], [1559, 1049], [0, 1049]])
    matrix = cv2.getPerspectiveTransform(source, points)
    for seed in (0, 1):
        rgb = marked_window(seed, 1.5)
        warp = cv2.warpPerspective(rgb, matrix, (1279, 1706), borderValue=(31, 28, 31))
        first = jpeg(cv2.GaussianBlur(warp, (0, 0), 1.3), 93)
        image = cv2.imdecode(np.frombuffer(first, np.uint8), 1)[:, :, ::-1]
        photo = jpeg(image, 60)
        assert identify(photo, KEY, USERS).user_id == USERS[seed]


def test_reject_ambiguous_and_missing_identity():
    plain = marked_window(0, 1.5, False)
    mixed = cv2.addWeighted(marked_window(0, 1.5), 0.5, marked_window(4, 1.5), 0.5, 0)
    for rgb in (plain, mixed, np.full_like(plain, 255)):
        assert identify(camera(rgb, 2), KEY, USERS).user_id is None


@pytest.mark.parametrize("seed,kind", [(14, "blend"), (5, "left"), (3, "top")])
def test_account_conflict_in_visible_parts(seed, kind):
    zoom = (1, 1.25, 1.5, 1.75)[seed % 4]
    first = marked_window(seed, zoom)
    second = marked_window(seed + 3, zoom)
    if kind == "blend":
        mixed = cv2.addWeighted(first, 0.5, second, 0.5, 0)
    else:
        mixed = first.copy()
        if kind == "left":
            mixed[:, :780] = second[:, :780]
        else:
            mixed[:525] = second[:525]
    photo = camera(mixed, seed, angle=(seed * 37 - 31) % 360)
    assert identify(photo, KEY, USERS).user_id is None


if __name__ == "__main__":
    for name, options in [
        ("局部斜拍", {}), ("小块", {"fraction": 0.5}), ("远拍", {"scale": 0.6}),
        ("强透视", {"perspective": 0.1}), ("再次压缩", {"quality": 45}),
        ("近拍局部", {"scale": 1.65, "fraction": 0.25}),
    ]:
        correct = 0
        for i in range(16):
            zoom = (1, 1.25, 1.5, 1.75)[i % 4]
            account = USERS[i % len(USERS)]
            params = dict(angle=(i * 37 - 31) % 360, **options)
            photo = camera(marked_window(i, zoom), i, **params)
            match = identify(photo, KEY, USERS)
            assert match.user_id in (account, None), (name, i, match)
            correct += match.user_id == account
            assert identify(photo, KEY, [u for u in USERS if u != account]).user_id is None, (name, i)
            control = camera(marked_window(i, zoom, False), i, **params)
            assert identify(control, KEY, USERS).user_id is None, (name, i)
        print(f"{name} 正确 {correct}/16，拒识 {16 - correct}，未标记及错误候选误判 0", flush=True)
