// Windows 本机验收。只连接回环实验地址，在独立配置目录里使用已打包的界面和桌面代码。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const { randomUUID } = require("node:crypto");
const { launch, expect } = require("./windows-app.cjs");

const base = "https://127.0.0.1:18443";
const mx = "/_matrix/client/v3";
const company = "/_synapse/client/company";
const ca = fs.readFileSync(".local/lab.crt");
const users = JSON.parse(fs.readFileSync(".local/users.json", "utf8"));
const profile = fs.mkdtempSync(path.resolve(".local", "windows-test-"));
const saved = path.join(profile, "local.png");
const tokens = new Map();

async function api(user, endpoint, data, method = "POST") {
    const headers = { "content-type": Buffer.isBuffer(data)
        ? (endpoint.endsWith(".txt") ? "text/plain" : "image/png") : "application/json" };
    if (tokens.has(user)) headers.Authorization = "Bearer " + tokens.get(user);
    return new Promise((resolve, reject) => {
        const request = https.request(base + endpoint, { ca, headers, method, timeout: 15000 }, (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => { body += chunk; });
            response.on("end", () => {
                if (response.statusCode !== 200) return reject(new Error(endpoint + " HTTP " + response.statusCode));
                try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
            });
        });
        request.on("error", reject);
        request.on("timeout", () => request.destroy(new Error("请求超时")));
        request.end(Buffer.isBuffer(data) ? data : data && JSON.stringify(data));
    });
}

async function prepare() {
    for (const user of ["alice", "bob", "carol", "auditor"]) {
        const session = await api(user, mx + "/login", { type: "m.login.password", user, password: users[user] });
        assert.equal(session.user_id, "@" + user + ":lab.test");
        tokens.set(user, session.access_token);
    }
    const title = "验收" + Date.now();
    const { room_id } = await api("alice", mx + "/createRoom", {
        preset: "private_chat", name: title, invite: ["@bob:lab.test", "@carol:lab.test"],
    });
    await api("bob", mx + "/rooms/" + room_id + "/join", {});
    await api("carol", mx + "/rooms/" + room_id + "/join", {});
    return { title, room_id };
}

