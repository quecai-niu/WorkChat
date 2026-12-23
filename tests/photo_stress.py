"""可重跑的模拟拍屏压力测试。与实机盲测成绩分别统计。"""

import cv2
import numpy as np

from company_chat.screenmark import identify
from tests.test_screenmark import KEY, USERS, window


def exposure(seed, scale, gain, quality, blur, marked=True):
    rng = np.random.default_rng(seed + 929)
    src = window(seed, marked)
    width = int(1600 * scale)
    resized = cv2.resize(src, (width, int(width * 0.62)), interpolation=cv2.INTER_AREA)
    gray = np.float32([0.85, 1.1, 1.0])
    img = np.clip(resized.astype(np.float32) * gain + 3.0, 0, 255)
    img = cv2.GaussianBlur(img, (0, 0), blur)
    img = np.clip(img + rng.normal(0, 1.4, img.shape) * gray, 0, 255).astype(np.uint8)
    _, data = cv2.imencode(".jpg", cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, quality])
    return data.tobytes()


if __name__ == "__main__":
    cases = [
        ("清晰", 1.0, 0.94, 92, 1.0), ("缩放", 0.75, 1.0, 92, 1.0),
        ("模糊", 0.65, 0.96, 82, 1.6), ("过曝", 0.88, 1.15, 90, 1.1),
        ("压缩", 0.64, 0.90, 70, 1.7), ("小图", 0.35, 0.89, 88, 0.85),
    ]
    for title, *params in cases:
        correct = 0
        for seed in range(16):
            account = USERS[seed % len(USERS)]
            positive = exposure(seed, *params)
            negative = exposure(seed, *params, marked=False)
            match = identify(positive, KEY, USERS)
            assert match.user_id in (account, None), (title, seed, match)
            assert identify(negative, KEY, USERS).user_id is None, (title, seed, "无水印被误认")
            others = [user for user in USERS if user != account]
            assert identify(positive, KEY, others).user_id is None, (title, seed, "候选中没有本人")
            correct += match.user_id == account
        print(f"{title} 正确 {correct}，拒识 {16 - correct}，无标记及错误候选误判 0", flush=True)
