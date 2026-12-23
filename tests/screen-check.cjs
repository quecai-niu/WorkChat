// 只给离线测试页嵌入实验账号纹理，不写入凭据、会话令牌或服务器密钥。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");

const base = "https://127.0.0.1:18443";
const ca = fs.readFileSync(".local/lab.crt");
const cli = "/_matrix/client/v3";
const output = "dist/手机拍屏与肉眼盲测.html";

function request(endpoint, json, token) {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    return new Promise((resolve, reject) => {
        const req = https.request(base + endpoint, { ca, headers, method: json ? "POST" : "GET", timeout: 12000 }, (r) => {
            let raw = "";
            r.setEncoding("utf8");
            r.on("data", (data) => { raw += data; });
            r.on("end", () => {
                if (r.statusCode !== 200) return reject(new Error(endpoint + " HTTP " + r.statusCode));
                try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
            });
        });
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("请先启动本机服务")));
        req.end(json ? JSON.stringify(json) : undefined);
    });
}

async function run() {
    const users = JSON.parse(fs.readFileSync(".local/users.json"));
    const login = (user) => request(cli + "/login", { type: "m.login.password", user, password: users[user] });
    const bob = await login("bob");
    try {
        const mark = await request("/_synapse/client/company/mark?v=2", null, bob.access_token);
        assert.equal(mark.user_id, "@bob:lab.test");
        assert.match(mark.png, /^iVBOR[a-zA-Z0-9+/]+={0,2}$/);
        assert.equal(mark.tile_size, 352);
        const page = fs.readFileSync("tests/screen-check.html", "utf8")
            .replace("__TEST_TEXTURE__", mark.png).replace("__TEST_PERIOD__", String(mark.tile_size));
        assert.ok(!page.includes(bob.access_token) && !Object.values(users).some((val) => page.includes(val)));
        fs.mkdirSync("dist", { recursive: true });
        fs.writeFileSync(output, page);
    } finally {
        await request(cli + "/logout", {}, bob.access_token);
    }
    console.log("已生成", output);
    if (!process.argv.includes("--verify")) return;
    const { chromium } = require(require.resolve("@playwright/test", { paths: [path.resolve("element-web/apps/desktop")] }));
    const admin = await login("auditor");
    let browser;
    try {
        browser = await chromium.launch({ executablePath: process.env.CHAT_CHROMIUM, chromiumSandbox: true });
        const pg = await browser.newPage({ viewport: { width: 1450, height: 950 }, deviceScaleFactor: 1.5, offline: true });
        pg.setDefaultTimeout(5000);
        await pg.goto(require("node:url").pathToFileURL(path.resolve(output)).href);
        const click = (id) => pg.locator("#" + id).click();
        const identify = async (partial = false) => {
            const frame = pg.locator("#frame");
            const { x, y, width, height } = await frame.boundingBox();
            const image = partial ? await pg.screenshot({
                type: "jpeg", quality: 60, clip: { x: x + 65, y: y + 95, width: width - 220, height: height - 170 },
            }) : await frame.screenshot();
            const result = await request("/_synapse/client/company/archive",
                { operation: "identify", photo: image.toString("base64") }, admin.access_token);
            return result.user_id;
        };
        const size = await pg.locator("#signal").evaluate((el) => getComputedStyle(el).backgroundSize);
        assert.match(size, /^256px(?: auto)?$/);
        await pg.screenshot({ path: ".local/screen-test.png" });
        assert.equal(await identify(), "@bob:lab.test");
        assert.equal(await identify(true), "@bob:lab.test");
        await click("dark");
        assert.equal(await identify(), "@bob:lab.test");
        assert.equal(await identify(true), "@bob:lab.test");
        await click("blindTab");
        assert.ok(await pg.locator("#chooseA").isDisabled());
        for (let i = 0; i < 12; i++) {
            const a = await identify();
            await click("viewB");
            const b = await identify();
            assert.deepEqual([a, b].sort(), ["@bob:lab.test", null]);
            await click(a ? "chooseA" : "chooseB");
        }
        assert.equal(await pg.locator("#score").textContent(), "答对 12 / 12");
        await click("restart");
        assert.equal(await pg.locator("#score").textContent(), "");
        await click("cameraTab");
        assert.equal(await identify(), "@bob:lab.test");
        console.log("自动检查通过，覆盖断网、明暗、对照、计分和重置。未进行人工盲测。");
    } finally {
        await browser?.close();
        await request(cli + "/logout", {}, admin.access_token);
    }
}

run().catch((error) => { console.error(error.message); process.exitCode = 1; });