// 仅手动验收时短暂显示并最小化测试窗口，保留 Windows 原生托盘和任务栏调用。
async function testAttention(app, win, receive) {
    await win.evaluate((window) => window.show());
    await expect.poll(() => win.evaluate((window) => window.isVisible())).toBe(true);
    await win.evaluate((window) => window.minimize());
    await expect.poll(() => win.evaluate((window) => window.isMinimized())).toBe(true);
    await app.evaluate(({ app, Tray, BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        const setImage = Tray.prototype.setImage;
        const flashFrame = window.flashFrame;
        const events = [];
        Tray.prototype.setImage = function (image) {
            const result = setImage.call(this, image);
            const visible = image.toBitmap().some((byte, index) => index % 4 === 3 && byte > 0);
            events.push([visible ? "logo" : "blank", Date.now()]);
            return result;
        };
        window.flashFrame = function (enabled) {
            const result = flashFrame.call(this, enabled);
            events.push([enabled ? "start" : "stop", Date.now()]);
            return result;
        };
        app.attentionTest = { events, restore() {
            Tray.prototype.setImage = setImage;
            window.flashFrame = flashFrame;
        } };
    });
    const read = () => app.evaluate(({ app }) => app.attentionTest.events);
    try {
        await receive();
        // 保持窗口最小化，读取前台消息会提前恢复窗口。
        await expect.poll(async () => (await read()).length, { timeout: 10000 }).toBeGreaterThanOrEqual(7);
        const events = await read();
        assert.deepEqual(events.slice(0, 7).map(([kind]) => kind),
            ["start", "blank", "logo", "blank", "logo", "blank", "logo"]);
        assert.equal(await win.evaluate((window) => window.isMinimized()), true);
        await win.evaluate((window) => {
            window.restore();
            window.show();
            window.focus();
        });
        await expect.poll(async () => (await read()).slice(-2).map(([kind]) => kind)).toEqual(["stop", "logo"]);
        const stopped = await read();
        await new Promise((resolve) => setTimeout(resolve, 1250));
        assert.deepEqual(await read(), stopped);
        console.log("通过后台来信、任务栏闪烁、托盘交替及恢复窗口后停止",
            stopped.map(([kind, time]) => kind + "@" + (time - events[0][1]) + "ms").join(" "));
    } finally {
        await app.evaluate(({ app }) => app.attentionTest.restore());
        await win.evaluate((window) => window.hide());
    }
}

async function test() {
    const { title, room_id } = await prepare();
    const sent = new Map();
    const send = async (body, user = "alice") => {
        const result = await api(user, mx + "/rooms/" + room_id + "/send/m.room.message/" + randomUUID(),
            { body, msgtype: "m.text" }, "PUT");
        sent.set(body, result.event_id);
        return result;
    };
    const change = (action, lifetime_ms) => api("alice", company + "/history", { action, lifetime_ms, room_id });
    const archive = (operation, data) => api("auditor", company + "/archive", { operation, ...data });
    const { people } = await archive("directory");
    const label = (name) => name + "：" + people["@" + name + ":lab.test"].username;
    const app = await launch("WorkChatLab", profile);
    let page;
    try {
        const context = app.context();
        await context.route(/^https?:\/\//, (route) =>
            route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
        page = await app.firstWindow({ timeout: 15000 });
        const win = await app.browserWindow(page);
        await win.evaluate((window) => {
            window.webContents.setBackgroundThrottling(false);
            window.setContentSize(1200, 785);
        });
        page.setDefaultTimeout(12500);
        const button = (name) => page.getByRole("button", { name, exact: true }).first();
        const bubble = (id) => page.locator('[data-event-id="' + id + '"] .mx_ManagedMessage').first();
        const message = (value) => sent.has(value) ? bubble(sent.get(value)) : page.getByText(value, { exact: true });
        const hidden = (value) => expect(message(value)).toHaveCount(0, { timeout: 12000 });
        const mark = page.getByTestId("screen-mark");
        const switchLanguage = async (label, language, menu) => {
            await button(label).click();
            const options = page.locator("#mx_LanguageDropdown_listbox [role=option]");
            await expect(options).toHaveCount(2);
            await page.locator("#mx_LanguageDropdown__" + language).click();
            await expect(page.locator("html")).toHaveAttribute("lang", language);
            await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items[0].label)).toBe(menu);
        };
        const acknowledge = button("我已了解，进入聊天");
        const login = async (name, confirmed = false) => {
            if (!(await page.locator("input[name=username]").isVisible())) {
                await message("登录").first().waitFor();
                await expect(page.locator('a[href="#/register"]')).toBeHidden();
                await message("登录").first().click();
            }
            if (name === "bob") {
                await switchLanguage("语言下拉菜单", "en", "File");
                await switchLanguage("Language Dropdown", "zh-hans", "文件");
                console.log("通过中英文双向切换、语言选项数量及桌面菜单检查");
            }
            await page.locator("input[name=username]").fill(name);
            await expect(message("创建账户")).toBeHidden();
            await page.locator("input[name=password]").fill(users[name]);
            const signedIn = page.waitForResponse((r) => r.request().method() === "POST"
                && r.url().includes("/login") && r.status() === 200);
            await page.locator("input[name=password]").press("Enter");
            tokens.set("window", (await (await signedIn).json()).access_token);
            await mark.waitFor();
            if (confirmed) {
                await page.locator(".mx_RoomListItemView").first().waitFor();
                await expect(acknowledge).toHaveCount(0);
            } else {
                await acknowledge.click();
            }
        };
        const logout = async () => {
            await page.evaluate(() => window.mxDispatcher.dispatch({ action: "logout" }));
            await mark.waitFor({ state: "detached" });
            tokens.delete("window");
        };
        const recognize = async (name) => {
            const photo = await win.evaluate(async (window) => {
                const snap = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
                return snap.toPNG().toString("base64");
            });
            const match = await archive("identify", { photo });
            assert.equal(match.user_id, "@" + name + ":lab.test");
        };
        await login("bob");
        await button("稍后").click({ timeout: 2000 }).catch(() => {});
        await button("确定").click({ timeout: 1000 }).catch(() => {});
        // 在隔离配置中模拟旧版已打开所有预览。截取发给系统的参数，避免真弹出通知。
        const enabled = await page.evaluate(async () => {
            window.testPopups = [];
            window.Notification = class {
                static permission = "granted";
                constructor(title, options) { window.testPopups.push({ title, body: options.body }); }
                close() {}
            };
            const keys = ["notificationsEnabled", "notificationBodyEnabled", "RoomList.showMessagePreview"];
            for (const key of keys) await window.mxSettingsStore.setValue(key, null, "device", true);
            return keys.map((key) => window.mxSettingsStore.getValue(key));
        });
        assert.deepEqual(enabled, [true, true, true]);
        const tile = page.locator(".mx_RoomListItemView").filter({ hasText: title }).first();
        await expect(tile).toBeVisible();
        const secret = "通知正文" + randomUUID();
        const notice = await send(secret);
        const popups = () => page.evaluate((name) => window.testPopups.filter((p) => p.title.includes(name)), title);
        await expect.poll(async () => (await popups()).length, { timeout: 13000 }).toBeGreaterThan(0);
        assert.ok((await popups()).every((p) => p.body === "" && !p.title.includes(secret)));
        await expect(tile).not.toContainText(secret);
        await expect(tile).not.toContainText("请使用最新版 WorkChat 点击查看");
        await page.evaluate(() => window.mxSettingsStore.setValue("notificationsEnabled", null, "device", false));
        await message(title).first().click();
        await button("聊天记录").waitFor();
        await expect(bubble(notice.event_id).locator(".mx_ManagedMessage_mask")).toBeVisible();
        const receipt = await api("bob", company + "/history", { action: "readers", room_id, event_ids: [notice.event_id] });
        assert.deepEqual(receipt.readers[notice.event_id], []);
        await change("clear");
        console.log("通过旧版已开启预览时的通知正文、会话列表与未读检查");
        const reminder = page.getByRole("note").filter({ hasText: "请勿截图、拍照或分享聊天内容。" });
        await expect(reminder).toBeVisible();
        await button("确定").click({ timeout: 1200 }).catch(() => {});
        await expect(page.getByLabel("发送消息", { exact: true })).toBeVisible();
        const overlay = await page.getByTestId("screen-mark").evaluate((img) =>
            img.naturalWidth && img.width === innerWidth && img.height === innerHeight);
        assert.equal(overlay, true);
        console.log("通过 HTTPS 登录、账号纹理覆盖与进入群聊");

        const bringForward = async () => {
            await win.evaluate((window) => {
                window.show();
                window.focus();
                window.webContents.focus();
            });
            await page.waitForFunction(() => document.hasFocus() && !document.hidden, undefined, { timeout: 4000 });
        };
        const reveal = async (item) => {
            const mask = item.locator(".mx_ManagedMessage_mask");
            await mask.hover();
            await expect(mask.locator(".mx_ManagedMessage_hint")).toBeVisible();
            await expect(item.locator(".mx_ManagedMessage_body")).toHaveCount(0);
            await mask.click();
            await expect(item.locator(".mx_ManagedMessage_body")).toBeVisible();
        };
        const inspectText = async (item, user) => {
            const contents = await item.locator(".mx_EventTile_body").first().evaluate((node) => {
                const range = document.createRange();
                range.selectNodeContents(node);
                const selected = window.getSelection();
                selected.removeAllRanges();
                selected.addRange(range);
                const data = new DataTransfer();
                node.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
                selected.removeAllRanges();
                return [node.textContent, data.getData("text/plain")];
            });
            for (const text of contents) {
                const parts = text.match(/\u2063\u2063[\u2060\u2061\u2062\u2064]{11}\u2063/gu);
                // 富文本和表情分成多个节点，每段可以包含一份完整标记。
                const length = Array.from(new Intl.Segmenter("zh").segment(text.replace(/[\u2060-\u2064]/gu, ""))).length;
                assert.ok(parts?.length >= 4 * Math.ceil(length / 48));
                assert.equal(parts.length % 4, 0);
                assert.equal(new Set(parts).size, 4);
                const result = await archive("identify_text", { parts: [...new Set(parts)] });
                assert.equal(result.user_id, "@" + user + ":lab.test");
            }
            return contents[0];
        };
        await bringForward();
        const composer = page.getByRole("textbox", { name: "发送消息", exact: true });
        const picker = page.locator("#mx_Autocomplete.mx_Autocomplete_groupMembers");
        const members = picker.locator(".mx_Autocomplete_Completion");
        await composer.click();
        await page.keyboard.type("@");
        await expect(members).toHaveCount(2);
        await expect(picker).not.toContainText("bob");
        await expect(picker).not.toContainText(":lab.test");
        await expect(members.first()).toHaveAttribute("aria-selected", "true");
        await page.screenshot({ path: path.join(profile, "mentions.png") });
        await page.keyboard.press("ArrowDown");
        await expect(members.nth(1)).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Escape");
        await expect(picker).toBeHidden();
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Backspace");
        await page.keyboard.insertText("收到");
        await page.keyboard.type("@");
        await members.filter({ hasText: "alice" }).click();
        await expect(composer).toContainText("@alice");
        await page.keyboard.type("@" + people["@carol:lab.test"].username);
        await expect(members).toHaveCount(1);
        await expect(members).toContainText("carol");
        await page.keyboard.press("Enter");
        await expect(picker).toBeHidden();
        await expect(composer).toContainText("@carol");
        await page.keyboard.insertText("确认时间");
        const sending = page.waitForResponse((r) => r.request().method() === "PUT"
            && r.url().includes("/send/m.room.message/") && r.status() === 200);
        await page.keyboard.press("Enter");
        const response = await sending;
        const outgoing = response.request().postDataJSON();
        const { event_id: mentionId } = await response.json();
        assert.match(outgoing.body, /收到@alice\s+@carol\s+确认时间/u);
        assert.deepEqual([...outgoing["m.mentions"].user_ids].sort(), ["@alice:lab.test", "@carol:lab.test"]);
        assert.notEqual(outgoing["m.mentions"].room, true);
        const received = await api("alice", mx + "/rooms/" + room_id + "/event/" + mentionId, undefined, "GET");
        assert.equal(received.content["com.company.covered"], true);
        assert.deepEqual(received.content["m.mentions"], outgoing["m.mentions"]);
        const unopened = await api("alice", company + "/history", { action: "readers", room_id, event_ids: [mentionId] });
        assert.deepEqual(unopened.readers[mentionId], []);
        await change("clear");
        console.log("通过群聊 @ 选人、方向键和取消、数字账号筛选、多人定向提醒及正文遮罩检查");

        const initial = "到期测试" + title;
        await send(initial);
        await message(initial).first().waitFor();
        await button("聊天记录").click();
        await page.getByLabel("时间单位", { exact: true }).selectOption("1000");
        await page.getByLabel("保留时长", { exact: true }).fill("4");
        await button("对全员生效").click();
        await hidden(initial);
        await change("timer", null);
        const before = "手动清空" + title;
        await send(before);
        await message(before).first().waitFor();
        await button("聊天记录").click();
        await button("为所有人清空").click();
        await expect(message("确定为所有人清空「" + title + "」的全部消息吗？成员无法撤销。")).toBeVisible();
        await button("为所有人清空").click();
        await hidden(before);
        console.log("通过共享计时、关闭计时与手动全员清空");

        const prior = "离线前" + title;
        const after = "恢复后" + title;
        await send(prior);
        await message(prior).first().waitFor();
        await context.setOffline(true);
        await page.waitForFunction(() => !navigator.onLine, undefined, { timeout: 5000 });
        await change("clear");
        await send(after);
        await context.setOffline(false);
        await message(after).first().waitFor({ timeout: 35000 });
        for (const text of [initial, before, prior]) await hidden(text);
        const result = await archive("messages", { room_id, cleared_only: true, account: "@alice:lab.test" });
        assert.deepEqual(result.items, []);
        const active = await archive("messages", { room_id, account: "@alice:lab.test" });
        assert.deepEqual(active.items.map((i) => i.content.body), [after]);
        console.log("通过断线、另一人清空、重连、新消息和管理员仅能查询保留内容");

        const shot = button("保存当前聊天窗口截图");
        const queue = () => page.evaluate(() =>
            JSON.parse(localStorage.getItem("company.capture.v1.@bob:lab.test") || "[]").length);
        await win.evaluate((window) => window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
            .then(() => window.webContents.invalidate()));
        await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true }); });
        await shot.click();
        await expect(shot).toBeEnabled();
        assert.equal(await queue(), 0);
        assert.ok(!fs.existsSync(saved));
        const capture = "**/_synapse/client/company/capture";
        let attempts = 0;
        await page.route(capture, (route) => {
            attempts++;
            return route.fulfill({ status: 503, contentType: "application/json",
                headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" });
        });
        await app.evaluate(({ dialog }, filePath) => {
            dialog.showSaveDialog = async () => ({ canceled: false, filePath });
        }, saved);
        await shot.click();
        await expect.poll(queue).toBe(1);
        await expect.poll(() => attempts).toBeGreaterThan(0);
        assert.ok(fs.statSync(saved).size > 1000);
        await page.unroute(capture);
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await expect.poll(queue, { timeout: 35000 }).toBe(0);
        const reports = await archive("actions", { account: "@bob:lab.test", room_id });
        assert.equal(reports.items.filter((item) => item.kind === "capture_saved").length, 1);
        const match = await archive("identify", { photo: fs.readFileSync(saved, "base64") });
        assert.equal(match.user_id, "@bob:lab.test");
        console.log("通过取消、成功写入、断网补报、去重，截图支持区域", match.supporting_regions);
        await page.reload();
        await message(after).first().waitFor({ timeout: 18000 });
        await expect(acknowledge).toHaveCount(0);
        await expect(reminder).toBeVisible();
        for (const text of [initial, before, prior]) await hidden(text);
        console.log("通过重新加载后历史不恢复");

        const png = await app.evaluate(({ nativeImage }) => {
            // 上方加入细节，使实际文件超过 1 MiB，确保高分屏也先取缩略图。
            const pixels = Buffer.alloc(2093 * 1283 * 4, 255);
            let seed = 49;
            for (let i = 0; i < pixels.length; i += 4) {
                seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
                const noise = i < pixels.length / 5;
                pixels[i] = noise ? seed >>> 24 : 140;
                pixels[i + 1] = noise ? seed >>> 16 : 176;
                pixels[i + 2] = noise ? seed >>> 8 : 40;
            }
            return nativeImage.createFromBitmap(pixels, { width: 2093, height: 1283 }).toPNG().toString("base64");
        });
        const image = Buffer.from(png, "base64");
        assert.ok(image.length > 1024 * 1024);
        const { content_uri } = await api("alice", "/_matrix/media/v3/upload?filename=preview.png", image);
        const imageEvent = await api("alice", mx + "/rooms/" + room_id + "/send/m.room.message/" + randomUUID(), {
            body: "随图说明", filename: "preview.png", msgtype: "m.image", url: content_uri,
            info: { w: 2093, h: 1283, size: image.length, mimetype: "image/png", "org.matrix.msc4230.is_animated": false },
        }, "PUT");
        await button("稍后").click({ timeout: 1500 }).catch(() => {});
        await button("确定").click({ timeout: 1000 }).catch(() => {});
        const imageBubble = bubble(imageEvent.event_id);
        await expect(imageBubble.locator(".mx_ManagedMessage_mask")).toBeVisible();
        await expect(imageBubble.locator('img[alt="preview.png"]').last()).toBeHidden();
        await bringForward();
        const imageRequest = "**/_synapse/client/company/history";
        const readImage = async () => (await api("alice", company + "/history", {
            room_id, action: "readers", event_ids: [imageEvent.event_id],
        })).readers[imageEvent.event_id];
        const blockImage = (route) => route.request().postDataJSON()?.action === "image"
            ? route.abort("failed") : route.continue();
        await page.route(imageRequest, blockImage);
        await imageBubble.locator(".mx_ManagedMessage_mask").click();
        await expect(imageBubble.getByText("加载失败，点击重试")).toBeVisible();
        assert.deepEqual(await readImage(), []);
        await page.unroute(imageRequest, blockImage);
        await imageBubble.locator(".mx_ManagedMessage_mask").click();
        const thumbnail = imageBubble.locator('img[alt="preview.png"]').last();
        await thumbnail.evaluate((img) => img.decode());
        const caption = () => imageBubble.evaluate((el) => el.textContent.replace(/[\u2060-\u2064]/gu, ""));
        assert.ok((await caption()).includes("随图说明"));
        assert.ok(await thumbnail.evaluate((img) => img.naturalWidth === 2093));
        assert.deepEqual(await readImage(), ["@bob:lab.test"]);
        await thumbnail.click();
        const preview = page.locator(".mx_ImageView");
        const showsGreen = () => win.evaluate(async (window) => {
            const [width, height] = window.getContentSize();
            const rect = { x: Math.floor(width / 2), y: Math.floor(height / 2), width: 4, height: 4 };
            const [blue, green, red] = (await window.webContents.capturePage(rect)).toBitmap();
            return Math.abs(blue - 140) < 20 && Math.abs(green - 176) < 20 && Math.abs(red - 40) < 20;
        });
        await expect(preview.locator(".mx_ImageView_image")).toHaveJSProperty("naturalWidth", 2093);
        await expect.poll(showsGreen).toBe(true);
        await recognize("bob");
        await expect(preview).toHaveCount(0, { timeout: 7000 });
        await expect(imageBubble.locator(".mx_ManagedMessage_expired")).toHaveText("消息已销毁");
        await expect(imageBubble.locator("img")).toHaveCount(0);
        assert.ok(!(await caption()).includes("随图说明"));
        await change("clear");
        console.log("通过图片断网未读、重试解码后计时、放大原图、预览识别和个人到期自动关窗");

        const payload = Buffer.from("WorkChat attachment");
        const attachment = await api("alice", "/_matrix/media/v3/upload?filename=test.txt", payload);
        const { event_id: fileId } = await api("alice", mx + "/rooms/" + room_id + "/send/m.room.message/" + randomUUID(), {
            body: "test.txt", msgtype: "m.file", url: attachment.content_uri, info: { mimetype: "text/plain", size: payload.length },
        }, "PUT");
        const file = bubble(fileId);
        await expect(file.locator(".mx_ManagedMessage_mask")).toBeVisible();
        await expect(file).not.toContainText("test.txt");
        await reveal(file);
        await expect(file).toContainText("test.txt");
        await expect(file.locator(".mx_ManagedMessage_expired")).toBeVisible({ timeout: 7000 });
        await expect(file).not.toContainText("test.txt");
        await change("clear");
        console.log("通过文件名点击前遮挡和五秒后移除");

        const timeline = page.getByTestId("timeline");
        const checkCrop = async (item, user, where) => {
            const bounds = await timeline.boundingBox();
            const rect = await item.boundingBox();
            const style = await timeline.evaluate((el) => getComputedStyle(el, "::after").backgroundSize);
            assert.ok(style === "64px 64px" || style === "64px", style);
            for (const [width, height] of [[140, 74], [180, 96]]) {
                const x = Math.floor(Math.min(rect.x - 10, bounds.x + bounds.width - width - 8));
                const y = Math.floor(Math.min(rect.y - 12, bounds.y + bounds.height - height - 3));
                const clip = { x, y, width, height };
                const output = path.join(profile, user + "-" + where + "-" + width + ".png");
                const crop = await page.screenshot({ clip, path: output });
                const result = await archive("identify", { photo: crop.toString("base64") });
                assert.equal(result.user_id, "@" + user + ":lab.test", output + " " + JSON.stringify(result));
                assert.equal(result.version, 4);
            }
            console.log("通过局部纹理", user, where, "140×74、180×96");
        };
        const checkSide = async (body, side) => {
            const text = message(body);
            await expect(text).toBeVisible();
            const panel = await timeline.boundingBox();
            const middle = panel.x + panel.width / 2;
            const box = await text.boundingBox();
            assert.ok(side === "right" ? box.x > middle : box.x + box.width < middle, body + " 应位于 " + side);
        };
        await send("hi", "bob");
        await send("能听到吗", "bob");
        await send("yes");
        await checkSide("hi", "right");
        await checkSide("能听到吗", "right");
        await checkSide("yes", "left");
        const unreadBadge = page.locator(".mx_RoomListItemView_selected").getByText("1", { exact: true });
        const readers = async (ids) => (await api("alice", company + "/history",
            { room_id, action: "readers", event_ids: ids })).readers;
        const copy = "测试消息包含中文和表情 👩🏽‍🔧";
        const first = sent.get("yes");
        const second = (await send(copy)).event_id;
        const pair = [first, second];
        await expect(message(copy).locator(".mx_ManagedMessage_mask")).toBeVisible();
        assert.deepEqual(await readers(pair), { [first]: [], [second]: [] });
        const mask = message(copy).locator(".mx_ManagedMessage_mask");
        await mask.hover();
        await expect(mask.locator(".mx_ManagedMessage_hint")).toHaveText("点击查看，5 秒后自动销毁");
        await expect(mask.locator(".mx_ManagedMessage_hint")).toBeVisible();
        await expect(page.locator(".mx_RoomListItemView_selected")).not.toContainText(copy);
        assert.deepEqual(await readers(pair), { [first]: [], [second]: [] });
        const started = Date.now();
        await reveal(message(copy));
        await page.mouse.move(12, 12);
        await expect(message(copy).locator(".mx_ManagedMessage_timer")).toBeVisible();
        await expect(message(copy).locator(".mx_ManagedMessage_body")).toBeVisible();
        await expect.poll(() => readers(pair)).toEqual({ [first]: [], [second]: ["@bob:lab.test"] });
        await expect(unreadBadge).toBeVisible();
        const bobText = await inspectText(message(copy), "bob");
        await checkCrop(message(copy), "bob", "left");
        await page.screenshot({ path: path.join(profile, "revealed.png") });
        assert.equal(bobText.replace(/[\u2060-\u2064]/gu, ""), copy);
        await page.mouse.move(12, 12);
        await expect(message(copy).locator(".mx_ManagedMessage_expired")).toHaveText("消息已销毁", { timeout: 7000 });
        assert.ok(Date.now() - started >= 4850);
        await expect(message(copy).locator(".mx_ManagedMessage_body")).toHaveCount(0);
        assert.deepEqual(await api("bob", company + "/history", {
            action: "open", room_id, event_id: second,
        }), { remaining_ms: 0 });
        await expect(message("yes").locator(".mx_ManagedMessage_receipts")).toHaveText("未读");
        assert.equal((await archive("messages", { room_id })).items.find((i) => i.event_id === second).content.body, copy);
        await page.screenshot({ path: path.join(profile, "covered.png") });
        for (const id of pair) {
            const opened = await api("carol", company + "/history",
                { action: "open", room_id, event_id: id, shared: true });
            assert.equal(opened.content.body, id === first ? "yes" : copy);
            assert.ok(opened.remaining_ms > 4000);
        }
        await expect(message("yes").locator("summary")).toContainText("我未读", { timeout: 10000 });
        await expect(message(copy).locator("summary")).toContainText("2 人已读");
        await win.evaluate((window) => window.hide());
        await page.reload();
        await expect(message(copy).locator(".mx_ManagedMessage_expired")).toBeVisible({ timeout: 18000 });
        await expect(acknowledge).toHaveCount(0);
        await expect(message("yes").locator(".mx_ManagedMessage_mask")).toBeVisible();
        console.log("通过悬停只提示、独立已读、重载不恢复、其他成员独立计时、复制标记及归档原文核对");

        const old = await mark.getAttribute("src");
        await logout();
        await login("alice");
        assert.ok(await mark.getAttribute("src") !== old);
        await button("稍后").click({ timeout: 2000 }).catch(() => {});
        await button("确定").click({ timeout: 1000 }).catch(() => {});
        await message(title).first().click();
        await checkSide("hi", "left");
        await checkSide("能听到吗", "left");
        await checkSide("yes", "right");
        await bringForward();
        await expect(message(copy).locator("summary")).toContainText("已读", { timeout: 10000 });
        await message(copy).locator("summary").click();
        await expect(message(copy).getByText(label("bob"), { exact: true })).toBeVisible();
        await expect(message(copy).getByText(label("carol"), { exact: true })).toBeVisible();
        await message(copy).locator(".mx_ManagedMessage_receipts").screenshot({ path: path.join(profile, "numbers.png") });
        await expect(message(copy).locator(".mx_ManagedMessage_mask")).toBeVisible();
        await message(copy).locator("summary").click();
        await reveal(message(copy));
        assert.notEqual(await inspectText(message(copy), "alice"), bobText);
        await checkCrop(message(copy), "alice", "right");
        await page.screenshot({ path: path.join(profile, "right.png") });
        assert.deepEqual(await readers(pair), { [first]: ["@carol:lab.test"], [second]: ["@bob:lab.test", "@carol:lab.test"] });
        console.log("通过换号后的已读名单、查看本人消息不计入读者和同条文字不同账号标记");
        console.log("通过两名成员查看同一段聊天时各自的消息靠右、对方的靠左");
        await recognize("alice");
        assert.equal(fs.existsSync(path.join(profile, "EventStore")), false, "本机不应创建聊天搜索索引");
        console.log("通过退出登录、同窗口换号和新账号识别");
        const { room_id: direct } = await api("bob", mx + "/createRoom", {
            preset: "trusted_private_chat", invite: ["@alice:lab.test"], is_direct: true,
        });
        await api("window", mx + "/rooms/" + direct + "/join", {});
        const ids = [];
        for (const body of ["私聊保留未读", "👩🏽‍🔧"]) {
            ids.push((await api("bob", mx + "/rooms/" + direct + "/send/m.room.message/" + randomUUID(),
                { msgtype: "m.text", body }, "PUT")).event_id);
        }
        await page.mouse.move(12, 12);
        await page.evaluate((id) => { location.hash = "#/room/" + id; }, direct);
        const directReaders = async () => (await api("bob", company + "/history",
            { room_id: direct, action: "readers", event_ids: ids })).readers;
        for (const id of ids) await expect(bubble(id).locator(".mx_ManagedMessage_mask")).toBeVisible({ timeout: 15000 });
        assert.deepEqual(await directReaders(), { [ids[0]]: [], [ids[1]]: [] });
        await reveal(bubble(ids[1]));
        await expect.poll(directReaders).toEqual({ [ids[0]]: [], [ids[1]]: ["@alice:lab.test"] });
        await expect(unreadBadge).toBeVisible();
        const emoji = await inspectText(bubble(ids[1]), "alice");
        assert.equal(emoji.replace(/[\u2060-\u2064]/gu, ""), "👩🏽‍🔧");
        await page.mouse.move(12, 12);
        await expect(bubble(ids[1]).locator(".mx_ManagedMessage_body")).toBeVisible();
        await reveal(bubble(ids[0]));
        await expect.poll(directReaders).toEqual({ [ids[0]]: ["@alice:lab.test"], [ids[1]]: ["@alice:lab.test"] });
        await expect(unreadBadge).toBeHidden();
        console.log("通过三人群聊展开两位读者、双人私聊跳读、纯表情复制识别、补读首条及未读数字");
        await page.mouse.move(12, 12);
        const sendDirect = async (content) => (await api("bob",
            mx + "/rooms/" + direct + "/send/m.room.message/" + randomUUID(), { msgtype: "m.text", ...content }, "PUT")).event_id;
        const edit = await sendDirect({
            body: "* 私聊修订后的消息",
            "m.new_content": { body: "私聊修订后的消息", msgtype: "m.text" },
            "m.relates_to": { rel_type: "m.replace", event_id: ids[0] },
        });
        const original = await sendDirect({ body: "单独的引用原文" });
        const reply = await sendDirect({
            body: "> <@bob:lab.test> 单独的引用原文\n\n只打开这条回复",
            "m.relates_to": { "m.in_reply_to": { event_id: original } },
        });
        const latest = async () => (await api("bob", company + "/history", {
            room_id: direct, action: "readers", event_ids: [edit, original, reply],
        })).readers;
        await expect(bubble(ids[0]).locator(".mx_ManagedMessage_receipts")).toContainText("已读");
        assert.deepEqual(await latest(), { [edit]: [], [original]: [], [reply]: [] });
        await reveal(bubble(reply));
        await expect(bubble(reply).locator("blockquote")).toHaveCount(0);
        const replyText = await inspectText(bubble(reply), "alice");
        assert.equal(replyText.replace(/[\u2060-\u2064]/gu, ""), "只打开这条回复");
        await expect.poll(latest).toEqual({ [edit]: [], [original]: [], [reply]: ["@alice:lab.test"] });
        await expect(bubble(ids[0]).locator(".mx_ManagedMessage_expired")).toBeVisible({ timeout: 10000 });
        await expect(bubble(ids[1]).locator(".mx_ManagedMessage_expired")).toBeVisible();
        console.log("通过编辑不重置、回复不泄露或标记引用来源");
        await page.mouse.move(12, 12);
        const long = "每位用户打开消息后，只在本地看到属于自己的文字间距。长消息分段重复，方便从中间一段单独核对。".repeat(3);
        const longId = await sendDirect({ body: long });
        await reveal(bubble(longId));
        const marked = await inspectText(bubble(longId), "alice");
        assert.equal(marked.replace(/[\u2060-\u2064]/gu, ""), long);
        const body = bubble(longId).locator(".mx_EventTile_body").first();
        assert.ok(await body.locator(".mx_ViewerSpacing_shift").count() > 10);
        const textOnly = await body.screenshot({ path: path.join(profile, "spacing.png") });
        const spacingResult = await archive("identify", { photo: textOnly.toString("base64") });
        assert.equal(spacingResult.user_id, "@alice:lab.test");
        assert.equal(spacingResult.version, 3);
        await page.mouse.move(12, 12);
        await page.keyboard.press("Control+k");
        const search = page.locator(".mx_SpotlightDialog_searchBox input");
        await search.fill(people["@carol:lab.test"].username);
        const found = page.locator(".mx_SpotlightDialog_result_details")
            .filter({ hasText: people["@carol:lab.test"].username });
        await expect(found).toBeVisible({ timeout: 10000 });
        await found.click();
        await expect(page.locator(".mx_RoomHeader_heading")).toContainText("carol", { timeout: 10000 });
        console.log("通过长消息循环字距、截图识别、复制标记、昵称与十位号码同排显示和按号码发起私聊");
        // 已显示后再隐藏的窗口可能暂停绘制，避免影响前面的图片校验。
        if (process.env.CHAT_TEST_ATTENTION === "1") {
            await testAttention(app, win, () => send("新消息提醒" + title, "bob"));
        }
        await logout();
        await login("alice", true);
        const stored = fs.readFileSync(path.join(profile, "workchat-notices.json"), "utf8");
        assert.equal(Object.keys(JSON.parse(stored)).length, 2);
        assert.doesNotMatch(stored, /alice|bob|lab\.test/);
        console.log("通过刷新免确认、换号独立确认、同一账号重新登录免确认和本机保存内容检查");
    } catch (error) {
        console.error("测试配置目录", profile);
        if (page) await page.screenshot({ path: path.join(profile, "failure.png"), timeout: 2000 }).catch(() => {});
        throw error;
    } finally {
        await app.close().catch(() => {});
    }
}

test().catch((error) => {
    console.error(error.message.slice(0, 720));
    process.exitCode = 1;
}).finally(async () => {
    await Promise.allSettled([...tokens.keys()].map((user) => api(user, mx + "/logout", {})));
});
