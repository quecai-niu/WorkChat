# SPDX-License-Identifier: AGPL-3.0-only
"""正式站归档接口验证培训站管理员票据，普通聊天和本机测试接口验证 Matrix 会话。"""

from __future__ import annotations

import base64
import binascii
from dataclasses import asdict
from pathlib import Path
from uuid import UUID

from PIL import Image

from synapse.api.errors import SynapseError
from synapse.api.ratelimiting import Ratelimiter
from synapse.http.server import DirectServeJsonResource, finish_request, set_cors_headers
from synapse.http.servlet import parse_json_object_from_request
from synapse.http.site import SynapseRequest
from synapse.media._base import ThreadedFileSender
from synapse.module_api import ModuleApi

from . import archive, invites, usernames
from .history import SharedHistory, membership
from .message_reads import open_message, receipts
from .screenmark import MAX_BYTES, identify, overlay_png
from .screenmark_tiles import PERIOD
from .textmark import fragments, identify_text
from .training import TrainingAccess, verify_archive_access
from .updates import WindowsUpdates

PREFIX = "/_synapse/client/company"


class AuthenticatedResource(DirectServeJsonResource):
    def __init__(self, service: CompanyChat):
        super().__init__()
        self.service = service

    def _async_render_OPTIONS(self, request: SynapseRequest) -> tuple[int, dict]:
        return 200, {}

    async def admin(self, request: SynapseRequest) -> tuple[str, str]:
        authorization = request.getHeader("Authorization") or ""
        if self.service.archive_sso:
            await verify_archive_access(self.service.api, authorization)
            # 仅在归档接口内使用现有审计身份，不创建 Matrix 管理员会话。
            if len(self.service.admins) != 1:
                raise SynapseError(403, "未配置唯一归档管理员")
            user = next(iter(self.service.admins))
            if not await self.service.api.is_user_admin(user):
                raise SynapseError(403, "归档管理员权限已撤销")
            return user, "admin-sso"
        requester = await self.service.api.get_user_by_req(request)
        user = requester.user.to_string()
        if user not in self.service.admins or not await self.service.api.is_user_admin(user):
            raise SynapseError(403, "仅限指定的归档管理员")
        return user, requester.device_id or ""


class MarkResource(AuthenticatedResource):
    async def _async_render_GET(self, request: SynapseRequest) -> tuple[int, dict]:
        requester = await self.service.api.get_user_by_req(request)
        account = requester.user.to_string()
        tiled = request.args.get(b"v") == [b"2"]
        image = await self.service.api.defer_to_thread(overlay_png, self.service.key, account, tiled)
        request.setHeader(b"Cache-Control", b"private, no-store")
        mark: dict = {"user_id": account, "png": base64.b64encode(image).decode("ascii")}
        if tiled:
            mark["tile_size"] = PERIOD
            if request.args.get(b"bubble") == [b"1"]:
                detail = await self.service.api.defer_to_thread(overlay_png, self.service.key, account, bubble=True)
                mark["bubble_png"] = base64.b64encode(detail).decode("ascii")
            mark["text_mark"] = fragments(self.service.key, account)
            mark["usernames"] = await self.service.api.run_db_interaction("company.contacts", usernames.known, account)
        return 200, mark


