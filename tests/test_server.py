"""仅对明确启用的 EMTest 回环实验环境运行。测试会创建会话和测试数据。"""

import base64
import io
import json
import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest
from PIL import Image

BASE = "http://127.0.0.1:18008"
MX = "/_matrix/client/v3"
COMPANY = "/_synapse/client/company"
pytestmark = pytest.mark.skipif(os.environ.get("CHAT_LAB") != "1", reason="未指定本地实验环境")


def ok(response):
    assert response.is_success, (response.status_code, response.text[:200])
    return response.json()


@pytest.fixture(scope="module")
def clients():
    credentials = json.loads(Path(".local/users.json").read_text(encoding="utf-8"))
    sessions = []
    try:
        for name in ("alice", "bob", "carol", "auditor"):
            c = httpx.Client(base_url=BASE, timeout=20, trust_env=False)
            result = ok(c.post(MX + "/login", json={
                "type": "m.login.password", "user": name, "password": credentials[name],
            }))
            c.headers["Authorization"] = "Bearer " + result["access_token"]
            assert result["user_id"] == f"@{name}:lab.test"
            sessions.append(c)
        yield sessions
    finally:
        for c in sessions:
            c.post(MX + "/logout", json={})
            c.close()


def room(alice, bob):
    rid = ok(alice.post(MX + "/createRoom", json={
        "preset": "private_chat", "name": "自动验证", "invite": ["@bob:lab.test"],
    }))["room_id"]
    ok(bob.post(MX + "/rooms/" + rid + "/join", json={}))
    return rid


def send(client, rid, message):
    if isinstance(message, str):
        message = {"msgtype": "m.text", "body": message}
    path = f"{MX}/rooms/{rid}/send/m.room.message/{uuid.uuid4().hex}"
    return ok(client.put(path, json=message))["event_id"]


def upload(client, rid, data):
    url = ok(client.post("/_matrix/media/v3/upload?filename=report.txt", content=data,
                         headers={"Content-Type": "text/plain"}))["content_uri"]
    eid = send(client, rid, {"msgtype": "m.file", "body": "report.txt", "url": url})
    return eid, url.rsplit("/", 1)[1]


def query(admin, operation="messages", **params):
    return ok(admin.post(COMPANY + "/archive", json={"operation": operation, **params}))["items"]


def group(client, action, **params):
    return client.post(COMPANY + "/groups", json={"action": action, **params})


def test_group_link_review_and_revoke(clients):
    alice, bob, carol, _ = clients
    rid = room(alice, bob)
    info = ok(group(alice, "info", room_id=rid))
    assert info["mode"] == "review" and info["owner"] and not info["token"]
    options = dict(room_id=rid, mode="review", days=7, max_uses=2, revision="")
    assert group(bob, "configure", **options).status_code == 403
    assert group(carol, "info", room_id=rid).status_code == 403
    assert bob.post(f"{MX}/rooms/{rid}/invite", json={"user_id": "@carol:lab.test"}).status_code == 403
    assert alice.put(f"{MX}/rooms/{rid}/state/m.room.join_rules", json={"join_rule": "public"}).status_code == 403
    assert group(alice, "configure", **{**options, "max_uses": -1}).status_code == 400
    link = ok(group(alice, "configure", **options))
    code = link["token"]
    assert len(code) == 32 and link["expires_ms"]
    assert group(alice, "configure", **options).status_code == 409
    assert ok(group(bob, "info", room_id=rid))["token"] == code
    assert ok(group(bob, "apply", token=code))["status"] == "joined"
    with httpx.Client(base_url=BASE, trust_env=False) as guest:
        assert group(guest, "apply", token=code).status_code == 401
        public = ok(guest.post(COMPANY + "/invite-preview", json={"token": code}))
        assert public == {"count": 2, "name": "自动验证", "mode": "review",
                          "expires_ms": link["expires_ms"], "number": info["number"]}
        assert guest.post(COMPANY + "/invite-preview", json={"token": "x"}).status_code == 404
    assert ok(group(carol, "inspect", token=code))["status"] == "ready"
    assert ok(group(carol, "apply", token=code))["status"] == "pending"
    assert ok(group(carol, "apply", token=code))["status"] == "pending"
    assert carol.post(f"{MX}/rooms/{rid}/join", json={}).status_code == 403
    assert not ok(group(bob, "info", room_id=rid))["requests"]
    assert any(r["room_id"] == rid for r in ok(group(alice, "inbox"))["rooms"])
    requests = ok(group(alice, "info", room_id=rid))["requests"]
    assert len(requests) == 1 and len(requests[0]["username"]) == 10
    key = requests[0]["id"]
    assert group(bob, "approve", room_id=rid, id=key).status_code == 403
    assert ok(group(carol, "cancel", token=code))["status"] == "ready"
    assert group(alice, "approve", room_id=rid, id=key).status_code == 409
    ok(group(carol, "apply", token=code))
    key = ok(group(alice, "info", room_id=rid))["requests"][0]["id"]
    ok(group(alice, "reject", room_id=rid, id=key))
    assert ok(group(carol, "apply", token=code))["status"] == "rejected"
    fresh = ok(group(alice, "configure", **{**options, "revision": link["revision"], "max_uses": 1}))
    assert group(carol, "apply", token=code).status_code == 404
    ok(group(carol, "apply", token=fresh["token"]))
    key = ok(group(alice, "info", room_id=rid))["requests"][0]["id"]
    approved = ok(group(alice, "approve", room_id=rid, id=key))
    assert approved["uses"] == 1 and not approved["requests"] and approved["outcome"] == "joined"
    assert rid in ok(carol.get(MX + "/joined_rooms"))["joined_rooms"]
    assert ok(group(carol, "inspect", token=fresh["token"]))["status"] == "joined"
    assert group(alice, "approve", room_id=rid, id=key).status_code == 409
    ok(group(alice, "revoke", room_id=rid, revision=fresh["revision"]))
    assert group(carol, "inspect", token=fresh["token"]).status_code == 404


