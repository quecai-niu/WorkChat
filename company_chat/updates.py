# SPDX-License-Identifier: AGPL-3.0-only
"""发布包由发布机签名。管理台只能选择最低版本，不能指定程序或下载地址。"""

import base64
import hashlib
import json
import re
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.serialization import load_der_public_key
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from twisted.internet.defer import DeferredLock

from synapse.api.errors import SynapseError

from .archive import write_action

VERSION = r"(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}"
DESKTOP = re.compile(r"(?:^| )WorkChatDesktop/(" + VERSION + r")(?: |$)")


def parts(version: str) -> tuple[int, ...]:
    return tuple(map(int, version.split(".")))


def read_minimum(txn) -> str | None:
    # 操作记录与当前生效策略使用同一笔提交。只在进程首次处理请求时读取。
    txn.execute("""SELECT details->>'version', details->>'mandatory' FROM company.actions
                   WHERE kind = 'windows_update' ORDER BY seq DESC LIMIT 1""")
    row = txn.fetchone()
    return row[0] if row and row[1] == "true" else None


class WindowsUpdates:
    def __init__(self, api):
        self.api = api
        lab = api.server_name == "lab.test"
        self.root = Path("/var/www/workchat-updates" if lab else "/opt/workchat/updates")
        self.app = "org.company.workchatlab" if lab else "org.company.workchat"
        self.origin = "https://127.0.0.1:18443" if lab else "https://" + api.server_name
        self.minimum = None
        self.loaded = False
        self.lock = DeferredLock()
        self.verified = None

    async def load(self):
        if not self.loaded:
            async with self.lock:
                if not self.loaded:
                    self.minimum = await self.api.run_db_interaction("company.minimum_version", read_minimum)
                    self.loaded = True

    async def permits(self, agent: str) -> bool:
        await self.load()
        if not self.minimum:
            return True
        match = DESKTOP.search(agent)
        return bool(match and parts(match[1]) >= parts(self.minimum))

    def release(self) -> dict | None:
        manifest = self.root / "release.json"
        if not manifest.exists():
            return None
        try:
            data = json.loads(manifest.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or set(data) != {"version", "size", "sha256", "signature"}:
                raise ValueError()
            version, size, digest = data["version"], data["size"], data["sha256"]
            if not re.fullmatch(VERSION, version) or not re.fullmatch("[0-9a-f]{64}", digest):
                raise ValueError()
            if type(size) is not int or not 0 < size <= 512 * 1024 * 1024:
                raise ValueError()
            key = load_der_public_key((self.root / "public.der").read_bytes())
            if not isinstance(key, Ed25519PublicKey):
                raise ValueError()
            payload = "\n".join((self.app, self.origin, version, str(size), digest))
            key.verify(base64.b64decode(data["signature"], validate=True), payload.encode())
            installer = self.root / f"WorkChat-{version}-x64.exe"
            stat = installer.stat()
            identity = (digest, stat.st_ino, stat.st_mtime_ns, stat.st_size)
            if self.verified != identity:
                with installer.open("rb") as stream:
                    if stat.st_size != size or hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                        raise ValueError()
                self.verified = identity
            return data
        except (ValueError, TypeError, OSError, InvalidSignature) as exc:
            raise SynapseError(503, "客户端安装包校验失败，请检查发布文件") from exc

    async def status(self) -> dict:
        await self.load()
        release = await self.api.defer_to_thread(self.release)
        if self.minimum and (not release or parts(release["version"]) < parts(self.minimum)):
            raise SynapseError(503, "缺少所需版本的客户端安装包")
        return {"release": release, "minimum": self.minimum}

    async def configure(self, user, device, body) -> dict:
        if set(body) == {"operation"}:
            return await self.status()
        if set(body) != {"operation", "version", "mandatory", "previous"} or type(body["mandatory"]) is not bool:
            raise SynapseError(400, "更新方式无效")
        await self.load()
        async with self.lock:
            current = await self.status()
            release = current["release"]
            if not release or body["version"] != release["version"] or body["previous"] != self.minimum:
                raise SynapseError(409, "版本或更新方式已变化，请刷新后重新选择")
            version = release["version"]
            details = {"version": version, "mandatory": body["mandatory"], "previous": self.minimum}
            await self.api.run_db_interaction(
                "company.windows_update", write_action, user, device, "windows_update",
                self.api.get_current_time_msec(), details,
            )
            self.minimum = version if body["mandatory"] else None
            return {"release": release, "minimum": self.minimum}
