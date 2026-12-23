# SPDX-License-Identifier: AGPL-3.0-only
"""群邀请只在本机站点生效。Matrix 房间仍须邀请，链接永远不充当用户凭据。"""

from __future__ import annotations

import base64
import io
import re
import secrets
from dataclasses import dataclass
from pathlib import Path
from weakref import WeakValueDictionary

from PIL import Image, ImageOps
from synapse.api.errors import SynapseError
from twisted.internet.defer import DeferredLock

from .archive import MEDIA_ID

TOKEN = re.compile(r"[A-Za-z0-9_-]{32}")
NUMBER = re.compile(r"[1-9][0-9]{8}")
NOT_FOUND = "没有找到可申请的群，请核对群号"
CREATE = ("m.room.create", "")
POWER = ("m.room.power_levels", "")
RULES = ("m.room.join_rules", "")
NAME = ("m.room.name", "")
AVATAR = ("m.room.avatar", "")
CLOSED = ("m.room.tombstone", "")
UNAVAILABLE = "邀请已失效或已用完，请向群主索取新链接"


def is_admin(state, account):
    create = state.get(CREATE)
    if not create:
        return False
    if account == create.sender:
        return True
    power = state.get(POWER)
    return bool(power and int(power.content.get("users", {}).get(account, 0)) >= 100)


def permits(event, state):
    """避免旧客户端直接开放入群或让普通群成员跳过审核。保留一对一私聊。"""
    create = state.get(CREATE)
    if not create or create.content.get("type"):
        return True
    if event.type == "m.room.join_rules":
        return event.content.get("join_rule") == "invite"
    if event.type == "m.room.member" and event.membership == "invite" and NAME in state:
        return is_admin(state, event.sender)
    return True


@dataclass
class Link:
    room_id: str
    revision: str = ""
    mode: str = "review"
    token: str | None = None
    expires_ms: int | None = None
    max_uses: int = 0
    uses: int = 0

    def active(self, now):
        return bool(self.token and (not self.expires_ms or now < self.expires_ms)
                    and (not self.max_uses or self.uses < self.max_uses))

    def number_mode(self, now):
        # 直接加入同样消耗名额。到期、作废或名额用尽后必须由管理员逐人审核。
        return "review" if self.mode == "direct" and not self.active(now) else self.mode


def group_number(txn, room):
    txn.execute("SELECT company.group_number(?)", (room,))
    return txn.fetchone()[0]


def find_number(txn, number):
    txn.execute("SELECT room_id FROM company.group_numbers WHERE number = ?", (number,))
    row = txn.fetchone()
    if not row:
        raise SynapseError(404, NOT_FOUND)
    return row[0]


def read_link(txn, room):
    txn.execute("""SELECT room_id, revision, mode, token, expires_ms, max_uses, uses
                   FROM company.group_links WHERE room_id = ?""", (room,))
    row = txn.fetchone()
    return Link(*row) if row else Link(room)


def resolve(txn, token):
    txn.execute("SELECT room_id FROM company.group_links WHERE token = ?", (token,))
    row = txn.fetchone()
    if not row:
        raise SynapseError(404, UNAVAILABLE)
    return row[0]


def rotate(txn, link, body, now):
    if body.get("revision") != link.revision:
        raise SynapseError(409, "群邀请已变化，请刷新后再操作")
    revoke = body["action"] == "revoke"
    mode = link.mode if revoke else body.get("mode")
    days, limit = (0, 0) if revoke else (body.get("days"), body.get("max_uses"))
    if (mode not in ("review", "direct", "invite") or type(days) is not int or not 0 <= days <= 365
            or type(limit) is not int or not 0 <= limit <= 10000):
        raise SynapseError(400, "请检查入群方式、有效期和人数限制")
    enabled = not revoke and mode != "invite"
    token = secrets.token_urlsafe(24) if enabled else None
    expiry = now + days * 86400000 if days and enabled else None
    close_requests = mode == "invite" or (enabled and mode == "direct")
    txn.execute("""DELETE FROM company.group_requests WHERE room_id = ?
                   AND (NOT via_number OR rejected OR ?)""", (link.room_id, close_requests))
    txn.execute("""INSERT INTO company.group_links (room_id, revision, mode, token, expires_ms, max_uses)
                   VALUES (?,?,?,?,?,?) ON CONFLICT (room_id) DO UPDATE SET
                   revision = excluded.revision, mode = excluded.mode, token = excluded.token,
                   expires_ms = excluded.expires_ms, max_uses = excluded.max_uses, uses = 0""",
                (link.room_id, secrets.token_hex(16), mode, token, expiry, limit if enabled else 0))
    return read_link(txn, link.room_id)