def test_group_link_last_place_and_invite_only(clients):
    first, second, owner, _ = clients
    rid = ok(owner.post(MX + "/createRoom", json={"preset": "private_chat", "name": "名额验证"}))["room_id"]
    settings = {"room_id": rid, "mode": "direct", "days": 0, "max_uses": 1, "revision": ""}
    link = ok(group(owner, "configure", **settings))
    image = io.BytesIO()
    Image.new("RGB", (256, 128), "#008877").save(image, format="PNG")
    uri = ok(owner.post("/_matrix/media/v3/upload", content=image.getvalue(),
                        headers={"Content-Type": "image/png"}))["content_uri"]
    ok(owner.put(f"{MX}/rooms/{rid}/state/m.room.avatar", json={"url": uri}))
    with httpx.Client(base_url=BASE, trust_env=False) as guest:
        preview = ok(guest.post(COMPANY + "/invite-preview", json={"token": link["token"]}))
        with Image.open(io.BytesIO(base64.b64decode(preview["avatar"]))) as avatar:
            assert avatar.size == (128, 64)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda c: group(c, "apply", token=link["token"]), (first, second)))
    assert sorted(r.status_code for r in results) == [200, 404]
    assert ok(next(r for r in results if r.is_success))["status"] == "joined"
    for user, result in zip((first, second), results):
        assert group(user, "inspect", token=link["token"]).status_code == result.status_code
    with httpx.Client(base_url=BASE, trust_env=False) as guest:
        assert guest.post(COMPANY + "/invite-preview", json={"token": link["token"]}).status_code == 404
    info = ok(group(owner, "info", room_id=rid))
    assert info["uses"] == 1 and info["expired"] and not info["token"]
    new = ok(group(owner, "configure", **{**settings, "revision": info["revision"], "mode": "invite"}))
    assert not new["token"] and new["mode"] == "invite"
    assert group(first, "apply", token=link["token"]).status_code == 404
    assert len(ok(owner.get(f"{MX}/rooms/{rid}/joined_members"))["joined"]) == 2


