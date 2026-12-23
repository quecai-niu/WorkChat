# SPDX-License-Identifier: AGPL-3.0-only
"""会话保留策略。窗口长度和永久清除边界都由服务器设置。"""

from __future__ import annotations

import secrets
from weakref import WeakValueDictionary

from synapse.api.errors import SynapseError
from twisted.internet.defer import DeferredLock

from .purge import HistoryPurge

RETENTION = "m.room.retention"
BEFORE = "com.company.before_ms"
ACTION = "com.company.action"
NONCE = "com.company.operation_id"


def next_policy(previous: dict, command: dict, now: int) -> dict:
    old = previous.get("max_lifetime")
    before = previous.get(BEFORE, 0)
    # 改长或关闭计时前，先固定已经过期的范围，迟到的同步不能让旧消息复活。
    if old is not None:
        before = max(before, now - old)
    action = command.get("action")
    if action == "clear":
        before = max(before, now + 1)
        duration = old
    elif action == "timer" and "lifetime_ms" in command:
        duration = command["lifetime_ms"]
        if duration is not None:
            if type(duration) is not int or not 1000 <= duration <= 10 * 366 * 86400000:
                raise SynapseError(400, "时间应在 1 秒至 10 年之间，或选择关闭")
            before = max(before, now - duration)
    else:
        raise SynapseError(400, "操作无效")
    result = {BEFORE: before, ACTION: action, "min_lifetime": 0, NONCE: secrets.token_hex(16)}
    if duration is not None:
        result["max_lifetime"] = duration
    return result


async def membership(api, user: str, room_id: str):
    if not isinstance(room_id, str) or not room_id.startswith("!") or len(room_id) > 255:
        raise SynapseError(400, "会话编号无效")
    member = ("m.room.member", user)
    state = await api.get_room_state(room_id, [member, (RETENTION, "")])
    if member not in state or state[member].membership != "join":
        raise SynapseError(403, "仅当前会话成员可操作")
    return state.get((RETENTION, ""))


class SharedHistory:
    """服务端串行发布受控状态事件，仅支持单写入节点。"""

    def __init__(self, api, files):
        self.api = api
        self.purge = HistoryPurge(api, files)
        self.locks: WeakValueDictionary[str, DeferredLock] = WeakValueDictionary()
        self.pending: dict[str, tuple] = {}

    async def update(self, user: str, body: dict) -> dict:
        room = body.get("room_id")
        if not isinstance(room, str):
            raise SynapseError(400, "缺少会话编号")
        lock = self.locks.setdefault(room, DeferredLock())
        await lock.acquire()
        try:
            current = await membership(self.api, user, room)
            content = next_policy(current.content if current else {}, body, self.api.get_current_time_msec())
            nonce = content[NONCE]
            self.pending[nonce] = (user, room, content)
            try:
                event = await self.api.create_and_send_event_into_room({
                    "room_id": room, "type": RETENTION, "state_key": "", "sender": user, "content": content,
                })
                await self.purge.run(room)
                return {"event_id": event.event_id, "content": dict(event.content)}
            finally:
                self.pending.pop(nonce, None)
        finally:
            lock.release()

    def permits(self, event, state) -> bool:
        if event.type == RETENTION:
            nonce = event.content.get(NONCE)
            if not isinstance(nonce, str) or not event.is_state() or event.state_key != "":
                return False
            return self.pending.get(nonce) == (event.sender, event.room_id, dict(event.content))
        if event.type == "org.matrix.msc1763.retention":
            return False
        if event.type == "m.room.power_levels":
            return event.content.get("events", {}).get(RETENTION) == 0
        if event.type == "m.room.redaction":
            active = state.get((RETENTION, ""))
            target = event.content.get("redacts") or event.get_dict().get("redacts")
            if active and active.event_id == target:
                return False
        return True
