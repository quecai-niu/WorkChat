# SPDX-License-Identifier: AGPL-3.0-only
"""在聊天请求鉴权时复核培训账号，不转发邮箱、验证码和浏览器会话。"""

from __future__ import annotations

import hashlib
import re
from collections import OrderedDict
from pathlib import Path

from synapse.api.errors import SynapseError

ACCESS_URL = "https://learn.example.org/api/chat/access"
ADMIN_URL = "https://learn.example.org/api/admin-sso/redeem"


async def verify_archive_access(api, authorization: str) -> None:
    match = re.fullmatch(r"Bearer (AT-[a-f0-9]{64})", authorization)
    if not match:
        raise SynapseError(401, "请使用管理员邮箱登录")
    try:
        result = await api.http_client.post_json_get_json(
            ADMIN_URL, {"ticket": match[1], "audience": "archive"},
        )
    except Exception as exc:
        raise SynapseError(503, "暂时无法验证管理员身份，请稍后重试") from exc
    if not isinstance(result, dict) or result.get("active") is not True:
        raise SynapseError(401, "管理员凭证已失效，请重新登录")


def external_id(txn, user_id: str) -> str | None:
    txn.execute(
        "SELECT external_id FROM user_external_ids WHERE auth_provider='cas' AND user_id=%s",
        (user_id,),
    )
    row = txn.fetchone()
    return row[0] if row else None


class TrainingAccess:
    def __init__(self, api, key_file: str):
        self.api = api
        key = Path(key_file).read_text().strip()
        if not re.fullmatch("[a-f0-9]{64}", key):
            raise ValueError("请检查培训账号状态查询密钥")
        self.headers = {b"Authorization": [b"Bearer " + key.encode("ascii")]}
        self.checked: OrderedDict[str, int] = OrderedDict()
        api.register_account_validity_callbacks(is_user_expired=self.expired)

    async def expired(self, user_id: str) -> bool | None:
        localpart, _, host = user_id.partition(":")
        if host != self.api.server_name or not re.fullmatch("@learn_[0-9a-f]{24}", localpart):
            return None
        now = self.api.get_current_time_msec()
        if self.checked.get(user_id, 0) > now:
            return False
        subject = await self.api.run_db_interaction("company.training", external_id, user_id)
        if not subject or localpart != "@learn_" + hashlib.sha256(subject.encode()).hexdigest()[:24]:
            return True
        try:
            result = await self.api.http_client.post_json_get_json(
                ACCESS_URL, {"id": subject}, headers=self.headers,
            )
            if not isinstance(result, dict) or type(result.get("active")) is not bool:
                raise ValueError("账号状态无效")
        except Exception as exc:
            raise SynapseError(503, "暂时无法验证培训账号，请稍后重试") from exc
        if not result["active"]:
            return True
        self.checked[user_id] = now + 60_000
        self.checked.move_to_end(user_id)
        if len(self.checked) > 4096:
            self.checked.popitem(last=False)
        return False
