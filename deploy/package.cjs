// 在已完成编译的 Windows 工作区打包。无参数时只生成隔离的本机实验版。
const fs = require("node:fs");
const { X509Certificate } = require("node:crypto");
const path = require("node:path");
const { Transform } = require("node:stream");
const { createRequire } = require("node:module");
const { installerName, publicKey } = require("./windows-release.cjs");

const root = path.resolve(__dirname, "..");
const desktop = path.join(root, "element-web", "apps", "desktop");
const web = path.join(root, "element-web", "apps", "web", "webapp");
const localRequire = createRequire(path.join(desktop, "package.json"));
const { build, Platform, Arch } = localRequire("electron-builder");
const asar = localRequire("@electron/asar");
const domain = process.argv[2];
const lab = !domain;
const version = "1.12.52";
if (domain && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error("请传入小写完整域名，不含协议、路径和端口。");
}

const name = lab ? "WorkChatLab" : "WorkChat";
const base = lab ? "https://127.0.0.1:18443" : "https://" + domain;
const labPin = lab ? new X509Certificate(fs.readFileSync(path.join(root, ".local", "lab.crt"))).fingerprint256 : null;
const config = {
    company_chat: true,
    ...(domain === "sso-chat.example.org" ? { company_chat_sso: "cas", embedded_pages: { login_for_welcome: true } } : {}),
    brand: lab ? "内部聊天 · 本机验证" : "内部聊天",
    default_server_config: {
        "m.homeserver": { base_url: base, server_name: domain || "lab.test" },
        "io.element.e2ee": { force_disable: true, default: false },
    },
    disable_custom_urls: true,
    disable_guests: true,
    disable_3pid_login: true,
    disable_registration: true,
    force_verification: false,
    enable_client_well_known_lookups: false,
    integrations_ui_url: "",
    integrations_rest_url: "",
    show_labs_settings: false,
    setting_defaults: {
        language: "zh-hans", analyticsOptIn: false, notificationBodyEnabled: false,
        layout: "bubble",
        "RoomList.showMessagePreview": false,
        "UIFeature.registration": false,
    },
    features: { feature_retention: true, feature_sliding_sync: false },
};
const output = path.join(root, "dist", name);
const archive = path.join(root, ".local", name + "-resources", "webapp.asar");

async function pack() {
    const packageConfig = path.join(web, "config.json");
    if (!fs.existsSync(path.join(web, "index.html")) || !fs.existsSync(path.join(desktop, "lib", "electron-main.js"))) {
        throw new Error("请先编译 Windows 客户端。");
    }
    const configText = JSON.stringify(config, null, 4);
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.writeFileSync(packageConfig, configText, { flag: "wx" });
    try {
        // Webpack retains previous build folders. Only ship the hash used by this entry point.
        const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
        const hash = html.match(/bundles\/([a-f0-9]+)\//)?.[1];
        if (!hash) throw new Error("找不到当前界面版本");
        // 登录页和设置共用此清单。只过滤打包内容，保留上游翻译和编译目录。
        const manifest = path.join(web, "i18n", "languages.json");
        const available = JSON.parse(fs.readFileSync(manifest, "utf8"));
        const languages = { "zh-hans": available["zh-hans"], en: available.en };
        for (const file of Object.values(languages)) {
            if (!file || !fs.existsSync(path.join(web, "i18n", file))) throw new Error("缺少中文或英文语言文件");
        }
        const translations = new Set(["languages.json", ...Object.values(languages)]);
        const files = fs.readdirSync(web, { recursive: true })
            .filter((file) => !file.endsWith(".map"))
            .filter((file) => {
                const [folder, version] = file.split(path.sep);
                if (folder === "i18n" && version) return translations.has(version);
                return folder !== "bundles" || !version || version === hash;
            })
            .map((file) => path.join(web, file));
        await asar.createPackageFromFiles(web, archive, files, {}, {
            transform(file) {
                if (file !== manifest) return;
                return new Transform({
                    transform(chunk, encoding, done) { done(); },
                    flush(done) { done(null, JSON.stringify(languages, null, 4)); },
                });
            },
        });
        asar.statFile(archive, "bundles/" + hash);
    } finally {
        if (fs.readFileSync(packageConfig, "utf8") === configText) fs.unlinkSync(packageConfig);
    }
    if (JSON.parse(asar.extractFile(archive, "config.json")).company_chat !== true) {
        throw new Error("管理配置未装入打包资源。");
    }
    const appId = "org.company." + name.toLowerCase();
    process.chdir(path.join(root, "element-web"));
    process.env.npm_config_user_agent = "pnpm/12.25.1";
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    const targets = process.env.CHAT_UNPACKED === "1" ? "dir" : "nsis";
    await build({
        projectDir: desktop,
        targets: Platform.WINDOWS.createTarget(targets, Arch.x64),
        publish: "never",
        config: {
            appId,
            productName: name,
            executableName: name,
            electronDist: path.dirname(localRequire("electron")),
            electronVersion: localRequire("electron/package.json").version,
            electronLanguages: ["zh-CN", "en-US"],
            extraMetadata: {
                name: name.toLowerCase(), productName: name, version, electron_appId: appId, electron_protocol: appId,
                workchat_update: { origin: base, key: publicKey(lab).toString("base64") },
                ...(lab ? { electron_lab_certificate_sha256: labPin } : {}),
            },
            directories: { output },
            asar: true,
            asarUnpack: "**/*.node",
            files: [
                "package.json", "lib/**", "!lib/i18n/strings/!(zh_Hans|en_EN).json",
                "!**/*.d.ts", "!**/*.test.js", "!**/node_modules/pkcs11js/{src,includes}",
            ],
            extraResources: [
                // Use a directory matcher so the embedded integrity manifest and installed path agree.
                { from: path.dirname(archive), to: ".", filter: ["webapp.asar"] },
                { from: "build", to: "build", filter: ["icon.ico", "icon.png"] },
                { from: "../../LICENSE-AGPL-3.0", to: "LICENSE-AGPL-3.0" },
            ],
            npmRebuild: false,
            publish: null,
            electronFuses: {
                enableCookieEncryption: true, onlyLoadAppFromAsar: true,
                grantFileProtocolExtraPrivileges: false, runAsNode: false,
                enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false,
                loadBrowserProcessSpecificV8Snapshot: false, enableEmbeddedAsarIntegrityValidation: true,
            },
            win: { icon: "build/icon.ico" },
            nsis: {
                oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, artifactName: installerName(version),
                include: path.join(__dirname, "workchat-update.nsh"),
            },
        },
    });
    const exe = path.join(output, "win-unpacked", name + ".exe");
    if (!fs.existsSync(exe)) throw new Error("未生成 Windows 可执行文件");
    console.log(exe);
}

pack().catch((error) => { console.error(error); process.exitCode = 1; });