def applicant(txn, room, user, active):
    txn.execute("""SELECT rejected FROM company.group_requests WHERE room_id = ? AND account = ?
                   AND (via_number OR ?)""", (room, user, active))
    row = txn.fetchone()
    return ("rejected" if row[0] else "pending") if row else "ready"


def request_join(txn, room, user, now, via_number, active):
    if via_number:
        txn.execute("""INSERT INTO company.group_links (room_id, revision, mode, max_uses)
                       VALUES (?, ?, 'review', 0) ON CONFLICT DO NOTHING""", (room, secrets.token_hex(16)))
        if not active:
            txn.execute("DELETE FROM company.group_requests WHERE room_id = ? AND account = ? AND NOT via_number",
                        (room, user))
    txn.execute("""INSERT INTO company.group_requests (room_id, account, request_id, created_ms, via_number)
                   VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING""", (room, user, secrets.token_hex(16), now, via_number))


def forget(txn, room, user, cancel=False):
    txn.execute("""DELETE FROM company.group_requests WHERE room_id = ? AND account = ?
                   AND (NOT rejected OR NOT ?)""", (room, user, cancel))


def pending(txn, room, now):
    txn.execute("""SELECT r.request_id, p.displayname, n.username, r.created_ms
                   FROM company.group_requests r JOIN company.usernames n ON n.account = r.account
                   JOIN company.group_links l ON l.room_id = r.room_id
                   LEFT JOIN profiles p ON p.full_user_id = r.account
                   LEFT JOIN local_current_membership m ON m.room_id = r.room_id AND m.user_id = r.account
                   WHERE r.room_id = ? AND NOT r.rejected AND coalesce(m.membership, '') NOT IN ('join','ban')
                     AND (r.via_number OR (l.token IS NOT NULL AND (l.expires_ms IS NULL OR l.expires_ms > ?)
                          AND (l.max_uses = 0 OR l.uses < l.max_uses)))
                   ORDER BY r.created_ms LIMIT 100""", (room, now))
    return [{"id": key, "name": name or number, "username": number, "created_ms": created}
            for key, name, number, created in txn.fetchall()]


def inbox_rooms(txn, user, now):
    txn.execute("""SELECT DISTINCT r.room_id FROM company.group_requests r
                   JOIN company.group_links l ON l.room_id = r.room_id
                   JOIN local_current_membership m ON m.room_id = r.room_id
                   WHERE m.user_id = ? AND m.membership = 'join' AND NOT r.rejected
                     AND (r.via_number OR (l.token IS NOT NULL AND (l.expires_ms IS NULL OR l.expires_ms > ?)
                          AND (l.max_uses = 0 OR l.uses < l.max_uses)))""",
                (user, now))
    return [room for (room,) in txn.fetchall()]


def target(txn, room, request_id, reject, active):
    if not isinstance(request_id, str):
        raise SynapseError(400, "未指定申请")
    txn.execute("""SELECT account, via_number FROM company.group_requests
                   WHERE room_id = ? AND request_id = ? AND NOT rejected""", (room, request_id))
    row = txn.fetchone()
    if not row:
        raise SynapseError(409, "申请已处理或已撤回")
    if not row[1] and not active:
        raise SynapseError(409, UNAVAILABLE)
    if reject:
        txn.execute("UPDATE company.group_requests SET rejected = true WHERE request_id = ?", (request_id,))
    return row


def reserve(txn, link, now, account, use_link):
    txn.execute("""SELECT 1 FROM users WHERE name = ? AND deactivated = 0 AND is_guest = 0
                   AND locked IS NOT TRUE AND suspended IS NOT TRUE AND approved IS NOT FALSE""", (account,))
    if not txn.fetchone():
        raise SynapseError(403, "账号当前无法加入群聊")
    if not use_link:
        return
    txn.execute("""UPDATE company.group_links SET uses = uses + 1 WHERE room_id = ? AND token = ?
                   AND (expires_ms IS NULL OR expires_ms > ?) AND (max_uses = 0 OR uses < max_uses)""",
                (link.room_id, link.token, now))
    if txn.rowcount != 1:
        raise SynapseError(409, UNAVAILABLE)


