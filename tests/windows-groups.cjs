// 在本机 HTTPS 站点验收两个隔离的已打包 Windows 窗口，绝不连接生产账号。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const { launch, expect } = require("./windows-app.cjs");

const origin = "https://127.0.0.1:18443";
const ca = fs.readFileSync(".local/lab.crt");
const users = JSON.parse(fs.readFileSync(".local/users.json", "utf8"));
const prefix = "/_matrix/client/v3";
const groups = "/_synapse/client/company/groups";
const profiles = fs.mkdtempSync(path.resolve(".local", "group-test-"));
const apps = [];
const sessions = [];
const pages = [];
const windows = new Map();

async function snapshot(page, name) {
    // 隐藏窗口要等新画面提交，否则 Electron 可能返回上一次绘制的页面。
    await windows.get(page).evaluate(async (win) => {
        await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
        win.webContents.invalidate();
    });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const png = await windows.get(page).evaluate(async (win) => {
        const image = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
        return image.toPNG().toString("base64");
    });
    fs.writeFileSync(path.join(profiles, name + ".png"), Buffer.from(png, "base64"));
}
const button = (page, name) => page.getByRole("button", { name, exact: true }).first();

async function post(endpoint, data, token) {
    return new Promise((resolve, reject) => {
        const headers = { "content-type": "application/json" };
        if (token) headers.authorization = "Bearer " + token;
        const request = https.request(origin + endpoint, { method: "POST", headers, ca, timeout: 15000 }, (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => { text += chunk; });
            res.on("end", () => {
                if (res.statusCode !== 200) return reject(new Error(endpoint + " HTTP " + res.statusCode));
                resolve(JSON.parse(text));
            });
        });
        request.on("error", reject);
        request.on("timeout", () => request.destroy(new Error("连接超时")));
        request.end(JSON.stringify(data));
    });
}

