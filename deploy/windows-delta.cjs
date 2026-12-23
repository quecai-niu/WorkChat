// 只在发布机读取 electron-builder 的块表。增量文件只包含新版独有的连续字节。
const assert = require("node:assert/strict");
const { createHash, sign } = require("node:crypto");
const { gunzipSync } = require("node:zlib");

const mirror = "https://downloads.example.org";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function* blocks(bytes, map) {
    const { version, files } = JSON.parse(gunzipSync(map, { maxOutputLength: 8388608 }));
    assert.equal(version, "2");
    assert.equal(files.length, 1);
    const { offset, checksums, sizes } = files[0];
    assert.equal(offset, 0);
    assert.equal(checksums.length, sizes.length);
    let start = 0;
    for (const [index, size] of sizes.entries()) {
        assert.ok(Number.isSafeInteger(size) && size > 0 && start + size <= bytes.length);
        yield { id: checksums[index], start, bytes: bytes.subarray(start, start + size) };
        start += size;
    }
    assert.equal(start, bytes.length);
}

function createDelta(old, oldMap, current, currentMap) {
    const known = new Map();
    for (const block of blocks(old, oldMap)) known.set(block.id, block);
    const added = [];
    // [旧包起点, 长度]，起点为 -1 时顺序读取增量包。合并连续块以减少磁盘访问。
    const spans = [];
    let size = 0;
    for (const { id, bytes } of blocks(current, currentMap)) {
        const previous = known.get(id);
        // 不能只相信块表。逐字节比较，杜绝错误复用。
        const offset = previous && previous.bytes.equals(bytes) ? previous.start : -1;
        if (offset === -1) {
            added.push(bytes);
            size += bytes.length;
        }
        const last = spans.at(-1);
        if (last && (last[0] === -1 ? offset === -1 : last[0] + last[1] === offset)) last[1] += bytes.length;
        else spans.push([offset, bytes.length]);
    }
    if (!size || size >= current.length * 0.9 || spans.length > 2048) return null;
    const bytes = Buffer.concat(added, size);
    const delta = { base: digest(old), baseSize: old.length, sha256: digest(bytes), size, spans };
    return { bytes, delta };
}

function deliveryManifest(appId, origin, release, delta, external, key) {
    const payload = JSON.stringify({ mirror: external ? mirror : null, delta });
    const input = ["WorkChat delivery v1", appId, origin, release.version, release.sha256, payload].join("\n");
    const signature = sign(null, Buffer.from(input), key).toString("base64");
    const text = JSON.stringify({ payload, signature }) + "\n";
    assert.ok(Buffer.byteLength(text) <= 65536);
    return text;
}

// 独立存储必须通过公开域名的整文件校验后才能写入发布清单。
async function verifyMirror(filename, expected) {
    const response = await fetch(mirror + "/" + filename, {
        redirect: "error", credentials: "omit", signal: AbortSignal.timeout(1800000),
    });
    assert.equal(response.status, 200, filename + " 未上传或不可用");
    assert.equal(Number(response.headers.get("content-length")), expected.size);
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        assert.ok(size <= expected.size);
        hash.update(chunk);
    }
    assert.equal(size, expected.size);
    assert.equal(hash.digest("hex"), expected.sha256, filename + " 校验失败");
    console.log("独立存储校验通过", filename, size);
}

module.exports = { createDelta, deliveryManifest, digest, verifyMirror };
