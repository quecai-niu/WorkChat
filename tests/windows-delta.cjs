// 发布端的实际块表格式和线上传输只需要 Node 标准库。
const assert = require("node:assert/strict");
const { generateKeyPairSync, verify } = require("node:crypto");
const { test } = require("node:test");
const { gzipSync } = require("node:zlib");
const { createDelta, deliveryManifest, digest, verifyMirror } = require("../deploy/windows-delta.cjs");

const map = (checksums, sizes = checksums.map(() => 2)) =>
    gzipSync(JSON.stringify({ version: "2", files: [{ offset: 0, sizes, checksums }] }));

test("按字节确认复用区，合并连续区，重排块和短尾块仍可还原", () => {
    const old = Buffer.from("11223344");
    const target = Buffer.from("xxyy334411z");
    const patch = createDelta(old, map(["a", "b", "c", "d"]), target, map(
        ["a", "new", "c", "d", "a", "z"], [2, 2, 2, 2, 2, 1],
    ));
    assert.deepEqual(patch.bytes, Buffer.from("xxyyz"));
    assert.deepEqual(patch.delta, {
        base: digest(old), baseSize: 8, sha256: digest(patch.bytes), size: 5,
        spans: [[-1, 4], [4, 4], [0, 2], [-1, 1]],
    });
});

test("不可节省流量时不发补丁，拒绝不完整或错误的块表", () => {
    const old = Buffer.from("1122");
    const original = map(["a", "b"]);
    assert.equal(createDelta(old, original, Buffer.from("3344"), original), null);
    assert.equal(createDelta(old, original, old, original), null);
    for (const bad of [map(["a"]), map(["a", "b"], [4]), map(["a", "b"], [0, 4]), Buffer.from("bad")]) {
        assert.throws(() => createDelta(old, original, old, bad));
    }
});

test("分发签名绑定客户端、源站、目标版本和安装包摘要", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const release = { version: "1.2.3", sha256: "a".repeat(64) };
    const text = deliveryManifest("app", "https://chat.example", release, null, true, privateKey);
    const { signature, payload } = JSON.parse(text);
    assert.deepEqual(JSON.parse(payload), { mirror: "https://downloads.example.org", delta: null });
    const data = ["WorkChat delivery v1", "app", "https://chat.example", "1.2.3", release.sha256, payload].join("\n");
    assert.ok(verify(null, Buffer.from(data), publicKey, Buffer.from(signature, "base64")));
    assert.ok(!verify(null, Buffer.from(data.replace("1.2.3", "1.2.4")), publicKey, Buffer.from(signature, "base64")));
});

test("启用独立下载前通过固定 HTTPS 地址回读，拒绝截断、误传和重定向", async (t) => {
    const source = Buffer.from("abcd");
    const expected = { size: source.length, sha256: digest(source) };
    const fetch = t.mock.method(global, "fetch", async () => new Response(source, { headers: { "Content-Length": "4" } }));
    await verifyMirror("test.delta", expected);
    assert.equal(fetch.mock.calls[0].arguments[0], "https://downloads.example.org/test.delta");
    assert.equal(fetch.mock.calls[0].arguments[1].redirect, "error");
    for (const body of ["", "abc", "abce", "abcdef"]) {
        fetch.mock.mockImplementationOnce(async () => new Response(body, { headers: { "Content-Length": "4" } }));
        await assert.rejects(verifyMirror("test.delta", expected));
    }
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 302 }));
    await assert.rejects(verifyMirror("test.delta", expected));
});