def test_group_number_without_link_and_after_rotation(clients):
    applicant, owner, other, _ = clients
    rid = ok(owner.post(MX + "/createRoom", json={"preset": "private_chat", "name": "群号验证"}))["room_id"]
    info = ok(group(owner, "info", room_id=rid))
    number = info["number"]
    assert number.isascii() and number.isdigit() and len(number) == 9 and not number.startswith("0")
    assert info["mode"] == "review" and not info["token"]
    assert ok(group(owner, "number", room_id=rid)) == {"number": number}
    assert group(applicant, "number", room_id=rid).status_code == 403
    with httpx.Client(base_url=BASE, trust_env=False) as guest:
        assert group(guest, "inspect", number=number).status_code == 401
        assert guest.post(COMPANY + "/invite-preview", json={"number": number}).status_code == 404
    assert group(applicant, "inspect", number=number[:-1]).status_code == 400
    result = ok(group(applicant, "inspect", number=number))
    assert result == {"name": "群号验证", "mode": "review", "number": number, "count": 1, "status": "ready"}
    assert group(applicant, "apply", number=number, mode="direct").status_code == 409
    assert ok(group(applicant, "apply", number=number, mode="review"))["status"] == "pending"
    assert rid not in ok(applicant.get(MX + "/joined_rooms"))["joined_rooms"]
    assert any(r["room_id"] == rid for r in ok(group(owner, "inbox"))["rooms"])
    before = ok(group(owner, "info", room_id=rid))
    assert len(before["requests"]) == 1 and not before["token"]
    assert ok(group(applicant, "cancel", number=number))["status"] == "ready"
    ok(group(applicant, "apply", number=number, mode="review"))
    settings = dict(room_id=rid, mode="review", days=1, max_uses=1, revision=before["revision"])
    link = ok(group(owner, "configure", **settings))
    assert link["number"] == number
    ok(group(other, "apply", token=link["token"]))
    revoked = ok(group(owner, "revoke", room_id=rid, revision=link["revision"]))
    assert len(revoked["requests"]) == 1 and revoked["number"] == number
    req = revoked["requests"][0]["id"]
    assert group(other, "approve", room_id=rid, id=req).status_code == 403
    assert ok(group(owner, "approve", room_id=rid, id=req))["outcome"] == "joined"
    assert ok(group(applicant, "inspect", number=number))["room_id"] == rid
    changed = ok(group(owner, "configure", **{**settings, "revision": revoked["revision"], "mode": "invite"}))
    assert group(other, "inspect", number=number).status_code == 404
    assert group(other, "apply", number=number, mode="review").status_code == 404
    direct = ok(group(owner, "configure", **{**settings, "revision": changed["revision"], "mode": "direct"}))
    assert group(other, "apply", number=number, mode="review").status_code == 409
    assert ok(group(other, "apply", number=number, mode="direct"))["status"] == "joined"
    final = ok(group(owner, "info", room_id=rid))
    assert final["uses"] == 1 and final["number_mode"] == "review" and final["number"] == direct["number"]


def test_update_policy_requires_admin(clients):
    alice, _, _, admin = clients
    with httpx.Client(base_url=BASE, trust_env=False) as guest:
        public = ok(guest.get(COMPANY + "/windows"))
        assert set(public) == {"release", "minimum"}
        assert guest.post(COMPANY + "/archive", json={"operation": "windows_update"}).status_code == 401
    for user in (alice, admin):
        reply = user.post(COMPANY + "/archive", json={"operation": "windows_update"})
        if user is alice:
            assert reply.status_code == 403
        else:
            assert ok(reply) == public


def test_numeric_usernames(clients):
    alice, bob, _, admin = clients
    alice_id, bob_id = "@alice:lab.test", "@bob:lab.test"
    directory = ok(admin.post(COMPANY + "/archive", json={"operation": "directory"}))
    numbers = {u: p["username"] for u, p in directory["people"].items()}
    assert len(set(numbers.values())) == len(numbers) == len(directory["accounts"])
    assert all(s.isascii() and s.isdigit() and len(s) == 10 and s[0] != "0" for s in numbers.values())
    assert directory["people"][bob_id]["nickname"] == "bob"
    endpoint = COMPANY + "/history"
    find = {"action": "usernames", "username": numbers[bob_id]}
    with httpx.Client(base_url=BASE, trust_env=False) as guest:
        assert guest.post(endpoint, json=find).status_code == 401
    assert alice.post(endpoint, json={**find, "username": numbers[bob_id][:9]}).status_code == 400
    assert alice.post(endpoint, json={**find, "username": int(numbers[bob_id])}).status_code == 400
    assert alice.post(endpoint, json={**find, "user_ids": [alice_id]}).status_code == 400
    assert ok(alice.post(endpoint, json=find))["results"][0]["user_id"] == bob_id
    assert not ok(alice.post(endpoint, json={**find, "username": numbers["@auditor:lab.test"]}))["results"]
    lookup = {"action": "usernames", "user_ids": [bob_id, alice_id]}
    assert ok(alice.post(endpoint, json=lookup))["usernames"] == {u: numbers[u] for u in (alice_id, bob_id)}
    for invalid in [[], [bob_id] * 101, ["@remote:other.test"]]:
        assert alice.post(endpoint, json={**lookup, "user_ids": invalid}).status_code == 400
    rid = room(alice, bob)
    for viewer in (alice, bob):
        assert ok(viewer.get(COMPANY + "/mark?v=2"))["usernames"][bob_id] == numbers[bob_id]
    event = send(bob, rid, "按数字查询")
    params = {"operation": "messages", "account": numbers[bob_id], "room_id": rid}
    assert alice.post(COMPANY + "/archive", json=params).status_code == 403
    assert ok(admin.post(COMPANY + "/archive", json=params))["items"][0]["event_id"] == event
    assert admin.post(COMPANY + "/archive", json={**params, "account": "1234"}).status_code == 400


