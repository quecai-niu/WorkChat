"""登录后由培训网站复核账号权限。测试不调用公网或读取用户凭据。"""

import asyncio
import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

pytest.importorskip("synapse.api.errors")
from synapse.api.errors import SynapseError

from company_chat.training import ACCESS_URL, ADMIN_URL, TrainingAccess, verify_archive_access


def test_archive_admin_has_no_matrix_login_fallback():
    from company_chat.module import AuthenticatedResource

    admin = "@auditor:sso-chat.example.org"
    api = SimpleNamespace(
        http_client=SimpleNamespace(post_json_get_json=AsyncMock(return_value={"active": True})),
        get_user_by_req=AsyncMock(), is_user_admin=AsyncMock(return_value=True),
    )
    service = SimpleNamespace(archive_sso=True, admins={admin}, api=api)
    resource = AuthenticatedResource(service)
    old = SimpleNamespace(getHeader=lambda name: "Bearer old-matrix-session")
    with pytest.raises(SynapseError) as failure:
        asyncio.run(resource.admin(old))
    assert failure.value.code == 401
    api.get_user_by_req.assert_not_called()
    request = SimpleNamespace(getHeader=lambda name: "Bearer AT-" + "a" * 64)
    assert asyncio.run(resource.admin(request)) == (admin, "admin-sso")
    api.is_user_admin.return_value = False
    with pytest.raises(SynapseError) as failure:
        asyncio.run(resource.admin(request))
    assert failure.value.code == 403


def test_archive_sso():
    post = AsyncMock(return_value={"active": True})
    api = SimpleNamespace(http_client=SimpleNamespace(post_json_get_json=post))
    ticket = "AT-" + "e" * 64
    for value in ("", "Bearer old", "Bearer " + ticket + " "):
        with pytest.raises(SynapseError) as failure:
            asyncio.run(verify_archive_access(api, value))
        assert failure.value.code == 401
    post.assert_not_called()
    asyncio.run(verify_archive_access(api, "Bearer " + ticket))
    post.assert_awaited_once_with(ADMIN_URL, {"ticket": ticket, "audience": "archive"})
    for result in ({"active": False}, {"active": 1}, {}, None):
        post.return_value = result
        with pytest.raises(SynapseError) as failure:
            asyncio.run(verify_archive_access(api, "Bearer " + ticket))
        assert failure.value.code == 401
    post.side_effect = TimeoutError()
    with pytest.raises(SynapseError) as failure:
        asyncio.run(verify_archive_access(api, "Bearer " + ticket))
    assert failure.value.code == 503


def test_training_access(tmp_path):
    key = tmp_path / "training.key"
    key.write_text("e" * 64)
    subject = "SchoolAccount01"
    member = "@learn_" + hashlib.sha256(subject.encode()).hexdigest()[:24] + ":test"
    post = AsyncMock(return_value={"active": True})
    api = SimpleNamespace(
        server_name="test", http_client=SimpleNamespace(post_json_get_json=post),
        get_current_time_msec=lambda: 12345, run_db_interaction=AsyncMock(return_value=subject),
        register_account_validity_callbacks=lambda **kwargs: None,
    )
    access = TrainingAccess(api, str(key))
    assert asyncio.run(access.expired("@auditor:test")) is None
    assert asyncio.run(access.expired("@owner:test")) is None
    assert asyncio.run(access.expired(member.replace(":test", ":other"))) is None
    post.assert_not_called()
    assert asyncio.run(access.expired(member)) is False
    assert asyncio.run(access.expired(member)) is False
    post.assert_awaited_once_with(ACCESS_URL, {"id": subject}, headers={b"Authorization": [b"Bearer " + b"e" * 64]})
    api.get_current_time_msec = lambda: 72345
    post.return_value = {"active": False}
    assert asyncio.run(access.expired(member)) is True
    post.return_value = {"active": "true"}
    with pytest.raises(SynapseError) as failure:
        asyncio.run(access.expired(member))
    assert failure.value.code == 503
    post.side_effect = TimeoutError()
    with pytest.raises(SynapseError) as failure:
        asyncio.run(access.expired(member))
    assert failure.value.code == 503
    for missing in (None, "other-user"):
        api.run_db_interaction.return_value = missing
        assert asyncio.run(access.expired(member)) is True
    assert post.await_count == 4
