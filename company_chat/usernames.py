# SPDX-License-Identifier: AGPL-3.0-only
"""数字用户名始终由本机数据库分配。对话和鉴权仍使用不可变的内部账号。"""

import re

from synapse.api.errors import SynapseError

NUMBER = re.compile(r"[1-9][0-9]{9}")


def known(txn, user: str, ids: list[str] | None = None) -> dict[str, str]:
    if ids is None:
        # 首次只带回本人和当前会话成员，避免下发全站目录。
        txn.execute(
            """SELECT account, username FROM company.usernames WHERE account = ? OR account IN (
                   SELECT m.user_id FROM local_current_membership m
                   JOIN local_current_membership me USING (room_id)
                   WHERE me.user_id = ? AND me.membership = 'join'
                   AND m.membership IN ('join', 'invite')
               )""",
            (user, user),
        )
    else:
        # 新成员、历史读者与目录中已经知道完整 ID 的人。只返回数字，不扩展个人资料。
        txn.execute(
            """SELECT n.account, n.username FROM company.usernames n JOIN users u ON u.name = n.account
               WHERE n.account = ANY(?) AND (n.account = ? OR
                    (u.admin = 0 AND u.is_guest = 0 AND u.user_type IS NULL AND u.appservice_id IS NULL))""",
            (ids, user),
        )
    return dict(txn.fetchall())


def find(txn, username: str) -> list[dict]:
    txn.execute(
        """SELECT n.account, p.displayname, p.avatar_url FROM company.usernames n
           JOIN users u ON u.name = n.account LEFT JOIN profiles p ON p.full_user_id = u.name
           WHERE n.username = ? AND u.admin = 0 AND u.is_guest = 0 AND u.deactivated = 0
           AND u.approved IS NOT FALSE AND u.locked IS NOT TRUE AND u.suspended IS NOT TRUE
           AND u.user_type IS NULL AND u.appservice_id IS NULL""",
        (username,),
    )
    row = txn.fetchone()
    if not row:
        return []
    return [{"user_id": row[0], "display_name": row[1] or username, "avatar_url": row[2]}]


async def lookup(api, limiter, requester, body: dict) -> dict:
    if set(body) == {"action", "username"}:
        number = body["username"]
        if not isinstance(number, str) or not NUMBER.fullmatch(number):
            raise SynapseError(400, "请输入完整的 10 位数字用户名")
        await limiter.ratelimit(requester)
        results = []
        if api._hs.config.userdirectory.user_directory_search_enabled:
            results = await api.run_db_interaction("company.find_user", find, number)
        return {"results": results, "limited": False}
    ids = body.get("user_ids")
    if set(body) != {"action", "user_ids"} or not isinstance(ids, list) or not 1 <= len(ids) <= 100 or any(
        not isinstance(i, str) or not i.startswith("@") or len(i) > 255 or i.partition(":")[2] != api.server_name
        for i in ids
    ):
        raise SynapseError(400, "每次最多查询 100 个本地账号")
    numbers = await api.run_db_interaction("company.usernames", known, requester.user.to_string(), ids)
    return {"usernames": numbers}
