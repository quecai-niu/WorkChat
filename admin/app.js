/* Copyright (c) 2026 quecai-niu | SPDX-License-Identifier: LicenseRef-MITNC-1.0 | ./LICENSE-MITNC-1.0 */
"use strict";

const $ = (id) => document.getElementById(id);
const api = "/_synapse/client/company/archive";
const unified = location.hostname === "sso-chat.example.org";
const loginPage = "https://learn.example.org/login?adminTo=archive";
const rooms = new Map();
const people = new Map();

function accountLabel(id) {
    const person = people.get(id);
    if (!person) return id?.startsWith("@") ? "未知账号" : id;
    const name = person.nickname;
    return name && name !== id && !/^learn_[0-9a-f]{24}$/.test(name)
        ? name + "：" + person.username : person.username;
}

const labels = {
    "m.room.message": "消息", "m.room.redaction": "撤回", "m.reaction": "回应",
    capture_suspected: "疑似外部截图", capture_saved: "内置截图已保存", timer: "修改保留时间",
    clear: "全员清空", query_messages: "查询聊天记录", query_actions: "查询操作记录",
    identify: "识别拍屏", identify_text: "识别文字", download: "下载归档附件", directory: "访问账号目录",
    windows_update: "修改客户端更新方式",
};
let token, idle, next, lastFilter, activeRequest = 0;
let view = "messages";
let photo, photoRevision = 0;

function node(tag, value, css) {
    const el = document.createElement(tag);
    if (css) el.className = css;
    el.textContent = value ?? "";
    return el;
}

function status(text = "") {
    $("status").hidden = !text;
    $("status").textContent = text;
}

async function adminSession(action) {
    const response = await fetch("https://learn.example.org/api/admin-sso/" + action, {
        method: "POST", credentials: "include", cache: "no-store", redirect: "error",
    });
    if (response.status === 401 || response.status === 403) {
        signOut();
        location.replace(loginPage);
        throw new Error("请使用管理员邮箱登录");
    }
    if (!response.ok) throw new Error("管理员验证服务暂不可用，请稍后重试。");
    return response.json();
}

async function request(url, data, binary = false) {
    const headers = { "Content-Type": "application/json" };
    const session = token;
    if (unified) {
        if (!session || url !== api) throw new Error("登录已结束");
        const { ticket } = await adminSession("ticket");
        if (token !== session || !/^AT-[a-f0-9]{64}$/.test(ticket)) throw new Error("登录已结束");
        headers.Authorization = "Bearer " + ticket;
    } else if (session) headers.Authorization = "Bearer " + session;
    const res = await fetch(url, {
        method: "POST", cache: "no-store", redirect: "error", credentials: "omit",
        headers, body: JSON.stringify(data),
    });
    if (session && token !== session) throw new Error("登录已结束");
    if (!res.ok) {
        if (res.status === 401 && session) signOut();
        const failure = await res.json().catch(() => ({}));
        if (url !== api) throw new Error("登录失败，请检查管理员账号、密码和服务器连接。");
        throw new Error(failure.error || "请求未完成，请稍后再试。");
    }
    return binary ? res.blob() : res.json();
}

function resetIdle() {
    clearTimeout(idle);
    if (token) idle = setTimeout(signOut, 15 * 60000);
}

function clearPhoto() {
    photoRevision++;
    photo?.close();
    photo = null;
    $("photo").value = "";
    $("preview").width = 1;
    $("result").replaceChildren();
    paint();
}

function signOut() {
    if (token && !unified) {
        void fetch("/_matrix/client/v3/logout", {
            method: "POST", keepalive: true, redirect: "error", credentials: "omit",
            headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: "{}",
        }).catch(() => {});
    }
    token = null;
    resetIdle();
    clearPhoto();
    clearText();
    ++activeRequest;
    lastFilter = next = null;
    rooms.clear();
    $("rows").replaceChildren();
    $("filters").reset();
    people.clear();
    $("people").replaceChildren();
    $("room").length = 1;
    $("accountName").textContent = "";
    $("logout").hidden = $("work").hidden = true;
    $("login").hidden = false;
    $("signin").reset();
    status();
}

async function loadDirectory() {
    const directory = await request(api, { operation: "directory" });
    $("people").replaceChildren();
    for (const [id, person] of Object.entries(directory.people)) {
        people.set(id, person);
        $("people").append(new Option(accountLabel(id), person.username));
    }
    return directory;
}

async function refreshUnknown(ids) {
    if (ids.some((id) => id?.startsWith("@") && !people.has(id))) await loadDirectory();
}