def test_watermark_binds_authenticated_account(clients):
    alice, bob, _, admin = clients
    with httpx.Client(base_url=BASE, trust_env=False) as guest:
        assert guest.get(COMPANY + "/mark").status_code == 401
    m1 = ok(alice.get(COMPANY + "/mark?user_id=@bob:lab.test"))
    m2 = ok(bob.get(COMPANY + "/mark"))
    assert m1["user_id"] == "@alice:lab.test" and m2["user_id"] == "@bob:lab.test"
    assert m1["png"] != m2["png"]
    tiled = ok(alice.get(COMPANY + "/mark?v=2&user_id=@bob:lab.test"))
    assert tiled["user_id"] == m1["user_id"] and tiled["tile_size"] == 352
    assert tiled["png"] != m1["png"] and tiled["png"] != ok(bob.get(COMPANY + "/mark?v=2"))["png"]
    assert "text_mark" not in m1 and "bubble_png" not in tiled
    detail = ok(alice.get(COMPANY + "/mark?v=2&bubble=1&user_id=@bob:lab.test"))
    assert detail["png"] == tiled["png"] and detail["bubble_png"] != tiled["png"]
    assert detail["bubble_png"] != ok(bob.get(COMPANY + "/mark?v=2&bubble=1"))["bubble_png"]
    data = {"operation": "identify_text", "parts": tiled["text_mark"]}
    assert alice.post(COMPANY + "/archive", json=data).status_code == 403
    assert admin.post(COMPANY + "/archive", json=dict(data, text="消息")).status_code == 400
    assert ok(admin.post(COMPANY + "/archive", json=data)) == {"user_id": m1["user_id"]}
    rows = query(admin, "actions", account="@auditor:lab.test")
    assert any(row["kind"] == "identify_text" and row["details"] == {"user_id": m1["user_id"]} for row in rows)
    assert alice.post(COMPANY + "/archive", json={"operation": "identify"}).status_code == 403
    assert admin.post(COMPANY + "/archive", json={"operation": "identify", "photo": "!"}).status_code == 400


def test_archive_and_attachment(clients):
    alice, bob, other, admin = clients
    rid = room(alice, bob)
    first = send(alice, rid, "修改前")
    assert alice.post(COMPANY + "/archive", json={"operation": "directory"}).status_code == 403
    directory = ok(admin.post(COMPANY + "/archive", json={"operation": "directory"}))
    assert "@alice:lab.test" in directory["accounts"]
    assert {"name": "自动验证", "id": rid} in directory["rooms"]
    edited = send(alice, rid, {
        "body": "* 修改后", "msgtype": "m.text", "m.new_content": {"body": "修改后", "msgtype": "m.text"},
        "m.relates_to": {"rel_type": "m.replace", "event_id": first},
    })
    ok(alice.put(f"{MX}/rooms/{rid}/redact/{first}/{uuid.uuid4().hex}", json={}))
    data = os.urandom(1024)
    attachment, media = upload(bob, rid, data)
    for member in (alice, bob, other):
        assert member.post(COMPANY + "/archive", json={"operation": "messages", "room_id": rid}).status_code == 403
    rows = query(admin, room_id=rid, account="@alice:lab.test", from_ms=int(time.time() * 1000) - 60000)
    found = {row["event_id"]: row for row in rows}
    assert found[first]["content"]["body"] == "修改前"
    assert found[edited]["content"]["m.new_content"]["body"] == "修改后"
    assert any(row["redacts"] == first for row in rows)
    assert not query(admin, room_id=rid, until_ms=found[first]["time"])
    assert attachment not in found
    assert query(admin, room_id=rid, account="@bob:lab.test")[0]["files"] == [media]
    request = {"operation": "download", "media_id": media}
    assert admin.post(COMPANY + "/archive", json=request).content == data
    assert bob.post(COMPANY + "/archive", json=request).status_code == 403
    assert admin.post(COMPANY + "/archive", json=dict(request, media_id="../test")).status_code == 400
    seen = {row["kind"] for row in query(admin, "actions", account="@auditor:lab.test")}
    assert {"query_messages", "download"} <= seen
    encrypted = alice.put(f"{MX}/rooms/{rid}/state/m.room.encryption/", json={"algorithm": "m.megolm.v1.aes-sha2"})
    assert not encrypted.is_success