class ArchiveResource(AuthenticatedResource):
    async def _async_render_POST(self, request: SynapseRequest) -> tuple[int, dict] | None:
        user, device = await self.admin(request)
        request.setHeader(b"Cache-Control", b"private, no-store")
        body = parse_json_object_from_request(request)
        api = self.service.api
        now = api.get_current_time_msec()
        operation = body.get("operation")
        if operation == "windows_update":
            return 200, await self.service.updates.configure(user, device, body)
        if operation == "directory":
            return 200, await api.run_db_interaction("company.directory", archive.directory, user, device, now)
        if operation in ("messages", "actions"):
            params = archive.filters(body)
            result = await api.run_db_interaction(
                "company.search", archive.search, user, device, operation, now, params
            )
            return 200, result
        if operation == "download":
            media = body.get("media_id")
            if not isinstance(media, str):
                raise SynapseError(400, "缺少附件编号")
            path = self.service.files.download(media)
            await api.run_db_interaction("company.download", archive.allow_download, user, device, now, media)
            if not path.is_file():
                raise SynapseError(404, "归档文件暂不可用")
            request.setHeader(b"Content-Type", b"application/octet-stream")
            request.setHeader(b"X-Content-Type-Options", b"nosniff")
            request.setHeader(b"Content-Disposition", b"attachment")
            request.setHeader(b"Content-Length", str(path.stat().st_size).encode())
            with path.open("rb") as source:
                await ThreadedFileSender(api._hs).beginFileTransfer(source, request)
            finish_request(request)
            return None
        if operation == "identify_text":
            if set(body) != {"operation", "parts"}:
                raise SynapseError(400, "请仅提交文字标记")
            accounts = await api.run_db_interaction("company.accounts", archive.accounts)
            try:
                account = await api.defer_to_thread(identify_text, body["parts"], self.service.key, accounts)
            except ValueError as exc:
                raise SynapseError(400, str(exc))
            result = {"user_id": account}
            await api.run_db_interaction(
                "company.identify_text", archive.write_action, user, device, "identify_text", now, result
            )
            return 200, result
        if operation == "identify":
            data = body.get("photo")
            if not isinstance(data, str) or len(data) > (MAX_BYTES + 2) // 3 * 4:
                raise SynapseError(400, "请选择不超过 16 MB 的照片")
            if self.service.identifying:
                raise SynapseError(429, "已有照片正在识别，请稍后再试")
            self.service.identifying = True
            try:
                accounts = await api.run_db_interaction("company.accounts", archive.accounts)
                photo = base64.b64decode(data, validate=True)
                match = await api.defer_to_thread(identify, photo, self.service.key, accounts, body.get("corners"))
            except (ValueError, TypeError, OSError, Image.DecompressionBombError, binascii.Error) as exc:
                raise SynapseError(400, "照片格式或选取的窗口四角无效") from exc
            finally:
                self.service.identifying = False
            await api.run_db_interaction(
                "company.identify", archive.write_action, user, device, "identify", now, asdict(match)
            )
            return 200, asdict(match)
        raise SynapseError(400, "不支持的归档操作")


class UpdateResource(AuthenticatedResource):
    async def _async_render_GET(self, request: SynapseRequest) -> tuple[int, dict]:
        request.setHeader(b"Cache-Control", b"no-store")
        return 200, await self.service.updates.status()


class VersionCheckResource(AuthenticatedResource):
    async def _async_render_GET(self, request: SynapseRequest) -> tuple[int, dict]:
        if not await self.service.updates.permits(request.getHeader("User-Agent") or ""):
            raise SynapseError(403, "请先更新 Windows 客户端", errcode="M_WORKCHAT_UPDATE_REQUIRED")
        return 200, {}


class HistoryResource(AuthenticatedResource):
    async def _async_render_POST(self, request: SynapseRequest) -> tuple[int, dict] | None:
        requester = await self.service.api.get_user_by_req(request)
        user = requester.user.to_string()
        body = parse_json_object_from_request(request)
        request.setHeader(b"Cache-Control", b"private, no-store")
        if body.get("action") in ("open", "image"):
            result = await open_message(self.service.api, user, body)
            if "media_id" not in result:
                return 200, result
            path = self.service.files.download(result["media_id"])
            if not path.is_file():
                raise SynapseError(404, "图片暂不可用")
            set_cors_headers(request)
            request.setHeader(b"Content-Type", b"application/octet-stream")
            request.setHeader(b"X-Content-Type-Options", b"nosniff")
            request.setHeader(b"Content-Length", str(path.stat().st_size).encode())
            with path.open("rb") as source:
                await ThreadedFileSender(self.service.api._hs).beginFileTransfer(source, request)
            finish_request(request)
            return None
        if body.get("action") == "readers":
            return 200, await receipts(self.service.api, user, body)
        if body.get("action") == "usernames":
            return 200, await usernames.lookup(self.service.api, self.service.directory_limit, requester, body)
        return 200, await self.service.history.update(user, body)


class InvitePreviewResource(AuthenticatedResource):
    async def _async_render_POST(self, request: SynapseRequest) -> tuple[int, dict]:
        request.setHeader(b"Cache-Control", b"private, no-store")
        await self.service.invite_limit.ratelimit(
            None, key=("preview", request.getClientAddress().host), rate_hz=2, burst_count=25,
        )
        return 200, await self.service.groups.redeem(parse_json_object_from_request(request))


