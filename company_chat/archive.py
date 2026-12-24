# SPDX-License-Identifier: AGPL-3.0-only
"""归档文件与受限检索。数据库正文由 PostgreSQL 在写入事件的同一事务保存。"""

from __future__ import annotations

import json
import re
import shutil
from collections.abc import Mapping
from pathlib import Path

from synapse.api.errors import SynapseError
from synapse.media.filepath import MediaFilePaths

from .usernames import NUMBER

MEDIA_ID = re.compile(r"[a-zA-Z0-9_-]{5,128}")
PAGE_SIZE = 50


def media_ids(content: Mapping, host: str) -> set[str]:
    result = set()
    for body in (content, content.get("m.new_content")):
        if not isinstance(body, Mapping):
            continue
        info = body.get("info")
        for uri in (body.get("url"), info.get("thumbnail_url") if isinstance(info, Mapping) else None):
            if uri is None:
                continue
            if not isinstance(uri, str) or not uri.startswith(f"mxc://{host}/"):
                raise SynapseError(400, "只允许本服务器上的附件")
            media_id = uri.rsplit("/", 1)[-1]
            if not MEDIA_ID.fullmatch(media_id) or uri != f"mxc://{host}/{media_id}":
                raise SynapseError(400, "附件地址无效")
            result.add(media_id)
    return result


class FileArchive:
    def __init__(self, media_root: str, archive_root: str):
        self.media = MediaFilePaths(media_root)
        self.root = Path(archive_root)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)

    def path(self, media_id: str) -> Path:
        if not MEDIA_ID.fullmatch(media_id):
            raise SynapseError(400, "无效的附件编号")
        return self.root / media_id[:2] / media_id

    def download(self, media_id: str) -> Path:
        # 只读原件，兼容升级前已有的独立副本。
        old = self.path(media_id)
        return old if old.is_file() else Path(self.media.local_media_filepath(media_id))

    def remove(self, media_id: str, remove_original: bool) -> None:
        self.path(media_id).unlink(missing_ok=True)
        if remove_original:
            Path(self.media.local_media_filepath(media_id)).unlink(missing_ok=True)
            try:
                shutil.rmtree(self.media.local_media_thumbnail_dir(media_id))
            except FileNotFoundError:
                pass


def check_media(txn, media_id: str, sender: str) -> None:
    txn.execute(
        """SELECT media_length FROM local_media_repository WHERE media_id = ?
           AND quarantined_by IS NULL AND media_length IS NOT NULL AND NOT company.hidden_media(?, ?)""",
        (media_id, media_id, sender),
    )
    if not txn.fetchone():
        raise SynapseError(403, "附件不可用")


def write_action(txn, user: str, device: str, kind: str, now: int, details: dict, room_id=None,
                 occurred=None, reference=None) -> None:
    txn.execute(
        """INSERT INTO company.actions
           (account, device, kind, occurred_ms, received_ms, details, room_id, reference)
           VALUES (?,?,?,?,?,?::jsonb,?,?) ON CONFLICT (account,device,reference) DO NOTHING""",
        (user, device, kind, occurred or now, now, json.dumps(details), room_id, reference),
    )


def filters(body: dict) -> dict:
    result = {}
    for field, prefix in (("account", "@"), ("room_id", "!")):
        value = body.get(field)
        if value is not None:
            if not isinstance(value, str) or len(value) > 255 or not (
                value.startswith(prefix) or field == "account" and NUMBER.fullmatch(value)
            ):
                raise SynapseError(400, "请使用 10 位数字用户名、完整账号或会话 ID")
            result[field] = value
    for field in ("from_ms", "until_ms", "before_seq"):
        value = body.get(field)
        if value is not None:
            if type(value) is not int or not 0 <= value <= 2**53 - 1:
                raise SynapseError(400, "时间或分页参数无效")
            result[field] = value
    if result.get("from_ms", 0) >= result.get("until_ms", 2**53):
        raise SynapseError(400, "起始时间必须早于结束时间")
    if body.get("cleared_only") is True:
        result["cleared_only"] = True
    return result