async function login(user, link) {
    const profile = path.join(profiles, user);
    fs.mkdirSync(profile);
    const app = await launch("WorkChatLab", profile, link ? [link] : []);
    apps.push(app);
    await app.context().route(/^https?:\/\//, (route) =>
        route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
    const page = await app.firstWindow();
    pages.push(page);
    const win = await app.browserWindow(page);
    windows.set(page, win);
    await win.evaluate((w) => {
        w.webContents.setBackgroundThrottling(false);
        w.setContentSize(1190, 810);
    });
    page.setDefaultTimeout(15000);
    await page.getByText("登录", { exact: true }).first().click();
    await page.locator("input[name=username]").fill(user);
    await page.locator("input[name=password]").fill(users[user]);
    const login = page.waitForResponse((r) => r.url().endsWith("/login") && r.request().method() === "POST" && r.status() === 200);
    await page.locator("input[name=password]").press("Enter");
    const token = (await (await login).json()).access_token;
    sessions.push(token);
    await button(page, "我已了解，进入聊天").click();
    if (!link) {
        await button(page, "稍后").click({ timeout: 1600 }).catch(() => {});
        await button(page, "确定").click({ timeout: 600 }).catch(() => {});
    }
    return { app, page, token };
}

async function open(instance, link) {
    const { exe, fixture, profile } = await instance.evaluate(({ app }) => ({
        exe: process.execPath, fixture: app.getAppPath(), profile: app.getPath("userData"),
    }));
    // 和 Windows 协议处理器一样启动第二个进程，验证运行中的窗口能收到邀请。
    const execFile = require("node:util").promisify(require("node:child_process").execFile);
    await execFile(exe, [fixture, "--profile-dir", profile, "--no-update", "--hidden", link], {
        windowsHide: true, timeout: 15000,
    });
}

async function testLanding(url, name, valid, groupNumber) {
    const { chromium } = require(require.resolve("@playwright/test", { paths: [path.resolve("element-web/apps/desktop")] }));
    const crypto = require("node:crypto");
    const cert = new crypto.X509Certificate(ca);
    const publicKey = cert.publicKey.export({ format: "der", type: "spki" });
    const pin = crypto.createHash("sha256").update(publicKey).digest("base64");
    const browser = await chromium.launch({
        executablePath: process.env.CHAT_CHROMIUM, chromiumSandbox: true,
        args: ["--ignore-certificate-errors-spki-list=" + pin],
    });
    try {
        const site = await browser.newPage({ viewport: { width: 1280, height: 830 } });
        const errors = [];
        site.on("pageerror", (err) => errors.push(err.message));
        await site.route(/^https?:\/\//, (route) =>
            route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
        // 只检查网页请求打开的目标，Windows 两个实际窗口在主用例中单独验证。
        await site.addInitScript(() => {
            window.launches = [];
            Object.defineProperty(navigator, "clipboard", { value: {
                writeText: async (text) => { window.copiedNumber = text; },
            } });
            document.addEventListener("click", (event) => {
                const a = event.target.closest("#open");
                if (a) {
                    event.preventDefault();
                    window.launches.push(a.href);
                }
            }, true);
        });
        const res = await site.goto(url);
        assert.equal(res.status(), 200);
        assert.match(res.headers()["referrer-policy"], /no-referrer/);
        assert.match(res.headers()["content-security-policy"], /frame-ancestors 'none'/);
        if (valid) {
            await expect(site.getByRole("heading", { name })).toBeVisible();
            await expect(site.getByText("需要审核", { exact: true })).toBeVisible();
            const scheme = "workchatlab://join/" + url.split("/").pop();
            assert.deepEqual(await site.evaluate(() => window.launches), []);
            await expect(site.locator("#number")).toHaveText(groupNumber);
            await site.getByRole("button", { name: "复制群号" }).click();
            assert.equal(await site.evaluate(() => window.copiedNumber), groupNumber);
            await site.getByRole("link", { name: "打开 WorkChat" }).click();
            assert.deepEqual(await site.evaluate(() => window.launches), [scheme]);
            await expect(site.locator("#hint")).toContainText("Ctrl + K");
            await site.screenshot({ path: path.join(profiles, "web.png"), fullPage: true });
            await site.setViewportSize({ width: 360, height: 770 });
            await site.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: "Android" }));
            await site.reload();
            await expect(site.getByRole("heading", { name })).toBeVisible();
            await expect(site.getByRole("button", { name: "复制邀请链接" })).toBeVisible();
            await expect(site.locator("#number")).toHaveText(groupNumber);
            assert.deepEqual(await site.evaluate(() => window.launches), []);
            assert.equal(await site.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            await site.screenshot({ path: path.join(profiles, "mobile.png"), fullPage: true });
        } else {
            await expect(site.getByRole("heading", { name: "邀请已失效" })).toBeVisible();
            assert.deepEqual(await site.evaluate(() => window.launches), []);
            assert.ok(!(await site.content()).includes(name));
        }
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
}

async function test() {
    console.log("本机群邀请验收", profiles);
    const { page, token } = await login("alice");
    const name = "设计评审 · " + Date.now().toString().slice(-6);
    const { room_id } = await post(prefix + "/createRoom", { preset: "private_chat", name }, token);
    await page.getByText(name, { exact: true }).first().click();
    const info = () => post(groups, { action: "info", room_id }, token);
    const groupNumber = (await info()).number;
    assert.match(groupNumber, /^[1-9][0-9]{8}$/);
    await expect(page.locator(".mx_GroupHeaderNumber")).toHaveText("群号 " + groupNumber);
    await button(page, "群邀请").click();
    await expect(button(page, "复制群号")).toBeVisible();
    await expect(page.getByRole("radio", { name: "需要审核" })).toBeChecked();
    await snapshot(page, "settings");
    await button(page, "生成链接与二维码").click();
    const url = await page.getByText(/^https:\/\/127\.0\.0\.1:18443\/join\/[a-zA-Z0-9_-]{32}$/).innerText();
    const code = url.split("/").pop();
    const link = "workchatlab://join/" + code;
    await expect(page.getByRole("img", { name: /二维码/ })).toBeVisible();
    await snapshot(page, "share");
    assert.equal((await post("/_synapse/client/company/invite-preview", { token: code })).name, name);
    console.log("通过群主入口、默认审核、真实链接和二维码生成");

    await testLanding(url, name, true, groupNumber);
    const guest = await login("bob", link);
    const ask = button(guest.page, "申请加入");
    await expect(ask).toBeVisible({ timeout: 18000 });
    const identity = guest.page.getByText(/^以 [1-9][0-9]{9} 的身份加入$/);
    await expect(identity).toBeVisible();
    const number = (await identity.innerText()).match(/\d{10}/)[0];
    assert.equal((await info()).requests.length, 0);
    await guest.page.keyboard.press("Escape");
    await expect(ask).toBeHidden();
    await open(guest.app, link);
    await expect(ask).toBeVisible();
    await guest.page.keyboard.press("Escape");
    await guest.page.keyboard.press("Control+k");
    const search = guest.page.locator(".mx_SpotlightDialog_searchBox input");
    const found = guest.page.locator("#mx_SpotlightDialog_groupNumber");
    await search.fill(url);
    await expect(found).toContainText(name);
    await search.fill(groupNumber);
    await expect(found).toContainText(name);
    await expect(found).toContainText(groupNumber);
    await snapshot(guest.page, "search");
    await search.press("Enter");
    await expect(ask).toBeVisible();
    assert.equal((await info()).requests.length, 0);
    console.log("通过群号显示、网页复制、邀请链接粘贴和按群号搜索，打开群资料未自动申请");
    await snapshot(guest.page, "apply");
    await ask.click();
    await expect(button(guest.page, "撤回申请")).toBeVisible();
    await button(page, "刷新").click();
    await expect(button(page, "通过")).toBeVisible();
    const entry = page.locator(".mx_GroupInvites_row").filter({ has: button(page, "通过") });
    await expect(entry).toContainText("bob · " + number);
    await snapshot(page, "approve");
    await button(page, "通过").click();
    await expect(page.getByText("已通过申请，对方已加入群聊。")).toBeVisible();
    await button(guest.page, "刷新").click();
    await button(guest.page, "打开群聊").click();
    await expect(button(guest.page, "群邀请")).toBeVisible();
    await button(guest.page, "群邀请").click();
    await expect(guest.page.getByText(url, { exact: true })).toBeVisible();
    await expect(button(guest.page, "入群设置")).toHaveCount(0);
    console.log("通过登录前唤起、本人确认、审批入群、普通成员可分享但不能改设置");
    await guest.page.keyboard.press("Escape");
    await button(page, "入群设置").click();
    await page.getByRole("radio", { name: "直接加入" }).check();
    await page.getByRole("spinbutton").fill("1");
    await button(page, "更换链接").click();
    await expect(page.getByText(url, { exact: true })).toHaveCount(0);
    await expect(button(page, "作废链接")).toBeVisible();
    await testLanding(url, name, false);
    await open(guest.app, link);
    await expect(guest.page.getByText(/这条邀请已失效/)).toBeVisible();
    await guest.page.keyboard.press("Escape");
    const fresh = (await info()).token;
    assert.notEqual(fresh, code);
    await button(page, "作废链接").click();
    await button(page, "作废链接").click();
    await expect(page.getByText(/当前没有可用/)).toBeVisible();
    assert.equal((await info()).token, null);
    assert.equal((await info()).number, groupNumber);
    console.log("通过切换模式、运行中再次唤起、旧链接失效和主动撤销");
}

test().catch(async (error) => {
    console.error(error.message.slice(0, 720));
    for (const [i, page] of pages.entries()) {
        await snapshot(page, "failure-" + i).catch(() => {});
    }
    process.exitCode = 1;
}).finally(async () => {
    await Promise.allSettled(apps.map((app) => app.close()));
    await Promise.allSettled(sessions.map((token) => post(prefix + "/logout", {}, token)));
});
