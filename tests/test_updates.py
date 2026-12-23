"""在 Synapse 虚拟环境验证 Windows 发布签名、管理策略和版本比较。"""

import asyncio
import base64
import hashlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from synapse.api.errors import SynapseError

from company_chat.updates import WindowsUpdates


@pytest.fixture()
def updates(tmp_path):
    async def defer(fn):
        return fn()

    api = SimpleNamespace(
        server_name="lab.test", get_current_time_msec=lambda: 1000,
        run_db_interaction=AsyncMock(return_value=None), defer_to_thread=defer,
    )
    instance = WindowsUpdates(api)
    instance.root = tmp_path
    return instance


def prepare(updates, version="1.12.40"):
    key = Ed25519PrivateKey.generate()
    (updates.root / "public.der").write_bytes(
        key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    )
    package = b"local-test"
    digest = hashlib.sha256(package).hexdigest()
    data = f"org.company.workchatlab\nhttps://127.0.0.1:18443\n{version}\n{len(package)}\n{digest}"
    manifest = {
        "version": version, "size": len(package), "sha256": digest,
        "signature": base64.b64encode(key.sign(data.encode())).decode(),
    }
    (updates.root / "release.json").write_text(json.dumps(manifest))
    (updates.root / f"WorkChat-{version}-x64.exe").write_bytes(package)
    return manifest


def test_release_and_policy(updates):
    async def scenario():
        assert await updates.status() == {"release": None, "minimum": None}
        assert await updates.permits("")
        manifest = prepare(updates)
        request = {"operation": "windows_update", "mandatory": True, "version": "1.12.40", "previous": None}
        assert (await updates.configure("admin", "sso", request)) == {"release": manifest, "minimum": "1.12.40"}
        for agent in ("", "WorkChat/1.12.38", "WorkChatDesktop/1.12.9", "WorkChatDesktop/1.12.40-invalid"):
            assert not await updates.permits(agent)
        for agent in ("WorkChatDesktop/1.12.40", "Electron WorkChatDesktop/1.13.0 Chrome", "WorkChatDesktop/2.0.0"):
            assert await updates.permits(agent)
        for invalid in (dict(request, mandatory=1), dict(request, url="https://invalid"), request):
            with pytest.raises(SynapseError) as error:
                await updates.configure("admin", "sso", invalid)
            assert error.value.code in (400, 409)
        prepare(updates, "1.12.41")
        assert (await updates.status())["minimum"] == "1.12.40"
        with pytest.raises(SynapseError) as stale:
            await updates.configure("admin", "sso", dict(request, previous="1.12.40"))
        assert stale.value.code == 409
        disable = dict(request, previous="1.12.40", version="1.12.41", mandatory=False)
        updates.api.run_db_interaction.side_effect = RuntimeError("db")
        with pytest.raises(RuntimeError):
            await updates.configure("admin", "sso", disable)
        assert not await updates.permits("")
        updates.api.run_db_interaction.side_effect = None
        assert (await updates.configure("admin", "sso", disable))["minimum"] is None
        assert await updates.permits("")

    asyncio.run(scenario())


@pytest.mark.parametrize("field", ["version", "size", "sha256", "signature", "data", "origin"])
def test_release_rejects_damage(updates, field):
    manifest = prepare(updates)
    assert updates.release() == manifest
    if field == "data":
        (updates.root / "WorkChat-1.12.40-x64.exe").write_bytes(b"wrong")
    elif field == "origin":
        updates.origin = "https://example.org"
    else:
        manifest[field] = {"version": "../1", "size": True, "sha256": "b" * 64, "signature": "bad"}[field]
        (updates.root / "release.json").write_text(json.dumps(manifest))
    with pytest.raises(SynapseError) as error:
        updates.release()
    assert error.value.code == 503