def release(txn, link):
    txn.execute("""UPDATE company.group_links SET uses = uses - 1
                   WHERE room_id = ? AND token = ? AND uses > 0""", (link.room_id, link.token))


def can_preview(txn, media_id, sender):
    txn.execute("""SELECT 1 FROM local_media_repository WHERE media_id = ? AND user_id = ?
                   AND quarantined_by IS NULL AND media_length BETWEEN 1 AND 10485760
                   AND NOT company.hidden_media(?)""", (media_id, sender, media_id))
    return bool(txn.fetchone())


def thumbnail(path):
    try:
        with Image.open(path, formats=("PNG", "JPEG", "WEBP")) as image:
            if image.width * image.height > 16000000:
                return None
            image.thumbnail((128, 128))
            out = io.BytesIO()
            small = ImageOps.exif_transpose(image).convert("RGBA")
            small.info.clear()
            small.save(out, format="PNG")
            return base64.b64encode(out.getvalue()).decode("ascii")
    except (OSError, ValueError, Image.DecompressionBombError):
        return None


class GroupInvites:
    """单写入节点按群串行处理。审批时重新确认权限、链接和剩余名额。"""

    def __init__(self, api, files):
        self.api = api
        self.files = files
        self.locks: WeakValueDictionary[str, DeferredLock] = WeakValueDictionary()
        self.now = api.get_current_time_msec

    async def db(self, func, *args):
        return await self.api.run_db_interaction("company.groups." + func.__name__, func, *args)

    async def state(self, room, user=None):
        keys = [CREATE, POWER, RULES, NAME, AVATAR, CLOSED]
        if user:
            keys.append(("m.room.member", user))
        state = await self.api.get_room_state(room, keys)
        if (CREATE not in state or state[CREATE].content.get("type") or CLOSED in state or NAME not in state
                or not state[NAME].content.get("name") or RULES not in state
                or state[RULES].content.get("join_rule") != "invite"):
            raise SynapseError(403, "仅支持有群名的私有群聊")
        return state

    async def preview(self, link, state):
        result = {"name": state[NAME].content["name"], "mode": link.mode, "expires_ms": link.expires_ms,
                  "number": await self.db(group_number, link.room_id),
                  "count": len(await self.api._store.get_users_in_room(link.room_id))}
        event = state.get(AVATAR)
        uri = event.content.get("url") if event else None
        prefix = f"mxc://{self.api.server_name}/"
        if isinstance(uri, str) and uri.startswith(prefix):
            media = uri[len(prefix):]
            if MEDIA_ID.fullmatch(media) and await self.db(can_preview, media, event.sender):
                path = Path(self.files.media.local_media_filepath(media))
                result["avatar"] = await self.api.defer_to_thread(thumbnail, path)
        return result

    async def admit(self, link, inviter, user, use_link=True):
        # 仅处理本人明确发起的申请或加入操作。成员事件始终经过 Synapse 的封禁和权限校验。
        room = link.room_id
        state = await self.api.get_room_state(room, [("m.room.member", user), ("m.room.member", inviter)])
        member = state.get(("m.room.member", user))
        inviter_event = state.get(("m.room.member", inviter))
        if not inviter_event or inviter_event.membership != "join":
            raise SynapseError(403, "群主已离开，请联系群管理员")
        if member and member.membership == "ban":
            raise SynapseError(403, "当前无法加入此群")
        if not member or member.membership not in ("join", "invite"):
            await self.db(reserve, link, self.now(), user, use_link)
            try:
                await self.api.update_room_membership(inviter, user, room, "invite")
            except Exception:
                if use_link:
                    await self.db(release, link)
                raise
        await self.db(forget, room, user)
        if not member or member.membership != "join":
            try:
                await self.api.update_room_membership(user, user, room, "join")
            except SynapseError:
                # 邀请已送达，不能再释放同一个名额。对方仍可从会话列表接受邀请。
                return {"status": "invited", "room_id": room}
        return {"status": "joined", "room_id": room}

    async def redeem(self, body, user=None):
        token = body.get("token")
        number = body.get("number")
        by_number = user is not None and "number" in body
        if by_number:
            if "token" in body or not isinstance(number, str) or not NUMBER.fullmatch(number):
                raise SynapseError(400, "请输入完整的 9 位群号")
            room = await self.db(find_number, number)
        else:
            if not isinstance(token, str) or not TOKEN.fullmatch(token):
                raise SynapseError(404, UNAVAILABLE)
            room = await self.db(resolve, token)
        async with self.locks.setdefault(room, DeferredLock()):
            link = await self.db(read_link, room)
            active = link.active(self.now())
            # 最后一名获批时名额刚好耗尽，仍允许本人从原申请窗口查看入群结果。
            if not by_number and (link.token != token or (not active and (not user or body.get("action") != "inspect"))):
                raise SynapseError(404, UNAVAILABLE)
            try:
                state = await self.state(room, user)
            except SynapseError:
                if by_number:
                    raise SynapseError(404, NOT_FOUND)
                raise
            if not user:
                return await self.preview(link, state)
            member = state.get(("m.room.member", user))
            membership = member.membership if member else None
            if by_number:
                if membership == "ban" or (link.mode == "invite" and membership not in ("join", "invite")):
                    raise SynapseError(404, NOT_FOUND)
            elif not active and membership not in ("join", "invite"):
                raise SynapseError(404, UNAVAILABLE)
            if membership == "ban":
                raise SynapseError(403, "当前无法加入此群")
            if membership in ("join", "invite"):
                return {"status": "joined" if membership == "join" else "invited", "room_id": room,
                        "name": state[NAME].content["name"], "number": await self.db(group_number, room)}
            mode = link.number_mode(self.now()) if by_number else link.mode
            action = body["action"]
            if by_number and not await self.api._store.get_users_in_room(room):
                raise SynapseError(404, NOT_FOUND)
            if action == "cancel":
                await self.db(forget, room, user, True)
            if action == "apply":
                if by_number and body.get("mode") != mode:
                    raise SynapseError(409, "入群方式已变化，请刷新并重新确认")
                if mode == "direct":
                    return await self.admit(link, state[CREATE].sender, user)
                await self.db(request_join, room, user, self.now(), by_number, active)
            result = await self.preview(link, state)
            if by_number:
                result["mode"] = mode
                result.pop("expires_ms")
            result["status"] = await self.db(applicant, room, user, active)
            return result

    async def inbox(self, user):
        rooms = []
        for room in await self.db(inbox_rooms, user, self.now()):
            try:
                state = await self.state(room, user)
            except SynapseError:
                continue
            if is_admin(state, user):
                items = await self.db(pending, room, self.now())
                if items:
                    rooms.append({"room_id": room, "name": state[NAME].content["name"],
                                  "count": len(items), "latest": items[-1]["id"]})
        return {"rooms": rooms}

    async def handle(self, body, user):
        action = body.get("action")
        if action in ("inspect", "apply", "cancel"):
            return await self.redeem(body, user)
        if action == "inbox":
            return await self.inbox(user)
        room = body.get("room_id")
        if not isinstance(room, str) or not room.startswith("!") or len(room) > 255:
            raise SynapseError(400, "群编号无效")
        async with self.locks.setdefault(room, DeferredLock()):
            state = await self.state(room, user)
            member = state.get(("m.room.member", user))
            if not member or member.membership != "join":
                raise SynapseError(403, "只有当前群成员可以查看群邀请")
            number = await self.db(group_number, room)
            if action == "number":
                return {"number": number}
            owner = state[CREATE].sender == user
            reviewer = is_admin(state, user)
            link = await self.db(read_link, room)
            outcome = None
            if action in ("configure", "revoke"):
                if not owner:
                    raise SynapseError(403, "只有群主可以更改群邀请")
                link = await self.db(rotate, link, body, self.now())
            elif action in ("approve", "reject"):
                if not reviewer or link.number_mode(self.now()) != "review":
                    raise SynapseError(403, "仅限群主或管理员审核")
                account, via_number = await self.db(target, room, body.get("id"), action == "reject",
                                                    link.active(self.now()))
                if action == "approve":
                    outcome = (await self.admit(link, user, account, use_link=not via_number))["status"]
                    link = await self.db(read_link, room)
            elif action != "info":
                raise SynapseError(400, "群邀请操作无效")
            active = link.active(self.now())
            return {"name": state[NAME].content["name"], "owner": owner, "reviewer": reviewer,
                    "number": number, "number_mode": link.number_mode(self.now()),
                    "mode": link.mode, "revision": link.revision, "token": link.token if active else None,
                    "expired": bool(link.token and not active), "expires_ms": link.expires_ms,
                    "max_uses": link.max_uses, "uses": link.uses, "outcome": outcome,
                    "requests": await self.db(pending, room, self.now()) if reviewer else []}