def update(client, rid, **command):
    return client.post(COMPANY + "/history", json={"room_id": rid, **command})


def reveal(client, rid, event_id, **extra):
    return update(client, rid, action="open", event_id=event_id, **{"shared": True, **extra})


def test_individual_reads_only_for_visible_messages(clients):
    alice, bob, carol, _ = clients
    rid = room(alice, bob)
    first = send(alice, rid, "第一条")
    second = send(alice, rid, "只查看第二条")
    other = send(alice, room(alice, bob), "属于另一间房")

    def read(c, seen=None, **extra):
        body = dict(action="readers", event_ids=[first, second, other], seen=seen or [], shared=True)
        return update(c, rid, **{**body, **extra})

    assert read(carol, [first]).status_code == 403
    assert read(bob, [first], user_id="@carol:lab.test").status_code == 400
    assert read(bob, ["$unlisted"]).status_code == 400
    assert read(bob, event_ids=[first] * 101).status_code == 400
    assert ok(read(alice, [first]))["readers"] == {first: [], second: []}
    assert ok(read(bob))["readers"] == {first: [], second: []}
    assert ok(read(bob, [second, other]))["readers"] == {first: [], second: []}
    assert reveal(bob, rid, second, user_id="@carol:lab.test").status_code == 400
    assert reveal(bob, rid, other).status_code == 404
    assert reveal(carol, rid, second).status_code == 403
    assert reveal(alice, rid, second).status_code == 404
    assert ok(reveal(bob, rid, second))["content"]["body"] == "只查看第二条"
    assert ok(read(bob))["readers"] == {first: [], second: ["@bob:lab.test"]}
    assert ok(read(alice))["readers"] == {first: [], second: ["@bob:lab.test"]}
    ok(alice.post(f"{MX}/rooms/{rid}/invite", json={"user_id": "@carol:lab.test"}))
    ok(carol.post(f"{MX}/rooms/{rid}/join", json={}))
    ok(reveal(carol, rid, second))
    assert ok(read(carol))["readers"][second] == ["@bob:lab.test", "@carol:lab.test"]
    ok(reveal(carol, rid, first, shared=False))
    ok(reveal(carol, rid, first))
    assert ok(read(carol))["readers"][first] == ["@carol:lab.test"]
    assert ok(read(alice))["readers"][first] == []
    # 投票结束也是 Windows 聊天窗口实际呈现的消息，表情回应则不单独计已读。
    for event_type in ("m.poll.end", "org.matrix.msc3381.poll.end", "m.reaction"):
        path = f"{MX}/rooms/{rid}/send/{event_type}/{uuid.uuid4().hex}"
        event = ok(alice.put(path, json={"body": "结束投票"}))["event_id"]
        assert reveal(bob, rid, event).status_code == (404 if event_type == "m.reaction" else 200)
        result = ok(read(bob, event_ids=[event]))["readers"]
        assert result == ({} if event_type == "m.reaction" else {event: ["@bob:lab.test"]})
    ok(alice.put(f"{MX}/rooms/{rid}/redact/{second}/hide", json={}))
    assert reveal(bob, rid, second).status_code == 404
    assert second not in ok(read(bob, [second]))["readers"]
    ok(update(alice, rid, action="clear"))
    assert reveal(bob, rid, first).status_code == 404
    assert ok(read(bob, [first]))["readers"] == {}
    ok(bob.post(f"{MX}/rooms/{rid}/leave", json={}))
    assert read(bob).status_code == 403


def visible(client, rid):
    result = ok(client.get(f"{MX}/rooms/{rid}/messages", params={"dir": "b", "limit": 50}))
    return {entry["event_id"] for entry in result["chunk"]}


