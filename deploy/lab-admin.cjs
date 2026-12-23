// 专供本地测试。正式站点的管理员直接使用浏览器和受信任的域名证书。
const { app, BrowserWindow, session } = require("electron");
const { X509Certificate } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const origin = "https://127.0.0.1:18443";
const local = path.resolve(__dirname, "..", ".local");
const pin = new X509Certificate(fs.readFileSync(path.join(local, "lab.crt")));
app.setPath("userData", path.join(local, "admin-profile"));
app.enableSandbox();

app.whenReady().then(async () => {
    const isolated = session.fromPartition("lab-admin", { cache: false });
    isolated.setCertificateVerifyProc(({ hostname, certificate }, done) => {
        let valid = false;
        try {
            const cert = new X509Certificate(certificate.data);
            valid = hostname === "127.0.0.1" && cert.fingerprint256 === pin.fingerprint256
                && cert.checkIP(hostname) === hostname && cert.verify(cert.publicKey)
                && Date.parse(cert.validFrom) <= Date.now() && Date.now() <= Date.parse(cert.validTo);
        } catch { /* 无法解析时拒绝连接 */ }
        done(valid ? 0 : -2);
    });
    isolated.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    isolated.webRequest.onBeforeRequest(({ url }, reply) => {
        reply({ cancel: !(url.startsWith(origin + "/") || url.startsWith("blob:" + origin + "/")) });
    });
    const win = new BrowserWindow({
        width: 1280, height: 850, minWidth: 840, minHeight: 630, autoHideMenuBar: true,
        show: false, webPreferences: { session: isolated, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    if (!process.argv.includes("--hidden")) win.once("ready-to-show", () => win.show());
    await win.loadURL(origin + "/admin/");
}).catch(() => app.exit(1));
app.on("window-all-closed", () => app.quit());
