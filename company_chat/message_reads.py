# SPDX-License-Identifier: AGPL-3.0-only
"""逐条已读回执。仅在原消息可见时允许会话成员查询，不能代其他人提交。"""

from collections.abc import Mapping

from synapse.api.errors import SynapseError
from synapse.visibility import filter_and_transform_events_for_client

from .archive import media_ids
from .history import membership

_TYPES = {
    "m.room.message", "m.sticker", "m.poll.start", "org.matrix.msc3381.poll.start",
    "m.poll.end", "org.matrix.msc3381.poll.end",
}


def cover_event(result: dict, user: str | None, event) -> dict:
    """普通同步、搜索、通知和历史接口只分发占位消息。绝不改写 Synapse 缓存中的事件。"""
    if event.type not in _TYPES or event.is_state():
        return result
    relations = result.get("unsigned", {}).get("m.relations", {})
    for nested in (relations.get("m.replace"), relations.get("m.thread", {}).get("latest_event")):
        if isinstance(nested, dict) and nested.get("sender") != user and nested.get("content"):
            nested["content"] = _placeholder(nested["content"])
    if event.sender != user and result.get("content"):
        result["content"] = _placeholder(event.content)
    return result


def _placeholder(content):
    masked = {"msgtype": "m.text", "body": "请使用最新版 WorkChat 点击查看", "com.company.covered": True}
    if content.get("msgtype") == "m.notice":
        masked["msgtype"] = "m.notice"
    mentions = content.get("m.mentions")
    if isinstance(mentions, Mapping):
        masked["m.mentions"] = {k: mentions[k] for k in ("user_ids", "room") if k in mentions}
    relation = content.get("m.relates_to")
    if isinstance(relation, Mapping):
        data = {key: relation[key] for key in ("event_id", "rel_type", "is_falling_back") if key in relation}
        reply = relation.get("m.in_reply_to")
        if isinstance(reply, Mapping) and isinstance(reply.get("event_id"), str):
            data["m.in_reply_to"] = {"event_id": reply["event_id"]}
        if data.get("rel_type") == "m.replace":
            masked["m.new_content"] = masked.copy()
        masked["m.relates_to"] = data
    return masked


def _ids(value) -> set[str]:
    if not isinstance(value, list) or len(value) > 100 or any(
        not isinstance(item, str) or not item.startswith("$") or len(item) > 512 for item in value
    ):
        raise SynapseError(400, "每次最多核对 100 条消息")
    return set(value)


def _apply(txn, room_id, user, visible):
    txn.execute(
        """SELECT m.event_id, r.reader, r.reader = ? AND
                  r.opened_at <= statement_timestamp() - interval '5 seconds'
           FROM company.history_view m
           LEFT JOIN company.message_reads r ON r.event_id = m.event_id AND (r.shared OR r.reader = ?)
           WHERE m.room_id = ? AND m.event_id = ANY(?) AND NOT m.cleared
           ORDER BY m.event_id, r.reader""",
        (user, user, room_id, list(visible)),
    )
    readers = {}
    expired = []
    for event_id, reader, destroyed in txn.fetchall():
        names = readers.setdefault(event_id, [])
        if reader:
            names.append(reader)
        if destroyed:
            expired.append(event_id)
    return {"readers": readers, "expired": expired}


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
        return {"readers": {}, "expired": []}
    # 老版本悬停仍会传 seen，兼容查询但不再据此写入已读。
    return await api.run_db_interaction("company.message_reads", _apply, room_id, user, visible)