def test_once_per_account_with_concurrent_requests_edits_and_files(clients):
    alice, bob, carol, admin = clients
    rid = room(alice, bob)
    ok(alice.post(f"{MX}/rooms/{rid}/invite", json={"user_id": "@carol:lab.test"}))
    ok(carol.post(f"{MX}/rooms/{rid}/join", json={}))
    text = uuid.uuid4().hex
    original = send(alice, rid, text)
    file_id, media = upload(alice, rid, b"private")
    href = "/_matrix/client/v1/media/download/lab.test/" + media
    ids = [original, file_id]
    path = f"{MX}/rooms/{rid}/event/{original}"
    assert ok(alice.get(path))["content"]["body"] == text
    assert ok(bob.get(path))["content"]["com.company.covered"] is True
    assert text not in bob.get(MX + "/sync", params={"timeout": 0}).text
    assert text not in bob.get(MX + "/sync", params={
        "timeout": 0, "filter": json.dumps({"event_fields": ["content.body"]}),
    }).text
    assert bob.get(href).status_code == 404
    assert ok(reveal(bob, rid, file_id))["content"]["body"] == "report.txt"
    assert bob.get(href).content == b"private"
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(lambda _: ok(reveal(bob, rid, original)), range(3)))
    assert all(r["content"]["body"] == text and 0 < r["remaining_ms"] <= 5000 for r in results)
    changed = uuid.uuid4().hex
    edit = send(alice, rid, {
        "msgtype": "m.text", "body": "* " + changed,
        "m.new_content": {"msgtype": "m.text", "body": changed},
        "m.relates_to": {"rel_type": "m.replace", "event_id": original},
    })
    assert reveal(bob, rid, edit).status_code == 404
    assert changed not in bob.get(path).text
    time.sleep(1)
    retry = ok(reveal(bob, rid, original))
    assert retry["content"]["body"] == changed and 0 < retry["remaining_ms"] < 4100
    time.sleep(retry["remaining_ms"] / 1000 + 0.12)
    assert ok(reveal(bob, rid, original)) == {"remaining_ms": 0}
    with httpx.Client(base_url=BASE, timeout=20, trust_env=False) as other_device:
        password = json.loads(Path(".local/users.json").read_text(encoding="utf-8"))["bob"]
        login = ok(other_device.post(MX + "/login", json={
            "type": "m.login.password", "user": "bob", "password": password,
        }))
        other_device.headers["Authorization"] = "Bearer " + login["access_token"]
        try:
            assert ok(reveal(other_device, rid, original)) == {"remaining_ms": 0}
            assert other_device.get(href).status_code == 404
        finally:
            other_device.post(MX + "/logout", json={})
    reply = send(alice, rid, {
        "msgtype": "m.text", "body": "> <@alice:lab.test> " + changed + "\n\n回复",
        "format": "org.matrix.custom.html", "formatted_body": "<mx-reply>" + changed + "</mx-reply>回复",
        "m.relates_to": {"m.in_reply_to": {"event_id": original}},
    })
    content = ok(reveal(bob, rid, reply))["content"]
    assert content["body"] == content["formatted_body"] == "回复"
    assert ok(reveal(bob, rid, file_id)) == {"remaining_ms": 0}
    assert bob.get(href).status_code == 404 and alice.get(href).content == b"private"
    assert changed not in bob.get(MX + "/sync", params={"timeout": 0}).text
    assert set(ok(update(bob, rid, action="readers", event_ids=ids))["expired"]) == set(ids)
    assert ok(update(carol, rid, action="readers", event_ids=ids))["expired"] == []
    assert ok(reveal(carol, rid, original))["content"]["body"] == changed
    assert ok(alice.get(path))["content"]["body"] == text
    assert {row["event_id"] for row in query(admin, room_id=rid)} >= {original, edit, file_id}
    assert admin.post(COMPANY + "/archive", json={"operation": "download", "media_id": media}).content == b"private"
    ok(update(alice, rid, action="clear"))
    assert reveal(carol, rid, original).status_code == 404


