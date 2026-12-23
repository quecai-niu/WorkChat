// 发布密钥仅由当前 Windows 账号通过 DPAPI 解封。客户端和服务器只接收公钥。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { createDelta, deliveryManifest, digest, verifyMirror } = require("./windows-delta.cjs");

const root = path.resolve(__dirname, "..");
const local = path.join(root, ".local");
const desktop = createRequire(path.join(root, "element-web/apps/desktop/package.json"));

function paths(lab) {
    return {
        secret: path.join(local, lab ? "lab-windows.dpapi" : "production/windows-release.dpapi"),
        public: path.join(lab ? local : __dirname, "windows-public.pem"),
    };
}

function dpapi(bytes, decrypt) {
    const script = [
        "$ErrorActionPreference='Stop'",
        "Add-Type -AssemblyName System.Security",
        "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
        "$secured=[Security.Cryptography.ProtectedData]::" + (decrypt ? "Unprotect" : "Protect") +
            "($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Write([Convert]::ToBase64String($secured))",
    ].join(";");
    const shell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const result = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, input: bytes.toString("base64"), encoding: "utf8",
    });
    return Buffer.from(result, "base64");
}

function initialise(lab) {
    const files = paths(lab);
    if (fs.existsSync(files.public) || fs.existsSync(files.secret)) throw new Error("已有发布密钥，禁止重新生成");
    fs.mkdirSync(path.dirname(files.secret), { recursive: true });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const bytes = privateKey.export({ type: "pkcs8", format: "der" });
    const encrypted = dpapi(bytes, false);
    assert.ok(dpapi(encrypted, true).equals(bytes), "当前用户不能解封发布密钥");
    bytes.fill(0);
    fs.writeFileSync(files.secret, encrypted, { flag: "wx" });
    fs.writeFileSync(files.public, publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
    console.log(lab ? "本机实验签名已准备" : "正式版签名已准备");
}

function publicKey(lab) {
    const files = paths(lab);
    if (lab && !fs.existsSync(files.public)) initialise(true);
    const key = createPublicKey(fs.readFileSync(files.public));
    assert.equal(key.asymmetricKeyType, "ed25519");
    return key.export({ format: "der", type: "spki" });
}

function installerName(version) {
    assert.match(version, /^(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}$/);
    return "WorkChat-" + version + "-x64.exe";
}

function writeOnce(file, bytes) {
    if (fs.existsSync(file)) assert.ok(fs.readFileSync(file).equals(bytes), "已归档的文件不一致 " + file);
    else fs.writeFileSync(file, bytes, { flag: "wx" });
}

function previousInstaller(output, dir, version, requested) {
    const older = (v) => v.localeCompare(version, "en", { numeric: true }) < 0;
    const parent = path.dirname(dir);
    const base = requested || fs.readdirSync(parent)
        .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && older(v) && fs.existsSync(path.join(parent, v, "release.json")))
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
    if (!base) return null;
    const name = installerName(base);
    assert.ok(older(base), "必须指定更早的基准版本");
    const file = path.join(parent, base, name);
    const map = [file + ".blockmap", path.join(output, name + ".blockmap")].find((f) => fs.existsSync(f));
    if (!map && !requested) return null;
    assert.ok(map, "基准包缺少块表");
    const old = fs.readFileSync(file);
    const release = JSON.parse(fs.readFileSync(path.join(parent, base, "release.json")));
    assert.equal(release.version, base);
    assert.equal(release.sha256, digest(old));
    return { old, map: fs.readFileSync(map), base };
}