async function enter(event) {
    event?.preventDefault();
    status();
    if (!window.isSecureContext) return status("请使用 HTTPS 访问管理台。");
    const button = $("signin").querySelector("button");
    button.disabled = true;
    try {
        let identity = "统一管理员";
        if (unified) {
            token = Symbol("本次归档登录");
        } else {
            const login = await request("/_matrix/client/v3/login", {
                type: "m.login.password", identifier: { type: "m.id.user", user: $("username").value.trim() },
                password: $("password").value, initial_device_display_name: "聊天归档管理台",
            });
            token = login.access_token;
            identity = login.user_id;
            $("password").value = "";
        }
        const directory = await loadDirectory();
        for (const room of directory.rooms) {
            rooms.set(room.id, room.name);
            $("room").add(new Option(room.name + " · " + room.id, room.id));
        }
        $("accountName").textContent = accountLabel(identity);
        $("work").hidden = $("logout").hidden = false;
        $("login").hidden = true;
        resetIdle();
        select("messages");
    } catch (error) {
        signOut();
        status(error.message);
    } finally {
        button.disabled = false;
    }
}
$("signin").onsubmit = enter;
$("logout").onclick = async () => {
    if (!unified) return signOut();
    try {
        const result = await adminSession("logout");
        if (result.success !== true) throw new Error("退出未完成，请重试。");
        signOut();
        location.replace("https://admin.example.org/");
    } catch (error) {
        status(error.message);
    }
};
window.addEventListener("pagehide", signOut);
for (const name of ["pointerdown", "keydown", "wheel"]) document.addEventListener(name, resetIdle);
if (unified) {
    document.addEventListener("visibilitychange", async () => {
        if (document.hidden || !token) return;
        const session = token;
        try {
            const result = await adminSession("status");
            if (token === session && result.admin !== true) signOut();
        } catch {
            if (token === session) signOut();
        }
    });
    void enter();
} else {
    // 未接入培训站的本机实验环境继续使用独立测试账号。
    for (const [id, title] of [["username", "账号"], ["password", "密码"]]) {
        const label = node("label", title);
        const input = document.createElement("input");
        input.id = id;
        input.required = true;
        input.type = id === "password" ? "password" : "text";
        input.autocomplete = id === "password" ? "current-password" : "username";
        label.append(input);
        $("signin").querySelector("button").before(label);
    }
    $("signin").querySelector("button").textContent = "进入管理台";
    $("login").hidden = false;
}

function select(name) {
    view = name;
    ++activeRequest;
    for (const button of document.querySelectorAll("nav button")) {
        button.setAttribute("aria-pressed", String(button.dataset.view === view));
    }
    $("identify").hidden = view !== "identify";
    $("textMark").hidden = view !== "textMark";
    if (view !== "textMark") clearText();
    $("updates").hidden = view !== "updates";
    $("records").hidden = view !== "messages" && view !== "actions";
    $("resultsTitle").textContent = view === "messages" ? "消息归档" : "操作记录";
    $("scope").textContent = view === "messages"
        ? "仅显示未清空、未到期的消息。按发送账号筛选，显示本机时间。结束时间不计入范围。"
        : "按操作账号筛选。快捷键只代表疑似截图，无法确认图片是否保存。";
    status();
    if (view === "updates") void loadUpdates();
    else if (view !== "identify" && view !== "textMark") void search();
}
for (const button of document.querySelectorAll("nav button")) button.onclick = () => select(button.dataset.view);

const policy = $("updatePolicy");
const savePolicy = policy.querySelector("button");
let currentUpdate;

function showUpdate(data) {
    currentUpdate = data;
    policy.hidden = !data.release;
    $("updateVersion").textContent = data.release ? "v" + data.release.version : "未发布";
    if (!data.release) {
        $("updateSummary").textContent = "还没有发布 Windows 安装包。";
        return;
    }
    const { version } = data.release;
    $("updateSummary").textContent = data.minimum
        ? "当前最低可用版本为 v" + data.minimum + "，低于此版本必须更新。"
        : "当前为普通更新，下载并校验完成后会自动安装并重启聊天软件。";
    $("updateDownload").href = "/updates/windows/WorkChat-" + version + "-x64.exe";
    policy.elements.mode.value = data.minimum === version ? "force" : data.minimum ? "" : "auto";
    savePolicy.disabled = true;
}

async function loadUpdates() {
    const id = ++activeRequest;
    currentUpdate = null;
    policy.hidden = true;
    $("updateVersion").textContent = "";
    $("updateSummary").textContent = "正在读取发布信息…";
    try {
        const result = await request(api, { operation: "windows_update" });
        if (id === activeRequest) showUpdate(result);
    } catch (error) {
        if (id !== activeRequest) return;
        $("updateSummary").textContent = "无法读取发布信息，请重新打开此页。";
        status(error.message);
    }
}