def test_clear_for_every_member(clients):
    alice, bob, other, admin = clients
    rid = room(alice, bob)
    text = uuid.uuid4().hex
    first = send(alice, rid, text)
    removed = send(alice, rid, "清空前已撤回")
    ok(alice.put(f"{MX}/rooms/{rid}/redact/{removed}/{uuid.uuid4().hex}", json={"reason": "撤回说明"}))
    data = os.urandom(512)
    file_event, media = upload(bob, rid, data)
    href = "/_matrix/client/v1/media/download/lab.test/" + media
    assert alice.get(href).status_code == 404
    ok(reveal(alice, rid, file_event))
    assert alice.get(href).content == data
    assert first in visible(bob, rid)
    search_query = {"search_categories": {"room_events": {"search_term": text, "filter": {"rooms": [rid]}}}}
    matches = ok(bob.post(MX + "/search", json=search_query))["search_categories"]["room_events"]["results"]
    assert not matches
    assert ok(alice.post(MX + "/search", json=search_query))["search_categories"]["room_events"]["results"]
    assert update(other, rid, action="clear").status_code == 403
    assert update(bob, rid, action="timer", lifetime_ms=-1).status_code == 400
    ok(update(alice, rid, action="timer", lifetime_ms=60000))
    event = ok(update(bob, rid, action="clear"))
    assert event["content"]["max_lifetime"] == 60000
    assert not bob.put(f"{MX}/rooms/{rid}/state/m.room.retention/", json={"min_lifetime": 0}).is_success
    assert not bob.put(f"{MX}/rooms/{rid}/redact/{event['event_id']}/x", json={}).is_success
    later = send(bob, rid, "清空后发送")
    for c in (alice, bob):
        page = visible(c, rid)
        assert {first, file_event}.isdisjoint(page) and later in page
        assert c.get(f"{MX}/rooms/{rid}/event/{first}").status_code == 404
        assert not c.get(f"{MX}/rooms/{rid}/context/{first}").is_success
        assert c.get(href).status_code == 404
        sync = ok(c.get(MX + "/sync", params={"timeout": 0}))
        assert text not in json.dumps(sync)
        search = ok(c.post(MX + "/search", json=search_query))
        assert not search["search_categories"]["room_events"]["results"]
    assert not query(admin, room_id=rid, cleared_only=True)
    assert [entry["event_id"] for entry in query(admin, room_id=rid)] == [later]
    assert admin.post(COMPANY + "/archive", json={"operation": "download", "media_id": media}).status_code == 404
    ok(bob.post(f"{MX}/rooms/{rid}/leave", json={}))
    assert update(bob, rid, action="clear").status_code == 403


def test_expiry_does_not_reverse_when_timer_increases(clients):
    alice, bob, _, admin = clients
    rid = room(alice, bob)
    first = send(alice, rid, "会过期")
    _, media = upload(alice, rid, os.urandom(128))
    ok(update(bob, rid, action="timer", lifetime_ms=1000))
    time.sleep(1.2)
    assert first not in visible(alice, rid)
    assert not query(admin, room_id=rid)
    assert admin.post(COMPANY + "/archive", json={"operation": "download", "media_id": media}).status_code == 404
    ok(update(alice, rid, action="timer", lifetime_ms=3600000))
    assert first not in visible(bob, rid)
    ok(update(bob, rid, action="timer", lifetime_ms=None))
    next_event = send(alice, rid, "应保留")
    assert first not in visible(alice, rid) and next_event in visible(bob, rid)
    assert not query(admin, room_id=rid, cleared_only=True)
    assert [entry["event_id"] for entry in query(admin, room_id=rid)] == [next_event]


def test_clear_preserves_other_room_attachment_until_last_reference(clients):
    _, bob, carol, admin = clients
    first = room(carol, bob)
    second = ok(bob.post(MX + "/createRoom", json={"preset": "private_chat"}))["room_id"]
    data = os.urandom(256)
    file_event, media = upload(carol, first, data)
    ok(reveal(bob, first, file_event))
    uri = "mxc://lab.test/" + media
    forwarded = send(bob, second, {"msgtype": "m.file", "body": "转发", "url": uri})
    request = {"operation": "download", "media_id": media}
    href = "/_matrix/client/v1/media/download/lab.test/" + media
    ok(update(bob, first, action="clear"))
    assert not query(admin, room_id=first)
    assert query(admin, room_id=second)[0]["event_id"] == forwarded
    assert admin.post(COMPANY + "/archive", json=request).content == data
    assert bob.get(href).content == data
    ok(update(bob, second, action="clear"))
    assert admin.post(COMPANY + "/archive", json=request).status_code == 404
    assert bob.get(href).status_code == 404


def test_capture_audit(clients):
    alice, bob, other, admin = clients
    rid = room(alice, bob)
    body = {"id": str(uuid.uuid4()), "room_id": rid, "source": "app_save", "occurred_ms": int(time.time() * 1000)}
    path = COMPANY + "/capture"
    assert other.post(path, json=body).status_code == 403
    for extra in ({"user": "@alice:lab.test"}, {"pixels": "unexpected"}, {"source": "unknown"}, {"id": 123}):
        assert bob.post(path, json={**body, **extra}).status_code == 400
    for _ in range(2):
        assert ok(bob.post(path, json=body))["kind"] == "capture_saved"
    for source in ("print_screen", "windows_snip"):
        signal = dict(body, source=source, id=str(uuid.uuid4()))
        assert ok(bob.post(path, json=signal))["kind"] == "capture_suspected"
    rows = query(admin, "actions", account="@bob:lab.test", room_id=rid)
    assert [x["kind"] for x in rows] == ["capture_suspected", "capture_suspected", "capture_saved"]
    assert all(set(x["details"]) == {"source"} and x["device"] for x in rows)


