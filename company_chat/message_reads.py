# SPDX-License-Identifier: AGPL-3.0-only
"""逐条已读回执。仅在原消息可见时允许会话成员查询，不能代其他人提交。"""

from synapse.api.errors import SynapseError
from synapse.visibility import filter_and_transform_events_for_client

from .history import membership

_TYPES = {
    "m.room.message", "m.sticker", "m.poll.start", "org.matrix.msc3381.poll.start",
    "m.poll.end", "org.matrix.msc3381.poll.end",
}


def _ids(value) -> set[str]:
    if not isinstance(value, list) or len(value) > 100 or any(
        not isinstance(item, str) or not item.startswith("$") or len(item) > 512 for item in value
    ):
        raise SynapseError(400, "每次最多核对 100 条消息")
    return set(value)


def _apply(txn, room_id, user, visible, seen, shared):
    if seen:
        # 使用与聊天记录相同的清除边界。重复请求和多设备并发仅生成一条回执。
        txn.execute(
            """INSERT INTO company.message_reads (event_id, reader, shared)
               SELECT event_id, ?, ? FROM company.history_view
               WHERE room_id = ? AND event_id = ANY(?) AND NOT cleared AND sender <> ?
               ON CONFLICT (event_id, reader) DO NOTHING""",
            (user, shared, room_id, list(seen), user),
        )
    txn.execute(
        """SELECT m.event_id, r.reader FROM company.history_view m
           LEFT JOIN company.message_reads r ON r.event_id = m.event_id AND (r.shared OR r.reader = ?)
           WHERE m.room_id = ? AND m.event_id = ANY(?) AND NOT m.cleared
           ORDER BY m.event_id, r.reader""",
        (user, room_id, list(visible)),
    )
    readers = {}
    for event_id, reader in txn.fetchall():
        names = readers.setdefault(event_id, [])
        if reader:
            names.append(reader)
    return readers


async def receipts(api, user: str, body: dict) -> dict:
    if set(body) - {"action", "room_id", "event_ids", "seen", "shared"}:
        raise SynapseError(400, "已读请求字段无效")
    room_id = body.get("room_id")
    ids = _ids(body.get("event_ids"))
    seen = _ids(body.get("seen", []))
    shared = body.get("shared", False)
    if not ids or not seen.issubset(ids) or type(shared) is not bool:
        raise SynapseError(400, "已读请求无效")
    await membership(api, user, room_id)
    # 复用当前 Synapse 版本的批量可见性过滤，包括入群边界、撤回、忽略和过期。
    events = await api._store.get_events(ids, check_room_id=room_id)
    allowed = await filter_and_transform_events_for_client(api._storage_controllers, user, list(events.values()))
    visible = {
        item.event.event_id for item in allowed
        if item.event.type in _TYPES and item.event.content and not item.event.is_state()
    }
    if not visible:
        return {"readers": {}}
    readers = await api.run_db_interaction(
        "company.message_reads", _apply, room_id, user, visible, seen & visible, shared
    )
    return {"readers": readers}