class GroupInviteResource(AuthenticatedResource):
    async def _async_render_POST(self, request: SynapseRequest) -> tuple[int, dict]:
        request.setHeader(b"Cache-Control", b"private, no-store")
        requester = await self.service.api.get_user_by_req(request)
        await self.service.invite_limit.ratelimit(requester, rate_hz=3, burst_count=30)
        body = parse_json_object_from_request(request)
        if "number" in body and body.get("action") == "inspect":
            await self.service.directory_limit.ratelimit(requester)
        return 200, await self.service.groups.handle(body, requester.user.to_string())


class CaptureResource(AuthenticatedResource):
    async def _async_render_POST(self, request: SynapseRequest) -> tuple[int, dict]:
        api = self.service.api
        requester = await api.get_user_by_req(request)
        user = requester.user.to_string()
        body = parse_json_object_from_request(request)
        if set(body) != {"id", "room_id", "source", "occurred_ms"}:
            raise SynapseError(400, "截图事件仅接收编号、会话、来源和时间")
        source, stamp = body["source"], body["occurred_ms"]
        if source not in ("app_save", "print_screen", "windows_snip"):
            raise SynapseError(400, "截图事件来源无效")
        try:
            reference = str(UUID(str(body["id"])))
        except ValueError as exc:
            raise SynapseError(400, "截图事件编号无效") from exc
        now = api.get_current_time_msec()
        if type(stamp) is not int or not 0 < stamp <= now + 300000:
            raise SynapseError(400, "事件时间无效")
        await membership(api, user, body["room_id"])
        kind = "capture_saved" if source == "app_save" else "capture_suspected"
        await api.run_db_interaction(
            "company.capture", archive.write_action, user, requester.device_id or "", kind, now,
            {"source": source}, body["room_id"], stamp, reference,
        )
        return 200, {"id": reference, "kind": kind}


class CompanyChat:
    def __init__(self, config: dict, api: ModuleApi):
        self.api = api
        self.key = Path(config["screen_key_file"]).read_bytes()
        if len(self.key) != 32:
            raise ValueError("请在服务器上生成并妥善保管 32 字节随机水印密钥")
        self.admins = frozenset(config["archive_admins"])
        self.archive_sso = api.server_name == "sso-chat.example.org"
        if config.get("training_key_file"):
            TrainingAccess(api, config["training_key_file"])
        self.files = archive.FileArchive(config["media_store_path"], config["archive_path"])
        self.identifying = False
        self.history = SharedHistory(api, self.files)
        self.updates = WindowsUpdates(api)
        self.directory_limit = Ratelimiter(
            store=api._store, clock=api._clock, cfg=api._hs.config.ratelimiting.rc_user_directory,
        )
        self.groups = invites.GroupInvites(api, self.files)
        self.invite_limit = Ratelimiter(
            store=api._store, clock=api._clock, cfg=api._hs.config.ratelimiting.rc_user_directory,
        )
        api.register_web_resource(PREFIX + "/invite-preview", InvitePreviewResource(self))
        api.register_web_resource(PREFIX + "/groups", GroupInviteResource(self))
        api.register_web_resource(PREFIX + "/windows", UpdateResource(self))
        api.register_web_resource(PREFIX + "/version-check", VersionCheckResource(self))
        api.register_third_party_rules_callbacks(check_event_allowed=self.check_event)
        api.register_web_resource(PREFIX + "/mark", MarkResource(self))
        api.register_web_resource(PREFIX + "/archive", ArchiveResource(self))
        api.register_web_resource(PREFIX + "/history", HistoryResource(self))
        api.register_web_resource(PREFIX + "/capture", CaptureResource(self))

    async def check_event(self, event, state):
        if event.type in ("m.room.encryption", "m.room.encrypted") or not self.history.permits(event, state):
            return False, None
        if not invites.permits(event, state):
            return False, None
        if event.type in ("m.room.message", "m.sticker"):
            for media_id in archive.media_ids(event.content, self.api.server_name):
                await self.api.run_db_interaction("company.media", archive.check_media, media_id, event.sender)
        return True, None