async function publish(lab, requested, external) {
    assert.ok(!lab || !external, "实验版不能使用正式下载站");
    const name = lab ? "WorkChatLab" : "WorkChat";
    const output = path.join(root, "dist", name);
    const app = path.join(output, "win-unpacked/resources/app.asar");
    const metadata = JSON.parse(desktop("@electron/asar").extractFile(app, "package.json"));
    const { version, electron_appId: appId, workchat_update: update } = metadata;
    const trust = publicKey(lab);
    assert.equal(appId, "org.company." + name.toLowerCase());
    assert.equal(update.key, trust.toString("base64"));
    const domain = process.env.WORKCHAT_DOMAIN;
    if (!lab) {
        assert.match(domain ?? "", /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
            "请将 WORKCHAT_DOMAIN 设为构建时使用的完整域名");
    }
    assert.equal(update.origin, lab ? "https://127.0.0.1:18443" : "https://" + domain, "发布站点与安装包不一致");
    const filename = installerName(version);
    const installer = path.join(output, filename);
    // 核对安装包内程序和本次构建，防止误签旧包或测试包。
    const bin = fs.readdirSync(path.join(local, "builder-cache"), { recursive: true }).find((file) =>
        file.endsWith(path.sep + "7za.exe") && file.includes("7zip-win-x64"));
    if (!bin) throw new Error("缺少构建使用的 7za.exe");
    const seven = path.join(local, "builder-cache", bin);
    for (const file of [name + ".exe", "resources/app.asar", "resources/webapp.asar"]) {
        const bytes = execFileSync(seven, ["x", "-so", "-t7z", installer, file], {
            windowsHide: true, maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
        });
        assert.ok(bytes.equals(fs.readFileSync(path.join(output, "win-unpacked", file))), "安装包内文件不符 " + file);
    }
    const bytes = fs.readFileSync(installer);
    const size = bytes.length;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const payload = Buffer.from([appId, update.origin, version, size, sha256].join("\n"));
    const secret = dpapi(fs.readFileSync(paths(lab).secret), true);
    const key = createPrivateKey({ key: secret, format: "der", type: "pkcs8" });
    secret.fill(0);
    const signature = sign(null, payload, key);
    assert.ok(verify(null, payload, createPublicKey({ key: trust, type: "spki", format: "der" }), signature));
    const release = { version, size, sha256, signature: signature.toString("base64") };
    const dir = path.join(root, "dist/releases", name, version);
    fs.mkdirSync(dir, { recursive: true });
    const manifest = path.join(dir, "release.json");
    if (fs.existsSync(manifest)) {
        assert.deepEqual(JSON.parse(fs.readFileSync(manifest)), release, "同版本已签名，重新发布必须递增版本号");
    } else {
        fs.writeFileSync(path.join(dir, filename), bytes, { flag: "wx" });
        fs.writeFileSync(path.join(dir, "public.der"), trust, { flag: "wx" });
        fs.writeFileSync(manifest, JSON.stringify(release, null, 4) + "\n", { flag: "wx" });
    }
    const map = fs.readFileSync(installer + ".blockmap");
    writeOnce(path.join(dir, filename + ".blockmap"), map);
    const previous = previousInstaller(output, dir, version, requested);
    const patch = previous && createDelta(previous.old, previous.map, bytes, map);
    const stem = filename.slice(0, -4);
    if (patch) {
        writeOnce(path.join(dir, stem + ".delta"), patch.bytes);
        console.log("增量包", previous.base, "->", version, patch.delta.size, "字节");
    } else console.log("无可用基准或节省不足 10%，使用完整安装包");
    if (external) {
        await verifyMirror(filename, release);
        if (patch) await verifyMirror(stem + ".delta", patch.delta);
    }
    const plan = deliveryManifest(appId, update.origin, release, patch?.delta ?? null, external, key);
    const file = path.join(dir, stem + ".json");
    fs.writeFileSync(file + ".tmp", plan);
    fs.renameSync(file + ".tmp", file);
    console.log(dir, sha256, external ? "R2 优先，原站备用" : "原站下载");
}

module.exports = { installerName, publicKey };
if (require.main === module) {
    const [, , action, target, ...args] = process.argv;
    const external = args.at(-1) === "--r2";
    if (external) args.pop();
    if (!["production", "lab"].includes(target) || !["init", "sign"].includes(action) ||
        args.length > 1 || (action === "init" && (args.length || external))) {
        throw new Error("用法 node deploy/windows-release.cjs init|sign lab|production [基准版本] [--r2]");
    }
    if (action === "init") initialise(target === "lab");
    else publish(target === "lab", args[0], external).catch((error) => { console.error(error); process.exitCode = 1; });
}
