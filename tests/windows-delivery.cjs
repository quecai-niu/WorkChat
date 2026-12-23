// 从已打包的 app.asar 加载真实更新器，在临时目录回放一次发布，不安装、不读取用户资料。
const assert = require("node:assert/strict");
const { X509Certificate } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");

const [, , target, previous, mode = "normal"] = process.argv;
assert.ok(["production", "lab"].includes(target));
assert.match(previous, /^\d+\.\d+\.\d+$/);
assert.ok(["normal", "fallback", "full"].includes(mode));
const root = path.resolve(__dirname, "..");
const local = path.join(root, ".local");
// Windows 在 Electron 完全退出前会锁定配置目录。由父进程检查退出码并负责回收。
if (!process.versions.electron) {
    const electron = path.join(root, "element-web/apps/desktop/node_modules/electron/dist/electron.exe");
    const profile = fs.mkdtempSync(path.join(local, "delivery-"));
    try {
        const child = spawnSync(electron, [__filename, target, previous, mode], {
            env: { ...process.env, DELIVERY_TEST_PROFILE: profile, ELECTRON_NO_ATTACH_CONSOLE: "1" },
            windowsHide: true, stdio: "inherit",
        });
        if (child.error) throw child.error;
        process.exitCode = child.status ?? 1;
    } finally {
        assert.equal(path.dirname(profile), local);
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        assert.ok(!fs.existsSync(profile));
    }
    return;
}

const { app, session } = require("electron");
const profile = process.env.DELIVERY_TEST_PROFILE;
if (!profile || path.dirname(profile) !== local || !/^delivery-[a-zA-Z0-9]{6}$/.test(path.basename(profile))) {
    console.error("请用 node tests/windows-delivery.cjs 运行验收");
    app.exit(1);
    return;
}
app.setPath("userData", profile);
app.disableHardwareAcceleration();

async function run() {
    const lab = target === "lab";
    const name = lab ? "WorkChatLab" : "WorkChat";
    const archive = path.join(root, "dist", name, "win-unpacked/resources/app.asar");
    const meta = JSON.parse(fs.readFileSync(path.join(archive, "package.json")));
    const source = { ...meta.workchat_update, appId: meta.electron_appId };
    const { parsePolicy, matchesRelease, downloadRelease } = await import(
        pathToFileURL(path.join(archive, "lib/windows-release.js")).href
    );
    const releaseDir = path.join(root, "dist/releases", name);
    const readRelease = (version) => {
        const release = JSON.parse(fs.readFileSync(path.join(releaseDir, version, "release.json")));
        return parsePolicy(source, JSON.stringify({ release, minimum: null })).release;
    };
    const from = readRelease(previous);
    const to = readRelease(meta.version);
    const cache = path.join(profile, "windows-updates");
    fs.mkdirSync(cache);
    if (mode !== "full") {
        const old = path.join(releaseDir, previous, "WorkChat-" + previous + "-x64.exe");
        assert.ok(matchesRelease(old, from));
        fs.copyFileSync(old, path.join(cache, from.sha256 + ".exe"));
    }
    // 避免本机已有的 NSIS 缓存使整包回退测试误通过。
    process.env.LOCALAPPDATA = profile;
    const ses = session.fromPartition("delivery-test");
    if (lab) {
        ses.setCertificateVerifyProc(({ hostname, certificate }, callback) => {
            const cert = new X509Certificate(certificate.data);
            const valid = hostname === "127.0.0.1" && cert.checkIP(hostname) === hostname &&
                cert.fingerprint256 === meta.electron_lab_certificate_sha256 && cert.verify(cert.publicKey);
            callback(valid ? 0 : -2);
        });
    }
    const filename = "/WorkChat-" + to.version + "-x64";
    const origin = source.origin + "/updates/windows" + filename;
    const mirror = "https://downloads.example.org" + filename;
    const requests = [];
    const request = async (url, init) => {
        requests.push(url);
        assert.equal(init.credentials, "omit");
        assert.equal(init.redirect, "error");
        if (mode === "fallback" && url.startsWith(mirror)) throw new Error("模拟独立存储掉线");
        if (mode !== "full" && url.endsWith(".exe")) throw new Error("不应下载整包");
        return ses.fetch(url, init);
    };
    let percent = 0;
    const file = await downloadRelease(source, to, cache, request, (p) => { percent = p; }, AbortSignal.timeout(900000));
    assert.ok(matchesRelease(file, to));
    assert.equal(percent, 100);
    const suffix = mode === "full" ? ".exe" : ".delta";
    const expected = [origin + ".json"];
    if (!lab) expected.push(mirror + suffix);
    if (lab || mode === "fallback") expected.push(origin + suffix);
    assert.deepEqual(requests, expected);
    assert.ok(!fs.readdirSync(cache).some((file) => file.includes(".part")));
    console.log("验收通过", target, mode, from.version, to.version, to.sha256, requests);
}

app.whenReady().then(run).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
