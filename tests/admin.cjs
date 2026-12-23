// 只运行于 WorkChatLab 实验环境，使用独立浏览器配置和绑定到实验服务器的证书。
const { strict: assert } = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(require.resolve("@playwright/test", { paths: [path.resolve("element-web/apps/desktop")] }));

async function run() {
    const cert = new crypto.X509Certificate(fs.readFileSync(".local/lab.crt"));
    const publicKey = cert.publicKey.export({ format: "der", type: "spki" });
    const pin = crypto.createHash("sha256").update(publicKey).digest("base64");
    const browser = await chromium.launch({
        executablePath: process.env.CHAT_CHROMIUM,
        chromiumSandbox: true,
        args: ["--ignore-certificate-errors-spki-list=" + pin],
    });
    const users = JSON.parse(fs.readFileSync(".local/users.json", "utf8"));
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(10000);
    const find = (id) => page.locator("#" + id);
    async function login(name) {
        await find("username").fill(name);
        await find("password").fill(users[name]);
        await find("signin").locator("button").click();
    }
    try {
        await page.goto("https://127.0.0.1:18443/admin/");
        await login("alice");
        await find("status").getByText("仅限指定的归档管理员").waitFor();
        assert.equal(await find("work").isVisible(), false);
        // 模拟打开管理台后才注册的成员。下一次查到该成员时应自动补齐号码。
        await page.evaluate(() => {
            const fetch = window.fetch;
            window.fetch = async (url, init) => {
                const response = await fetch(url, init);
                if (url !== "/_synapse/client/company/archive") return response;
                window.fetch = fetch;
                const directory = await response.json();
                window.testBobNumber = directory.people["@bob:lab.test"].username;
                delete directory.people["@bob:lab.test"];
                return Response.json(directory);
            };
        });
        await login("auditor");
        await find("rows").locator("article").first().waitFor();
        await page.locator('[data-view="updates"]').click();
        await find("updateVersion").filter({ hasText: /未发布|^v\d+\./ }).waitFor();
        assert.equal(await find("records").isVisible(), false);
        if (await find("updatePolicy").isVisible()) {
            assert.match(await find("updateDownload").getAttribute("href"), /^\/updates\/windows\/WorkChat-\d+\.\d+\.\d+-x64\.exe$/);
            assert.equal(await find("updatePolicy").locator("button").isDisabled(), true);
            const automatic = find("updatePolicy").locator('input[value="auto"]');
            const required = find("updatePolicy").locator('input[value="force"]');
            const save = find("updatePolicy").locator("button");
            if (await automatic.isChecked()) {
                const status = async () => page.evaluate(async () => {
                    const policy = await fetch("/_synapse/client/company/windows").then((r) => r.json());
                    const response = await fetch("/_matrix/client/v3/account/whoami");
                    return [policy.minimum, response.status];
                });
                const version = (await find("updateVersion").innerText()).slice(1);
                assert.deepEqual(await status(), [null, 401]);
                await required.check();
                page.once("dialog", (dialog) => dialog.accept());
                try {
                    await save.click();
                    await find("updateSummary").getByText(/当前最低可用版本/).waitFor();
                    assert.deepEqual(await status(), [version, 403]);
                } finally {
                    await automatic.check();
                    await save.click();
                    await find("updateSummary").getByText(/当前为普通更新/).waitFor();
                }
                assert.deepEqual(await status(), [null, 401]);
                console.log("通过实验后台开启、拦截无版本客户端、撤销并恢复普通更新");
            }
        }
        await page.locator('[data-view="messages"]').click();
        await find("rows").locator("article").first().waitFor();
        assert.equal(await find("cleared").count(), 0);
        assert.match(await find("scope").textContent(), /仅显示未清空、未到期的消息/);
        const bobNumber = await page.evaluate(() => window.testBobNumber);
        assert.match(bobNumber, /^[1-9][0-9]{9}$/);
        const bobLabel = "bob：" + bobNumber;
        await find("account").fill(bobNumber);
        await find("filters").locator("button[type=submit]").click();
        await find("rows").locator("article").first().getByText(bobLabel, { exact: true }).waitFor();
        assert.equal(await find("rows").getByText("已清除").count(), 0);
        const accounts = await find("rows").locator("strong").allTextContents();
        assert.ok(accounts.length && accounts.every((a) => a === bobLabel));
        assert.equal(await find("people").locator("option").filter({ hasText: /^bob：/ }).getAttribute("value"), bobNumber);
        await page.screenshot({ path: ".local/archive.png" });
        const [download] = await Promise.all([
            page.waitForEvent("download"), page.locator("#rows .download").first().click(),
        ]);
        assert.ok(fs.statSync(await download.path()).size > 0);
        await page.locator('[data-view="actions"]').click();
        await find("rows").getByText("内置截图已保存").first().waitFor();
        await find("rows").getByText("疑似外部截图").first().waitFor();
        await page.locator('[data-view="identify"]').click();
        await find("photo").setInputFiles("dist/拍屏实测样张.png");
        await find("preview").waitFor();
        assert.equal(await find("recognize").isEnabled(), true);
        await find("recognize").click();
        await find("result").getByText(bobLabel).waitFor();
        await page.screenshot({ path: ".local/identify.png" });
        if (process.env.CHAT_LAB_SPACING) {
            await find("photo").setInputFiles(process.env.CHAT_LAB_SPACING);
            await find("recognize").click();
            await find("result").getByText(/^alice：[1-9][0-9]{9}$/).waitFor();
            await find("result").getByText(/已核对 .* 个不同的字距位置/).waitFor();
        }
        if (process.env.CHAT_LAB_BUBBLE) {
            await find("photo").setInputFiles(process.env.CHAT_LAB_BUBBLE);
            await find("recognize").click();
            await find("result").getByText(/^alice：[1-9][0-9]{9}$/).waitFor();
            await find("result").getByText("已匹配聊天背景或气泡中的局部纹理").waitFor();
        }
        await page.locator('[data-view="textMark"]').click();
        await find("copiedText").fill("普通消息");
        await find("checkText").click();
        await find("textResult").getByText(/没有足够/).waitFor();
        const parts = await page.evaluate(async (password) => {
            const session = await fetch("/_matrix/client/v3/login", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ type: "m.login.password", user: "bob", password }),
            }).then((r) => r.json());
            const headers = { Authorization: "Bearer " + session.access_token };
            try {
                const mark = await fetch("/_synapse/client/company/mark?v=2", { headers }).then((r) => r.json());
                return mark.text_mark;
            } finally {
                await fetch("/_matrix/client/v3/logout", { headers, method: "POST", body: "{}" });
            }
        }, users.bob);
        const sent = page.waitForRequest((r) => r.url().endsWith("/archive") && r.method() === "POST");
        await find("copiedText").fill("正文只在本地" + parts.join("测试"));
        await find("checkText").click();
        assert.deepEqual((await sent).postDataJSON(), { operation: "identify_text", parts });
        await find("textResult").getByText(bobLabel).waitFor();
        await find("logout").click();
        assert.equal(await find("copiedText").inputValue(), "");
        assert.equal(await find("work").isVisible(), false);
        assert.equal(await find("rows").innerText(), "");
        assert.equal(await page.evaluate(() => localStorage.length), 0);
        assert.deepEqual(errors, []);
        console.log("通过本机 HTTPS、普通成员拒绝、归档筛选、附件、截图分类、自动拍屏识别、文字核对和退出清理。");
    } catch (error) {
        await page.screenshot({ path: ".local/admin-failure.png" });
        console.error("页面错误", errors, await find("status").textContent());
        throw error;
    } finally {
        await browser.close();
    }
}

run().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
});
