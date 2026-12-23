// 正式包登录页验收。模拟登录方式查询并拦截浏览器跳转，不使用真实账号。
const fs = require("node:fs");
const path = require("node:path");
const { launch, expect } = require("./windows-app.cjs");

async function test() {
    const profile = fs.mkdtempSync(path.resolve(".local", "windows-login-"));
    const app = await launch("WorkChat", profile);
    try {
        await app.evaluate(({ shell }) => {
            globalThis.signIns = [];
            shell.openExternal = async (target) => {
                const url = new URL(target);
                const callback = new URL(url.searchParams.get("redirectUrl"));
                globalThis.testCallback = callback.toString();
                globalThis.signIns.push([url.origin, url.pathname, callback.protocol, callback.hostname,
                    callback.pathname, callback.searchParams.has("element-desktop-ssoid")]);
            };
        });
        const site = "https://sso-chat.example.org";
        let available = false;
        const exchanges = [];
        await app.context().route(/^https?:\/\//, (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== site) return route.abort();
            if (url.pathname === "/_matrix/client/v3/login" && route.request().method() === "POST") {
                const body = route.request().postDataJSON();
                exchanges.push([body.type, body.token === "local-test-token"]);
                return route.fulfill({ status: 403, json: { errcode: "M_FORBIDDEN", error: "End of test" } });
            }
            if (route.request().method() !== "GET") return route.abort();
            if (url.pathname === "/_matrix/client/versions") {
                return route.fulfill({ json: { versions: ["v1.12"], unstable_features: {} } });
            }
            if (url.pathname === "/_matrix/client/v3/login") {
                const flows = [{ type: "m.login.password" }];
                if (available) flows.push({ type: "m.login.sso", identity_providers: [{ id: "cas", name: "培训网站" }] });
                return route.fulfill({ json: { flows } });
            }
            return route.fulfill({ status: 404, json: {} });
        });

        const page = await app.firstWindow({ timeout: 20000 });
        const card = page.getByRole("main");
        const check = async (name, language) => {
            const button = card.getByRole("button", { name, exact: true });
            await expect(button).toBeEnabled({ timeout: 15000 });
            await expect(card.getByRole("button")).toHaveCount(1);
            await expect(card.locator("form, input, a")).toHaveCount(0);
            await expect(card).not.toContainText(/培训|独立账号|Training|sso-chat\.example/i);
            await expect(card.getByRole("option")).toHaveCount(2);
            await expect(card.getByRole("combobox")).toHaveValue(language);
            return button;
        };
        const retry = await check("重试", "zh-hans");
        available = true;
        await retry.click();
        await check("登录", "zh-hans");
        const code = "p".repeat(32);
        const open = (uri) => app.evaluate(({ app }, url) => {
            app.emit("second-instance", {}, [process.execPath, "--hidden", url], process.cwd());
        }, uri);
        await open("workchatlab://join/" + code);
        await expect(card).not.toContainText("登录后继续查看群邀请");
        await open("workchat://join/" + code);
        await expect(card).toContainText("登录后继续查看群邀请");
        await card.getByRole("combobox").selectOption("en");
        await check("Sign in", "en");
        await expect(card).toContainText("Sign in to view your group invitation");
        await card.getByRole("combobox").selectOption("zh-hans");
        const login = await check("登录", "zh-hans");
        expect(await app.evaluate(() => globalThis.signIns)).toEqual([]);
        await login.click({ noWaitAfter: true });
        await expect.poll(() => app.evaluate(() => globalThis.signIns)).toEqual([
            [site, "/_matrix/client/v3/login/sso/redirect/cas", "org.company.workchat:", "vector", "/webapp/", true],
        ]);
        await app.evaluate(({ app }) => {
            const callback = new URL(globalThis.testCallback);
            callback.searchParams.set("loginToken", "local-test-token");
            app.emit("second-instance", {}, [process.execPath, "--hidden", callback.toString()], process.cwd());
        });
        await expect.poll(() => exchanges, { timeout: 15000 }).toEqual([["m.login.token", true]]);
        expect(await app.evaluate(() => globalThis.testCallback.includes("p".repeat(32)))).toBe(false);
        await expect(card).toContainText("登录后继续查看群邀请", { timeout: 15000 });
        const delivered = await page.evaluate(() => new Promise((resolve) => {
            const off = window.electron.onGroupInvite((value) => {
                off();
                resolve(value);
            });
        }));
        expect(delivered).toBe(code);
        console.log("通过登录重试、中英文入口、正式版与实验版隔离、登录回跳换票及群邀请保留检查");
    } finally {
        await app.close();
    }
}

test().catch((error) => {
    console.error(error.message.slice(0, 720));
    process.exitCode = 1;
});