policy.onchange = () => {
    if (!currentUpdate?.release) return;
    const target = policy.elements.mode.value === "force" ? currentUpdate.release.version : null;
    savePolicy.disabled = target === currentUpdate.minimum;
};
policy.onsubmit = async (event) => {
    event.preventDefault();
    if (!currentUpdate?.release || savePolicy.disabled) return;
    const mandatory = policy.elements.mode.value === "force";
    const { version } = currentUpdate.release;
    if (mandatory && !confirm("要求所有低于 v" + version + " 的用户现在更新？拒绝后将无法继续聊天。")) return;
    const id = ++activeRequest;
    savePolicy.disabled = true;
    status();
    try {
        const result = await request(api, { operation: "windows_update", version, mandatory, previous: currentUpdate.minimum });
        if (id === activeRequest) showUpdate(result);
    } catch (error) {
        if (id !== activeRequest) return;
        status(error.message);
        void loadUpdates();
    }
};

function filters() {
    const query = { operation: view };
    if ($("room").value) query.room_id = $("room").value;
    if ($("account").value) query.account = $("account").value;
    if ($("from").value) query.from_ms = new Date($("from").value).getTime();
    if ($("until").value) query.until_ms = new Date($("until").value).getTime();
    return query;
}

async function search(more = false) {
    const id = ++activeRequest;
    status();
    if (!more) {
        lastFilter = filters();
        $("rows").replaceChildren();
        $("count").textContent = "查询中…";
    }
    $("more").hidden = true;
    try {
        const result = await request(api, more ? { ...lastFilter, before_seq: next } : lastFilter);
        if (id !== activeRequest) return;
        await refreshUnknown(result.items.flatMap((item) => [item.account, item.details?.user_id]));
        if (id !== activeRequest) return;
        for (const item of result.items) $("rows").append(render(item));
        next = result.next;
        $("more").hidden = !next;
        $("count").textContent = "已显示 " + $("rows").childElementCount + " 条";
        if (!$("rows").childElementCount) $("rows").append(node("p", "当前条件下没有记录。"));
    } catch (error) {
        if (id !== activeRequest) return;
        $("count").textContent = "";
        status(error.message);
    }
}

$("filters").onsubmit = (event) => { event.preventDefault(); void search(); };
$("filters").onreset = () => {
    if (token) setTimeout(() => { if (token) void search(); }, 0);
};
$("more").onclick = () => void search(true);
const date = (ms) => new Date(ms).toLocaleString("zh-CN", { hour12: false });

function actionDetails(row) {
    const d = row.details ?? {};
    const parts = [];
    if (row.kind === "windows_update") parts.push("v" + d.version + (d.mandatory ? " 强制更新" : " 普通更新"));
    if (d.source) parts.push({ app_save: "当前窗口", print_screen: "PrintScreen", windows_snip: "Win + Shift + S" }[d.source]);
    if (row.kind === "timer") parts.push(d.max_lifetime ? d.max_lifetime / 1000 + " 秒" : "不自动清除");
    if (row.kind === "identify" || row.kind === "identify_text") parts.push(accountLabel(d.user_id) || "未识别");
    if (d.account) parts.push("查询账号 " + accountLabel(d.account));
    if (d.from_ms) parts.push("自 " + date(d.from_ms));
    if (d.until_ms) parts.push("至 " + date(d.until_ms));
    if (row.device) parts.push("设备 " + row.device);
    if (row.received_ms - row.time > 3000) parts.push("服务器收到于 " + date(row.received_ms));
    return parts.join(" · ");
}

function render(row) {
    const item = node("article");
    const meta = node("div", "", "meta");
    const edited = row.content?.["m.relates_to"]?.rel_type === "m.replace";
    const label = edited ? "修改后" : labels[row.kind] ?? row.kind;
    meta.append(node("strong", accountLabel(row.account)), node("span", label, row.kind === "capture_suspected" ? "tag warn" : "tag"));
    meta.append(node("time", date(row.time)));
    item.append(meta);
    if (row.room_id) item.append(node("div", [rooms.get(row.room_id), row.room_id].filter(Boolean).join(" · "), "sub"));
    const message = row.content?.["m.new_content"]?.body ?? row.content?.body;
    const desc = view === "messages" ? message ?? (row.redacts ? "撤回的消息 " + row.redacts : "") : actionDetails(row);
    if (desc) item.append(node("div", desc, "body"));
    for (const [index, media] of (row.files ?? []).entries()) {
        const button = node("button", media === row.content?.info?.thumbnail_url?.split("/").at(-1)
            ? "下载缩略图" : "下载附件" + (index ? " " + (index + 1) : ""), "download");
        button.onclick = async () => {
            button.disabled = true;
            try {
                const blob = await request(api, { operation: "download", media_id: media }, true);
                const a = document.createElement("a");
                a.href = URL.createObjectURL(blob);
                a.download = "归档-" + media + ".bin";
                a.click();
                setTimeout(() => URL.revokeObjectURL(a.href), 30000);
            } catch (error) {
                status(error.message);
            } finally {
                button.disabled = false;
            }
        };
        item.append(button);
    }
    return item;
}