def _open(txn, room_id, event_id, user, shared, start):
    # 用消息和账号的唯一键串行处理并发点击。旧回执仅补一次起始时间，保留原隐私设置。
    if start:
        txn.execute(
            """INSERT INTO company.message_reads (event_id, reader, shared, opened_at)
               SELECT event_id, ?, ?, clock_timestamp() FROM company.history_view
               WHERE room_id = ? AND event_id = ? AND NOT cleared AND sender <> ?
               ON CONFLICT (event_id, reader) DO UPDATE SET opened_at = excluded.opened_at
               WHERE company.message_reads.opened_at IS NULL""",
            (user, shared, room_id, event_id, user),
        )
    txn.execute(
        """SELECT floor(5000 - extract(epoch FROM clock_timestamp() - r.opened_at) * 1000)::bigint
           FROM company.history_view m LEFT JOIN company.message_reads r
           ON r.event_id = m.event_id AND r.reader = ?
           WHERE m.room_id = ? AND m.event_id = ? AND NOT m.cleared AND m.sender <> ?""",
        (user, room_id, event_id, user),
    )
    row = txn.fetchone()
    if not row or (start and row[0] is None):
        raise SynapseError(404, "消息不可用")
    return row[0]


async def open_message(api, user: str, body: dict) -> dict:
    """校验原消息及最新编辑。图片先按事件取回供解码，只有确认显示才启动计时。"""
    if set(body) - {"action", "room_id", "event_id", "shared", "image_revision"}:
        raise SynapseError(400, "查看请求字段无效")
    room_id = body.get("room_id")
    event_id = body.get("event_id")
    _ids([event_id])
    shared = body.get("shared", False)
    if type(shared) is not bool:
        raise SynapseError(400, "查看请求无效")
    await membership(api, user, room_id)
    original = await api._store.get_event(event_id, allow_none=True, check_room_id=room_id)
    if not original or original.is_state() or original.type not in _TYPES or original.sender == user:
        raise SynapseError(404, "消息不可用")
    relation = original.content.get("m.relates_to")
    if isinstance(relation, Mapping) and relation.get("rel_type") == "m.replace":
        raise SynapseError(404, "只能查看原消息")
    edits = await api._store.get_applicable_edits([event_id])
    edit = edits.get(event_id)
    events = [original, edit] if edit else [original]
    visible = await filter_and_transform_events_for_client(api._storage_controllers, user, events)
    if len(visible) != len(events) or not all(item.event.content for item in visible):
        raise SynapseError(404, "消息不可用")
    latest = visible[-1].event
    content = latest.content.get("m.new_content") if edit else latest.content
    if not isinstance(content, Mapping):
        raise SynapseError(404, "消息不可用")
    image = content.get("msgtype") == "m.image" or original.type == "m.sticker"
    prepare = body["action"] == "image"
    if prepare and not image:
        raise SynapseError(400, "仅支持图片")
    start = not prepare and (not image or body.get("image_revision") == latest.event_id)
    remaining = await api.run_db_interaction(
        "company.open", _open, room_id, event_id, user, shared, start,
    )
    if remaining is not None and remaining <= 0:
        if prepare:
            raise SynapseError(410, "消息已销毁")
        return {"remaining_ms": 0}
    if prepare:
        if body.get("image_revision") != latest.event_id:
            raise SynapseError(409, "图片已变更")
        media = media_ids(content, api.server_name)
        media_id = (content.get("url") or "").rsplit("/", 1)[-1]
        info = await api._store.get_local_media(media_id) if media_id in media else None
        if not info or info.quarantined_by or not info.media_type or not info.media_type.startswith("image/"):
            raise SynapseError(404, "图片不可用")
        return {"media_id": media_id}
    if not start:
        return {"image_revision": latest.event_id}
    result = dict(content)
    # Matrix 的兼容引用会把另一条消息直接嵌进正文，不能借回复重读它。
    if isinstance(relation, Mapping) and "m.in_reply_to" in relation:
        plain = result.get("body")
        if isinstance(plain, str) and plain.startswith("> ") and "\n\n" in plain:
            result["body"] = plain.split("\n\n", 1)[1]
        html = result.get("formatted_body")
        if isinstance(html, str) and html.startswith("<mx-reply>"):
            result["formatted_body"] = html.partition("</mx-reply>")[2]
    return {"remaining_ms": min(remaining, 5000), "content": result}
