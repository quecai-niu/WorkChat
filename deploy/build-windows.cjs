// 从三个固定版本的本地工作树重新编译 Windows 客户端，不向外发布。
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const root = path.resolve(__dirname, "..");
const sdk = path.join(root, "matrix-js-sdk");
const element = path.join(root, "element-web");
const web = path.join(element, "apps/web");
const desktop = path.join(element, "apps/desktop");
const local = path.join(root, ".local");
const tools = path.join(local, "tools/node_modules/@pnpm/exe.win32-x64");
const pnpm = path.join(tools, "pnpm.exe");
const version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "package.json"))).version;
const domain = process.argv[2];
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("请在 x64 Windows 上运行");
if (version(sdk) !== "45.4.0" || version(web) !== "1.12.38" || version(desktop) !== version(web)) {
    throw new Error("请先核对工作树版本，并在升级后复查需要同步的 SDK 文件");
}
if (!fs.existsSync(pnpm)) throw new Error("请先运行 npm install --prefix .local/tools pnpm@12.25.1");
if (!domain && !fs.existsSync(path.join(local, "lab.crt"))) throw new Error("缺少本机实验用证书，正式版请传入域名");

Object.assign(process.env, {
    PATH: tools + path.delimiter + process.env.PATH,
    PNPM_HOME: path.join(local, "pnpm-home"),
    ELECTRON_BUILDER_CACHE: path.join(local, "builder-cache"),
    NX_DAEMON: "false", NX_NO_CLOUD: "true", NX_INTERACTIVE: "false", CI: "1",
    NODE_OPTIONS: "--max-old-space-size=6144",
});

function run(cwd, command, ...args) {
    execFileSync(command, args, { cwd, stdio: "inherit", windowsHide: true });
}

const install = ["install", "--frozen-lockfile", "--store-dir", path.join(local, "pnpm-store")];
if (!fs.existsSync(path.join(sdk, "node_modules/.bin/tsc.cmd"))) run(sdk, pnpm, ...install, "--ignore-scripts");
if (!fs.existsSync(path.join(element, "node_modules/.bin/nx.cmd"))) run(element, pnpm, ...install);
const electron = path.join(desktop, "node_modules/electron");
if (!fs.existsSync(path.join(electron, "dist/electron.exe"))) run(electron, process.execPath, "install.js");
run(sdk, pnpm, "run", "build");

// 保留 pnpm 的解析路径。用新文件替换工作区内的副本，避免原地写入共享硬链接。
const target = fs.realpathSync(path.join(web, "node_modules/matrix-js-sdk"));
const modules = fs.realpathSync(path.join(element, "node_modules/.pnpm"));
if (!target.startsWith(modules + path.sep) || version(target) !== version(sdk)) {
    throw new Error("Element 的 SDK 路径或版本不符合预期");
}
for (const stem of ["models/room-retention", "@types/retention"]) {
    const files = ["src/" + stem + ".ts", ...[".js", ".js.map", ".d.ts", ".d.ts.map"].map((ext) => "lib/" + stem + ext)];
    for (const file of files) {
        const src = path.join(sdk, file);
        const dest = path.join(target, file);
        if (!fs.realpathSync(path.dirname(dest)).startsWith(target + path.sep)) throw new Error("SDK 目录异常");
        const tmp = dest + "." + randomUUID();
        try {
            fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
            fs.renameSync(tmp, dest);
            if (!fs.readFileSync(src).equals(fs.readFileSync(dest))) throw new Error("SDK 文件不一致 " + file);
        } finally {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        }
    }
}
run(element, pnpm, "exec", "nx", "run-many", "-t", "build",
    "--projects=@element-hq/web-shared-components,@element-hq/element-web-module-api,@element-hq/element-web-shared-utils",
    "--parallel=2", "--output-style=static");
process.env.CI_PACKAGE = "1";
process.env.VERSION = version(web);
run(web, pnpm, "exec", "webpack-cli", "--mode", "production", "--stats", "errors-warnings");
run(desktop, pnpm, "exec", "tsc");
run(desktop, process.execPath, "scripts/copy-res.ts");
run(root, process.execPath, "deploy/package.cjs", ...(domain ? [domain] : []));