function clearText() {
    $("copiedText").value = "";
    $("textResult").replaceChildren();
    $("checkText").disabled = true;
}

$("clearText").onclick = clearText;
$("copiedText").oninput = () => {
    $("textResult").replaceChildren();
    $("checkText").disabled = !$("copiedText").value;
};
$("checkText").onclick = async () => {
    const field = $("copiedText");
    const result = $("textResult");
    const revision = activeRequest;
    const parts = [...new Set(field.value.match(/\u2063\u2063[\u2060\u2061\u2062\u2064]{11}\u2063/gu))];
    status();
    if (parts.length < 3) {
        result.textContent = "没有足够的文字标记，请尝试复制完整消息。";
        return;
    }
    if (parts.length > 4) {
        result.textContent = "存在不同的标记，请单独核对一条消息。";
        return;
    }
    field.disabled = $("checkText").disabled = $("clearText").disabled = true;
    result.textContent = "正在核对…";
    try {
        const match = await request(api, { operation: "identify_text", parts });
        await refreshUnknown([match.user_id]);
        if (revision !== activeRequest) return;
        result.replaceChildren(node("strong", accountLabel(match.user_id) || "标记不完整或相互冲突，无法确认账号"));
    } catch (error) {
        if (revision === activeRequest) result.textContent = error.message;
    } finally {
        field.disabled = $("clearText").disabled = false;
        $("checkText").disabled = !field.value;
    }
};

function paint() {
    const canvas = $("preview");
    $("recognize").disabled = !photo;
    $("empty").hidden = !!photo;
    canvas.hidden = !photo;
    if (!photo) return;
    const scale = Math.min(1, 2000 / Math.max(photo.width, photo.height));
    canvas.width = Math.round(photo.width * scale);
    canvas.height = Math.round(photo.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(photo, 0, 0, canvas.width, canvas.height);
}

$("photo").onchange = async () => {
    const file = $("photo").files[0];
    if (!file) return clearPhoto();
    const revision = ++photoRevision;
    status();
    photo?.close();
    photo = null;
    $("result").replaceChildren();
    paint();
    if (file.size > 16 * 1024 * 1024) return status("图片超过了 16 MB。");
    try {
        const bitmap = await createImageBitmap(file);
        if (photoRevision !== revision) return bitmap.close();
        if (bitmap.width * bitmap.height > 32000000) {
            bitmap.close();
            return status("图片超过了 3200 万像素。");
        }
        photo = bitmap;
        paint();
    } catch {
        status("无法打开这张照片，请选择 JPG、PNG 或 WebP 文件。");
    }
};

$("recognize").onclick = async () => {
    if (!photo) return;
    const revision = photoRevision;
    const input = $("photo");
    const button = $("recognize");
    const result = $("result");
    input.disabled = button.disabled = true;
    status();
    result.textContent = "正在分析照片…";
    try {
        const data = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(",")[1]);
            reader.onerror = () => reject(new Error("读取图片失败。"));
            reader.readAsDataURL(input.files[0]);
        });
        if (photoRevision !== revision) return;
        const match = await request(api, { operation: "identify", photo: data });
        await refreshUnknown([match.user_id]);
        if (photoRevision !== revision) return;
        result.replaceChildren(node("strong", accountLabel(match.user_id) || "信号不足，无法确认账号"));
        let detail = "可改用原图，或拍摄更大范围的聊天区域。";
        if (match.user_id) {
            detail = match.version === 2 ? "已自动校正角度与缩放" : "已匹配旧版完整窗口";
            if (match.version === 3) detail = "已核对 " + match.supporting_regions + " 个不同的字距位置";
            if (match.version === 4) detail = "已匹配聊天背景或气泡中的局部纹理";
        }
        result.append(node("div", detail, "sub"));
    } catch (error) {
        result.textContent = "";
        status(error.message);
    } finally {
        input.disabled = false;
        paint();
    }
};
