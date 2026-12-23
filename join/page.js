/* Copyright (c) 2026 quecai-niu | SPDX-License-Identifier: LicenseRef-MITNC-1.0 | ./LICENSE-MITNC-1.0 */
"use strict";

// 网页只展示获准公开的群资料。登录、申请和加入都在 Windows 客户端内完成。
const $ = (id) => document.getElementById(id);
const match = /^\/join\/([A-Za-z0-9_-]{32})\/?$/.exec(location.pathname);
const lab = location.origin === "https://127.0.0.1:18443";
const windows = /Windows/i.test(navigator.userAgent);

async function read(path, body) {
    const response = await fetch("/_synapse/client/company/" + path, {
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        headers: body ? { "Content-Type": "application/json" } : {},
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw response.status;
    return response.json();
}

async function downloadLink() {
    try {
        const { release } = await read("windows");
        if (!release || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(release.version)) return;
        const [major, minor, patch] = release.version.split(".").map(Number);
        // 正式版从 1.12.46 开始识别自有群邀请。
        const supported = major > 1 || (major === 1 && (minor > 12 || (minor === 12 && patch >= 46)));
        if (!supported && !lab) return;
        const name = "WorkChat-" + release.version + "-x64.exe";
        $("download").href = "/updates/windows/" + name;
        $("download").download = name;
        $("version").textContent = "v" + release.version + " · " + Math.ceil(release.size / 1e6) + " MB";
        $("installer").hidden = false;
        $("download").onclick = () => {
            $("hint").textContent = "安装完成后，回到此页点击「打开 WorkChat」。请保留这个页面。";
        };
    } catch {
        $("hint").textContent = "暂时无法获取安装包。已安装的用户仍可打开 WorkChat。";
    }
}

async function copy(value, label, success, manual) {
    try {
        await navigator.clipboard.writeText(value);
        $(label).textContent = success;
        $("manual").hidden = true;
    } catch {
        $("manual").value = value;
        $("manual").hidden = false;
        $("manual").select();
        $("hint").textContent = manual;
    }
}

function unavailable(code) {
    const invalid = code === 404 || code === 403;
    $("status").hidden = true;
    $("error").hidden = false;
    $("errorTitle").textContent = invalid ? "邀请已失效" : "暂时无法查看邀请";
    $("errorText").textContent = invalid ? "链接可能已到期、用完或被群主作废。请向群主索取新的邀请链接。"
        : code === 429 ? "查看次数过多，请稍后再试。" : "请检查网络连接后重试。";
    $("retry").hidden = invalid;
    $("retry").onclick = () => location.reload();
}

async function show() {
    if (!match) return unavailable(404);
    const token = match[1];
    const data = await read("invite-preview", { token });
    if (!["review", "direct"].includes(data.mode) || !data.name || !Number.isSafeInteger(data.count)) {
        return unavailable(404);
    }
    $("name").textContent = data.name;
    $("count").textContent = data.count + " 位成员";
    $("avatar").textContent = Array.from(data.name.trim())[0] || "群";
    if (data.avatar && /^[A-Za-z0-9+/]+=*$/.test(data.avatar)) {
        const image = new Image();
        image.alt = "";
        image.onload = () => $("avatar").replaceChildren(image);
        image.src = "data:image/png;base64," + data.avatar;
    }
    const review = data.mode === "review";
    $("mode").textContent = review ? "需要审核" : "直接加入";
    $("description").textContent = review
        ? "在客户端提交申请，群主或管理员通过后即可入群。"
        : "在客户端确认账号后，即可直接加入群聊。";
    $("expiry").textContent = data.expires_ms
        ? "邀请有效至 " + new Date(data.expires_ms).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })
        : "邀请长期有效，群主可随时作废";
    const number = data.number;
    if (typeof number === "string" && /^[1-9][0-9]{8}$/.test(number)) {
        $("number").textContent = number;
        $("numberCard").hidden = false;
        $("copyNumber").onclick = () => copy(number, "copyNumber", "已复制", "请手动复制选中的群号。");
    }
    $("copy").onclick = () => copy(location.origin + "/join/" + token, "copyText", "已复制邀请链接",
        "请手动复制选中的链接，在 Windows 电脑上打开。");
    $("status").hidden = true;
    $("group").hidden = false;
    if (!windows) {
        $("open").hidden = true;
        $("copy").classList.add("primary");
        $("hint").textContent = "请在 Windows 版 WorkChat 左上角搜索群号，或粘贴邀请链接。";
        return;
    }
    // 让浏览器在真实点击时处理协议。页面加载时模拟点击可能被浏览器拦截。
    $("open").href = (lab ? "workchatlab" : "workchat") + "://join/" + token;
    $("open").onclick = () => {
        $("hint").textContent = "若浏览器询问，请允许打开应用。没有反应时，请手动打开 WorkChat，按 Ctrl + K 搜索群号或粘贴邀请链接。";
        $("hint").classList.add("help");
    };
    void downloadLink();
}

show().catch(unavailable);
