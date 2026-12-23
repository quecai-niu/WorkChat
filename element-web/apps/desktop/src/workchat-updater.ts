/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, powerMonitor, session } from "electron";

import { getIconPath } from "./icon.js";
import { _t } from "./language-helper.js";
import * as tray from "./tray.js";
import { updatePage, type UpdateView } from "./update-view.js";
import {
    downloadRelease,
    fetchPolicy,
    matchesRelease,
    olderThan,
    parsePolicy,
    type UpdatePolicy,
    type UpdateSource,
    type WindowsRelease,
} from "./windows-release.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Use the same certificate checks as the packaged client, including the loopback lab pin. */
const request = (url: string, init: RequestInit): Promise<Response> => session.defaultSession.fetch(url, init);

export class WorkChatUpdater {
    private readonly current = app.getVersion();
    private readonly directory = path.join(app.getPath("userData"), "windows-updates");
    private readonly required = path.join(this.directory, "required.json");
    private lastCheck = 0;
    private checking = false;
    private gate?: BrowserWindow;
    private view?: UpdateView;
    private release?: WindowsRelease;
    private transfer?: AbortController;
    private progress?: number;
    private restart = false;

    public constructor(private readonly source: UpdateSource) {}

    public async start(): Promise<boolean> {
        const ses = session.defaultSession;
        ses.setUserAgent(ses.getUserAgent() + " WorkChatDesktop/" + this.current);
        ipcMain.on("workchat-update-current", (event) => {
            if (event.sender === global.mainWindow?.webContents) this.displayProgress();
        });
        ipcMain.on("workchat-update-choice", (event, choice) => {
            if (!this.gate || event.sender !== this.gate.webContents || event.senderFrame !== event.sender.mainFrame)
                return;
            if (this.view === "downloading") return;
            if (choice === "quit") app.quit();
            if (choice === "decline" && this.view === "required") void this.show("blocked");
            if (choice === "update") void this.installRequired();
        });
        app.on("second-instance", () => {
            this.gate?.show();
            this.gate?.focus();
        });
        app.once("will-quit", () => this.transfer?.abort());
        await this.check(true);
        const refresh = (): void => {
            if (Date.now() - this.lastCheck > 60000) void this.check();
        };
        app.on("browser-window-focus", refresh);
        powerMonitor.on("resume", refresh);
        ses.webRequest.onCompleted(
            { urls: [this.source.origin + "/_matrix/*", this.source.origin + "/_synapse/client/company/*"] },
            (details) => {
                if (details.statusCode === 403 && Date.now() - this.lastCheck > 10000) void this.check();
            },
        );
        setInterval(refresh, 5 * 60 * 1000).unref();
        return !this.view && !global.appQuitting;
    }

    private get installingOrQuitting(): boolean {
        return global.appQuitting || this.restart || this.view === "downloading";
    }

    private async check(startup = false): Promise<void> {
        if (this.checking || this.installingOrQuitting) return;
        this.checking = true;
        this.lastCheck = Date.now();
        try {
            let policy: UpdatePolicy;
            try {
                policy = await fetchPolicy(this.source, request);
            } catch {
                if (!startup || !existsSync(this.required)) return;
                policy = parsePolicy(this.source, readFileSync(this.required, "utf8"));
            }
            if (this.installingOrQuitting) return;
            const { release, minimum } = policy;
            const force = minimum !== null && olderThan(this.current, minimum);
            try {
                if (force) {
                    mkdirSync(this.directory, { recursive: true });
                    writeFileSync(this.required + ".tmp", JSON.stringify(policy));
                    renameSync(this.required + ".tmp", this.required);
                } else {
                    rmSync(this.required, { force: true });
                }
            } catch {
                console.warn("Unable to persist WorkChat update policy");
            }

            // The server can withdraw a mandatory update while the dialog is open.
            if (this.gate && !force) {
                this.transfer?.abort();
                app.relaunch();
                app.quit();
                return;
            }
            if (release?.sha256 !== this.release?.sha256) {
                this.transfer?.abort();
                this.transfer = undefined;
                this.progress = undefined;
                this.release = release && olderThan(this.current, release.version) ? release : undefined;
                if (this.gate) await this.show("required");
                else this.displayProgress();
            }
            if (!this.release) return;
            if (force) {
                if (!this.gate) await this.show("required");
            } else {
                void this.download();
            }
        } catch (error) {
            console.error("WorkChat update check failed", error);
            if (this.view && (!this.gate || !this.gate.isVisible())) app.quit();
        } finally {
            this.checking = false;
        }
    }

