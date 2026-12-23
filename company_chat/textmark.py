# SPDX-License-Identifier: AGPL-3.0-only
"""文字标记只绑定当前显示账号，不包含明文身份，不收集原消息或剪贴板。"""

import hmac
import re
from collections.abc import Iterable

_ALPHABET = "\u2060\u2061\u2062\u2064"
_SEPARATOR = "\u2063"
_FRAGMENT = re.compile(r"\u2063\u2063[\u2060\u2061\u2062\u2064]{11}\u2063")


def fragments(secret: bytes, user_id: str) -> list[str]:
    """每段有独立序号和 20 位账号校验数据。三段以上才能尝试核对。"""
    if len(secret) < 32 or not user_id.startswith("@") or ":" not in user_id:
        raise ValueError("需要有效的水印密钥和账号")
    digest = hmac.digest(secret, b"text-v1\0" + user_id.encode("utf-8"), "sha256")
    symbols = "".join(_ALPHABET[(n >> shift) & 3] for n in digest[:10] for shift in (6, 4, 2, 0))
    return [
        _SEPARATOR * 2 + index + symbols[i * 10 : i * 10 + 10] + _SEPARATOR
        for i, index in enumerate(_ALPHABET)
    ]


def identify_text(parts: list[str], secret: bytes, accounts: Iterable[str]) -> str | None:
    if not isinstance(parts, list) or len(parts) > 16:
        raise ValueError("文字标记格式不正确")
    if any(not isinstance(part, str) or not _FRAGMENT.fullmatch(part) for part in parts):
        raise ValueError("只能提交提取出的文字标记")
    observed = set(parts)
    if not 3 <= len(observed) <= 4 or len({part[2] for part in observed}) != len(observed):
        return None
    matches = [account for account in dict.fromkeys(accounts) if observed.issubset(fragments(secret, account))]
    return matches[0] if len(matches) == 1 else None
