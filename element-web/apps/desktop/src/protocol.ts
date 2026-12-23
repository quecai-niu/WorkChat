/*
Modified by WorkChat, 2026-12-23.
Copyright 2024 New Vector Ltd.
Copyright 2020 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { app, ipcMain } from "electron";
import { URL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

import { type Args, getArgsForProtocolRegistration } from "./args.js";

const LEGACY_PROTOCOL = "element";
const SEARCH_PARAM = "element-desktop-ssoid";
const STORE_FILE_NAME = "sso-sessions.json";

// we getPath userData before electron-main changes it, so this is the default value
const storePath = path.join(app.getPath("userData"), STORE_FILE_NAME);

export default class ProtocolHandler {
    private readonly store: Record<string, string> = {};
    private readonly sessionId: string;
    private pendingInvite?: string;

    public constructor(private readonly protocol: string) {
        if (process.platform === "darwin") {
            // Protocol handler for macos
            app.on("open-url", (ev, url) => {
                ev.preventDefault();
                this.handleDeeplink(url);
            });
        } else {
            // Protocol handler for win32/Linux
            app.on("second-instance", (ev, commandLine) => {
                const url = commandLine.find(this.checkArgIsUrl);
                if (url && this.checkArgIsUrl(url)) {
                    this.handleDeeplink(url);
                }
            });
        }

        this.store = this.readStore();
        this.sessionId = randomUUID();

        ipcMain.handle("getProtocol", this.onGetProtocol);
        if (this.isWorkChat) {
            ipcMain.handle("workchat-group-invite", (event, delivered?: string) => {
                const win = global.mainWindow;
                if (
                    !win ||
                    event.sender !== win.webContents ||
                    event.senderFrame !== win.webContents.mainFrame ||
                    !event.senderFrame.url.startsWith("vector://vector/webapp/")
                ) {
                    return;
                }
                if (delivered && delivered === this.pendingInvite) this.pendingInvite = undefined;
                return this.pendingInvite;
            });
        }
    }

    private get isWorkChat(): boolean {
        return this.protocol === "org.company.workchat" || this.protocol === "org.company.workchatlab";
    }

    private get inviteProtocol(): string {
        return this.protocol === "org.company.workchat" ? "workchat" : "workchatlab";
    }

    private inviteCode(arg: string): string | undefined {
        if (!this.isWorkChat || !arg.startsWith(this.inviteProtocol + "://join/")) return undefined;
        const code = arg.slice(this.inviteProtocol.length + 8);
        return code.length === 32 && /^[A-Za-z0-9_-]+$/.test(code) ? code : undefined;
    }

    private checkArgIsUrl = (arg: string): boolean => {
        return (
            arg.startsWith(`${this.protocol}:/`) ||
            (!this.isWorkChat && arg.startsWith(`${LEGACY_PROTOCOL}://`)) ||
            !!this.inviteCode(arg)
        );
    };

    private setAsDefaultProtocolClient(parsedArgs: Args): void {
        const args = getArgsForProtocolRegistration(parsedArgs);
        // Never give an unpacked validation profile ownership of installed sign-in or invitation links.
        if (this.isWorkChat && (parsedArgs.localConfigPath || args.includes("--profile-dir"))) return;
        if (app.isPackaged) {
            app.setAsDefaultProtocolClient(this.protocol, process.execPath, args);
            if (this.isWorkChat) app.setAsDefaultProtocolClient(this.inviteProtocol, process.execPath, args);
            else app.setAsDefaultProtocolClient(LEGACY_PROTOCOL, process.execPath, args);
        } else if (process.platform === "win32") {
            // on Mac/Linux this would just cause the electron binary to open
            // special handler for running without being packaged, e.g `electron .` by passing our app path to electron
            app.setAsDefaultProtocolClient(this.protocol, process.execPath, [app.getAppPath(), ...args]);
            if (!this.isWorkChat) {
                app.setAsDefaultProtocolClient(LEGACY_PROTOCOL, process.execPath, [app.getAppPath(), ...args]);
            }
        }
    }

    private readonly onGetProtocol = (): { protocol: string; sessionId: string } => {
        return {
            protocol: this.protocol,
            sessionId: this.sessionId,
        };
    };

    private handleDeeplink(url: string): boolean {
        const invite = this.inviteCode(url);
        if (invite) {
            // Keep the code out of URLs and SSO callbacks. Cold starts still load the normal login page.
            this.pendingInvite = invite;
            global.mainWindow?.webContents.send("workchat-group-ready");
            return false;
        }
        if (!global.mainWindow) return false;

        if (!URL.canParse(url)) return false;
        const parsed = new URL(url);
        if (
            this.isWorkChat &&
            (parsed.protocol !== `${this.protocol}:` ||
                parsed.host !== "vector" ||
                parsed.pathname !== "/webapp/" ||
                parsed.hash ||
                parsed.username ||
                parsed.password ||
                parsed.searchParams.size !== 2 ||
                parsed.searchParams.get(SEARCH_PARAM) !== this.sessionId ||
                !parsed.searchParams.get("loginToken"))
        ) {
            return false;
        }
        // sanity check: we only register for the one protocol, so we shouldn't
        // be getting anything else unless the user is forcing a URL to open
        // with the Element app.
        if (parsed.protocol !== `${this.protocol}:` && parsed.protocol !== `${LEGACY_PROTOCOL}:`) {
            console.log("Ignoring unexpected protocol: ", parsed.protocol);
            return false;
        }

        const urlToLoad = new URL("vector://vector/webapp/");
        // ignore anything other than the search (used for SSO login redirect)
        // and the hash (for general element deep links)
        // There's no reason to allow anything else, particularly other paths,
        // since this would allow things like the internal jitsi wrapper to
        // be loaded, which would get the app stuck on that page and generally
        // be a bit strange and confusing.
        urlToLoad.search = parsed.search;
        urlToLoad.hash = parsed.hash;

        if (!this.isWorkChat) console.log("Opening URL: ", urlToLoad.href);
        void global.mainWindow.loadURL(urlToLoad.href);
        return true;
    }

    private readStore(): Record<string, string> {
        try {
            const s = fs.readFileSync(storePath, { encoding: "utf8" });
            const o = JSON.parse(s);
            return typeof o === "object" ? o : {};
        } catch (e) {
            console.warn("Unable to read protocol store, starting with empty store: ", e);
            return {};
        }
    }

    private writeStore(): void {
        fs.writeFileSync(storePath, JSON.stringify(this.store));
    }

    /**
     * Initialises the ProtocolHandler
     * Registers the app as the default protocol client for deeplink handling.
     * Handles any deeplink passed in via args on app start.
     * Must be called after mainWindow is set up and any initial navigation is fired.
     * @returns whether a deeplink was present in args and navigated to.
     */
    public initialise(args: Args): boolean {
        this.setAsDefaultProtocolClient(args);

        const url = args.positional.find(this.checkArgIsUrl);
        const hasDeeplink = url ? this.handleDeeplink(url) : false;

        for (const key in this.store) {
            // ensure each instance only has one (the latest) session ID to prevent the file growing unbounded
            if (this.store[key] === args.userDataPath) {
                delete this.store[key];
                break;
            }
        }
        this.store[this.sessionId] = args.userDataPath;
        this.writeStore();

        return hasDeeplink;
    }

    public getProfileFromDeeplink(args: string[]): string | undefined {
        // check if we are passed a profile in the SSO callback url
        const deeplinkUrl = args.find(this.checkArgIsUrl);
        if (deeplinkUrl?.includes(SEARCH_PARAM) && URL.canParse(deeplinkUrl)) {
            const parsedUrl = new URL(deeplinkUrl);
            if (parsedUrl.protocol === `${this.protocol}:` || parsedUrl.protocol === `${LEGACY_PROTOCOL}:`) {
                const store = this.readStore();
                let sessionId = parsedUrl.searchParams.get(SEARCH_PARAM);
                if (!sessionId) {
                    // In OIDC, we must shuttle the value in the `state` param rather than `element-desktop-ssoid`
                    // We encode it as a suffix like `:element-desktop-ssoid:XXYYZZ`.
                    // The OIDC flow may have used response_mode=fragment or query, so we need to handle both cases.
                    let searchParams = parsedUrl.searchParams;
                    if (parsedUrl.hash.includes("=")) {
                        const [params] = parsedUrl.hash.substring(1).split("?", 2);
                        searchParams = new URLSearchParams(params);
                    }

                    const state = searchParams.get("state");
                    if (state) {
                        sessionId = state.split(`:${SEARCH_PARAM}:`)[1];
                    }
                }

                if (!sessionId) {
                    console.warn("Unable to read session ID in deeplink url:", deeplinkUrl);
                    return undefined;
                }

                console.log("Forwarding to profile:", store[sessionId]);
                return store[sessionId];
            }
        }
    }
}
