// 隔离 Windows 验收会话。保留正式安装的登录回跳协议，禁止测试打开系统浏览器。
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const desktop = path.resolve("element-web/apps/desktop");
const { _electron, expect } = require(require.resolve("@playwright/test", { paths: [desktop] }));
const asar = require(require.resolve("@electron/asar", { paths: [desktop] }));

async function launch(name, profile, extraArgs = []) {
    const archive = path.resolve("dist", name, "win-unpacked/resources/app.asar");
    const { version, main } = JSON.parse(asar.extractFile(archive, "package.json"));
    const fixture = path.join(profile, "fixture");
    fs.mkdirSync(fixture);
    fs.writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "workchat-test", version, main: "start.mjs" }));
    fs.writeFileSync(path.join(fixture, "start.mjs"), `
        import { app, shell } from "electron";
        app.setPath("userData", ${JSON.stringify(profile)});
        app.setAsDefaultProtocolClient = () => false;
        shell.openExternal = async () => {};
        await import(${JSON.stringify(pathToFileURL(path.join(archive, main)).href)});
    `);
    return _electron.launch({
        args: [fixture, "--profile-dir", profile, "--no-update", "--hidden", ...extraArgs],
        executablePath: require(require.resolve("electron", { paths: [desktop] })),
        cwd: desktop, timeout: 20000,
    });
}

module.exports = { launch, expect };