def search(txn, user: str, device: str, kind: str, now: int, params: dict) -> dict:
    if NUMBER.fullmatch(params.get("account", "")):
        txn.execute("SELECT account FROM company.usernames WHERE username = ?", (params["account"],))
        row = txn.fetchone()
        if not row:
            raise SynapseError(404, "未找到这个数字用户名")
        params = {**params, "account": row[0]}
    if kind == "messages":
        select = """SELECT seq, sender, room_id, sent_ms, event_type, event_id, content, redacts, cleared,
                    ARRAY(SELECT media_id FROM company.files f WHERE f.event_id = m.event_id) AS files
                    FROM company.history_view m"""
        columns = ("seq", "account", "room_id", "time", "kind", "event_id", "content", "redacts", "cleared", "files")
        account, stamp = "sender", "sent_ms"
    else:
        select = """SELECT seq, account, room_id, occurred_ms, kind, device, received_ms, details
                    FROM company.actions"""
        columns = ("seq", "account", "room_id", "time", "kind", "device", "received_ms", "details")
        account, stamp = "account", "occurred_ms"
    where, args = [], []
    for key, op in (("account", account + " ="), ("room_id", "room_id ="), ("from_ms", stamp + " >="),
                    ("until_ms", stamp + " <"), ("before_seq", "seq <")):
        if key in params:
            where.append(op + " ?")
            args.append(params[key])
    if kind == "messages":
        # 已打开的旧版管理台仍可能带此筛选，不能意外返回未清空的聊天。
        where.append("FALSE" if params.get("cleared_only") else "NOT cleared")
    if where:
        select += " WHERE " + " AND ".join(where)
    txn.execute(select + " ORDER BY seq DESC LIMIT ?", (*args, PAGE_SIZE + 1))
    rows = [dict(zip(columns, row, strict=True)) for row in txn.fetchall()]
    write_action(txn, user, device, "query_" + kind, now, params, params.get("room_id"))
    return {"items": rows[:PAGE_SIZE], "next": rows[PAGE_SIZE - 1]["seq"] if len(rows) > PAGE_SIZE else None}


def allow_download(txn, user: str, device: str, now: int, media_id: str) -> None:
    txn.execute(
        """SELECT m.room_id FROM company.history_view m JOIN company.files f USING (event_id)
           LEFT JOIN local_media_repository l USING (media_id)
           WHERE f.media_id = ? AND NOT m.cleared AND l.quarantined_by IS NULL LIMIT 1""",
        (media_id,),
    )
    row = txn.fetchone()
    if not row:
        raise SynapseError(404, "未找到归档文件")
    write_action(txn, user, device, "download", now, {"media_id": media_id}, row[0])


def accounts(txn) -> list[str]:
    txn.execute("SELECT name FROM users WHERE is_guest = 0 ORDER BY name")
    return [row[0] for row in txn.fetchall()]


def directory(txn, user: str, device: str, now: int) -> dict:
    txn.execute(
        """SELECT n.account, n.username, p.displayname FROM company.usernames n
           JOIN users u ON u.name = n.account LEFT JOIN profiles p ON p.full_user_id = n.account
           WHERE u.is_guest = 0 ORDER BY n.username"""
    )
    people = {account: {"username": number, "nickname": name} for account, number, name in txn.fetchall()}
    txn.execute(
        """SELECT r.room_id, coalesce(nullif(s.name, ''), (
               SELECT string_agg(coalesce(nullif(p.displayname, ''), n.username), '、' ORDER BY n.username)
               FROM current_state_events c
               LEFT JOIN company.usernames n ON n.account = c.state_key
               LEFT JOIN profiles p ON p.full_user_id = c.state_key
               WHERE c.room_id = r.room_id AND c.type = 'm.room.member' AND c.membership = 'join'
           ), '未命名会话')
           FROM (SELECT room_id, max(seq) AS latest FROM company.history_view WHERE NOT cleared GROUP BY room_id) r
           LEFT JOIN room_stats_state s USING (room_id)
           ORDER BY r.latest DESC LIMIT 2000"""
    )
    rooms = [{"id": row[0], "name": row[1]} for row in txn.fetchall()]
    write_action(txn, user, device, "directory", now, {})
    return {"accounts": list(people), "people": people, "rooms": rooms}