def test_clear_removes_notifications_threads_pinned_content_and_thumbnails(clients):
    alice, bob, _, admin = clients
    rid = room(alice, bob)
    text = uuid.uuid4().hex
    root = send(alice, rid, {"msgtype": "m.text", "body": text, "m.mentions": {"user_ids": ["@bob:lab.test"]}})
    assert ok(bob.get(f"{MX}/rooms/{rid}/event/{root}"))["content"]["m.mentions"] == {"user_ids": ["@bob:lab.test"]}
    send(bob, rid, {"msgtype": "m.text", "body": "回复", "m.relates_to": {"m.in_reply_to": {"event_id": root}}})
    send(alice, rid, {
        "msgtype": "m.text", "body": "话题" + text, "m.relates_to": {
            "rel_type": "m.thread", "event_id": root, "is_falling_back": True, "m.in_reply_to": {"event_id": root},
        },
    })
    ok(alice.put(f"{MX}/rooms/{rid}/state/m.room.pinned_events/", json={"pinned": [root]}))
    image = io.BytesIO()
    Image.new("RGB", (320, 220), "#008875").save(image, format="PNG")
    uri = ok(alice.post("/_matrix/media/v3/upload?filename=proof.png", content=image.getvalue(),
                        headers={"Content-Type": "image/png"}))["content_uri"]
    image_id = send(alice, rid, {"msgtype": "m.image", "url": uri, "body": "proof.png", "info": {"mimetype": "image/png"}})
    media = uri.rsplit("/", 1)[-1]
    thumb = "/_matrix/client/v1/media/thumbnail/lab.test/" + media + "?width=96&height=96&method=scale"
    thread = "/_matrix/client/v1/rooms/" + rid
    paths = [MX + "/notifications?limit=25", thread + "/threads", f"{MX}/rooms/{rid}/initialSync"]
    assert bob.get(thumb).status_code == 404
    assert ok(reveal(bob, rid, image_id)) == {"image_revision": image_id}
    preview = update(bob, rid, action="image", event_id=image_id, image_revision=image_id)
    assert preview.content == image.getvalue()
    assert preview.headers["access-control-allow-origin"] == "*" and "no-store" in preview.headers["cache-control"]
    assert ok(update(bob, rid, action="readers", event_ids=[image_id]))["readers"][image_id] == []
    ok(reveal(bob, rid, image_id, image_revision=image_id))
    assert bob.get(thumb).status_code == 200
    for path in paths:
        payload = json.dumps(ok(bob.get(path)))
        assert root in payload and text not in payload
    ok(update(bob, rid, action="clear"))
    for path in paths:
        assert text not in json.dumps(ok(bob.get(path)))
    assert not bob.get(thread + "/relations/" + root).is_success
    assert bob.get(f"{MX}/rooms/{rid}/event/{root}").status_code == 404
    assert bob.get(thumb).status_code == 404
    download = admin.post(COMPANY + "/archive", json={"operation": "download", "media_id": media})
    assert download.status_code == 404


def test_concurrent_send_clear_and_timer_update(clients):
    alice, bob, _, admin = clients
    rid = room(alice, bob)
    first = send(alice, rid, "原来的消息")
    with ThreadPoolExecutor(max_workers=4) as pool:
        events = [pool.submit(send, alice, rid, f"并发 {i}") for i in range(3)]
        clear = pool.submit(update, bob, rid, action="clear")
        timer = pool.submit(update, alice, rid, action="timer", lifetime_ms=3600000)
        events += [pool.submit(send, bob, rid, f"并发 {i}") for i in range(3, 6)]
        ok(clear.result())
        ok(timer.result())
        sent = {first, *(event.result() for event in events)}
    last = send(alice, rid, "完成后发送")
    sent.add(last)
    rows = query(admin, room_id=rid)
    assert all(not row["cleared"] for row in rows)
    expected = {row["event_id"] for row in rows}
    assert expected <= sent
    assert first not in expected and last in expected
    for member in (alice, bob):
        assert visible(member, rid) & sent == expected
    policy = ok(bob.get(f"{MX}/rooms/{rid}/state/m.room.retention/"))
    assert policy["max_lifetime"] == 3600000
    ok(update(alice, rid, action="timer", lifetime_ms=None))
    assert visible(bob, rid) & sent == expected
