"""用文字标记的真实分段顺序合成等宽字格，验证局部识别和拒识。"""

import cv2
import numpy as np
import pytest

from company_chat.screenmark import identify
from company_chat.spacing import match_spacing
from company_chat.textmark import fragments

KEY = bytes(range(32))
USERS = [f"@reader{i}:lab.test" for i in range(16)]


def paragraph(user, offset=0, rows=4, dark=False):
    symbols = "".join(part[3:-1] for part in fragments(KEY, user))
    alphabet = "\u2060\u2061\u2062\u2064"
    pattern = "".join(f"{alphabet.index(ch):02b}" for ch in symbols)[:48]
    canvas = np.full((rows * 42 + 16, 800, 3), 232, np.uint8)
    ink = (35, 35, 35)
    for i in range(rows * 24):
        x = 32 + 32 * (i % 24) + (2 if pattern[(i + offset) % 48] == "1" else -2)
        y = 26 + i // 24 * 42
        cv2.rectangle(canvas, (x - 12, y - 13), (x + 12, y + 13), ink)
        cv2.line(canvas, (x - 12, y), (x + 12, y), ink)
        cv2.line(canvas, (x, y - 13), (x, y + 13), ink, 3)
    return 255 - canvas if dark else canvas


def encode(image):
    return cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 75])[1].tobytes()


@pytest.mark.parametrize("person,offset,dark", [(0, 0, False), (7, 13, True), (11, 31, False)])
def test_cropped_message_recovers_viewer(person, offset, dark):
    image = paragraph(USERS[person], offset, dark=dark)
    for frame in (image, cv2.rotate(image, cv2.ROTATE_180)):
        match = identify(encode(frame), KEY, USERS)
        assert match.user_id == USERS[person]
        assert match.version == 3
        assert 32 <= match.supporting_regions <= 48
    assert match_spacing(image, KEY, [u for u in USERS if u != USERS[person]]) is None
    assert match_spacing(image, KEY[::-1], USERS) is None


def test_horizontal_angle_conventions(monkeypatch):
    from company_chat.spacing import _deskew

    image = paragraph(USERS[0])
    for angle in (-90, 90):
        monkeypatch.setattr(cv2, "minAreaRect", lambda _: ((400, 92), (148, 760), angle))
        assert np.array_equal(_deskew(image), 255 * (image[:, :, 0] < 128))


def test_rotated_message():
    image = paragraph(USERS[0], 13)
    rotation = cv2.getRotationMatrix2D((400, 92), 12, 1.15)
    rotation[:, 2] += [100, 128]
    turned = cv2.warpAffine(image, rotation, (1000, 440), borderMode=cv2.BORDER_REPLICATE)
    assert identify(encode(turned), KEY, USERS).user_id == USERS[0]


def test_insufficient_spacing_or_conflicting_markers(monkeypatch):
    assert identify(encode(paragraph(USERS[0], rows=1)), KEY, USERS).user_id is None
    for shape in [(16, 20000, 3), (96, 240, 3)]:
        assert identify(encode(np.full(shape, 235, np.uint8)), KEY, USERS).user_id is None
    mixed = np.vstack([paragraph(USERS[0]), paragraph(USERS[1])])
    assert match_spacing(mixed, KEY, USERS) is None
    monkeypatch.setattr("company_chat.screenmark.match_tiles", lambda *_: (USERS[2], 0.9, 0.45, 16))
    assert identify(encode(paragraph(USERS[0], rows=6)), KEY, USERS).user_id is None