    private async show(view: UpdateView): Promise<void> {
        if (!this.release) return;
        this.view = view;
        if (!this.gate) {
            this.gate = new BrowserWindow({
                width: 448,
                height: 266,
                useContentSize: true,
                resizable: false,
                show: false,
                autoHideMenuBar: true,
                icon: await getIconPath(),
                webPreferences: {
                    preload: path.join(__dirname, "update-preload.cjs"),
                    contextIsolation: true,
                    sandbox: true,
                    nodeIntegration: false,
                    devTools: false,
                },
            });
            this.gate.setMenu(null);
            this.gate.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
            this.gate.webContents.on("will-navigate", (event) => event.preventDefault());
            // Remove every entry point to chat, including pop-outs and the tray.
            tray.destroy();
            for (const win of BrowserWindow.getAllWindows()) {
                if (win !== this.gate) win.destroy();
            }
        }
        const gate = this.gate;
        await gate.loadURL(
            "data:text/html;charset=utf-8," + encodeURIComponent(updatePage(view, this.release.version)),
        );
        if (gate.isDestroyed() || this.view !== view) return;
        gate.show();
        gate.focus();
        this.displayProgress();
    }

    private async installRequired(): Promise<void> {
        await this.show("downloading");
        await this.download();
    }

    private async download(): Promise<void> {
        const release = this.release;
        if (!release || this.transfer || this.restart || global.appQuitting) return;
        const transfer = new AbortController();
        this.transfer = transfer;
        try {
            this.progress = 0;
            this.displayProgress();
            const file = await downloadRelease(
                this.source,
                release,
                this.directory,
                request,
                (percent) => {
                    if (this.transfer !== transfer) return;
                    this.progress = percent;
                    this.displayProgress();
                },
                AbortSignal.any([transfer.signal, AbortSignal.timeout(30 * 60 * 1000)]),
            );
            if (this.transfer !== transfer || transfer.signal.aborted || global.appQuitting) return;
            // A mandatory policy may have arrived while an ordinary download was in progress.
            if (this.view && this.view !== "downloading") return;
            if (!app.isPackaged || !matchesRelease(file, release)) throw new Error("Invalid WorkChat installer");

            // Keep the current client open if Windows cannot start the installer.
            this.restart = true;
            this.progress = undefined;
            this.displayProgress();
            const child = spawn(file, ["/S", "--updated", "--force-run"], {
                detached: true,
                stdio: "ignore",
                windowsHide: true,
            });
            await once(child, "spawn");
            child.unref();
            console.log("WorkChat installer started, restarting", this.current, release.version);
            app.quit();
        } catch (error) {
            if (this.transfer !== transfer || global.appQuitting) return;
            this.restart = false;
            console.warn("WorkChat installer unavailable", error);
            if (this.view === "downloading") await this.show("failed");
        } finally {
            if (this.transfer === transfer) {
                this.transfer = undefined;
                this.progress = undefined;
                this.displayProgress();
            }
        }
    }

    private displayProgress(): void {
        if (global.appQuitting) return;
        if (this.gate) {
            if (this.gate.isDestroyed()) return;
            const percent = this.view === "downloading" ? this.progress : undefined;
            this.gate.setProgressBar(percent === undefined ? -1 : percent / 100);
            if (percent !== undefined) this.gate.webContents.send("workchat-update-progress", percent);
        } else {
            const message = this.restart
                ? _t("windows_update|ready")
                : this.progress !== undefined
                  ? _t("windows_update|download")
                  : "";
            global.mainWindow?.webContents.send("workchat-update-status", message, this.progress ?? null);
        }
    }
}
