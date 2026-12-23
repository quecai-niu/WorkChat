/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { expect, describe, it, beforeEach, vi } from "vitest";
import { fs as memfs, vol } from "memfs";
import EventEmitter from "node:events";
import { app, ipcMain, type IpcMainInvokeEvent } from "electron";

import ProtocolHandler from "./protocol.js";

const TEST_PROTOCOL = "test.proto";
const TEST_SESSION_ID = "test_session_id";
const USER_DATA_DIR = "/Users/name/Library/Application Support/Element";

vi.mock("node:fs", () => ({ default: memfs }));
vi.mock("electron", () => {
    const emitter = new EventEmitter();

    return {
        app: {
            isPackaged: true,
            getPath: vi.fn().mockReturnValue("/Users/name/Library/Application Support/Element"),
            getAppPath: vi.fn().mockReturnValue("/bin/element-desktop"),
            setAsDefaultProtocolClient: vi.fn(),
            on: emitter.on.bind(emitter),
            emit: emitter.emit.bind(emitter),
            removeAllListeners: emitter.removeAllListeners.bind(emitter),
        },
        ipcMain: {
            handle: vi.fn(),
        },
    };
});

beforeEach(() => {
    // Reset the state of the in-memory fs
    vol.reset();
    // Clear the event emitter
    app.removeAllListeners();
});

describe("ProtocolHandler", () => {
    beforeEach(() => {
        vol.fromJSON(
            {
                "./sso-sessions.json": JSON.stringify({ [TEST_SESSION_ID]: USER_DATA_DIR }),
            },
            USER_DATA_DIR,
        );
    });

    describe("getProfileFromDeeplink", () => {
        const handler = new ProtocolHandler(TEST_PROTOCOL);

        it("should handle legacy SSO URIs", () => {
            expect(
                handler.getProfileFromDeeplink([
                    "Element.app",
                    `element://vector/webapp/?element-desktop-ssoid=${TEST_SESSION_ID}`,
                ]),
            ).toBe(USER_DATA_DIR);
        });

        it("should handle OIDC URIs with response_mode=query", () => {
            expect(
                handler.getProfileFromDeeplink([
                    "Element.app",
                    `${TEST_PROTOCOL}:/vector/webapp/?no_universal_links=true&code=DEADBEEF&state=foobar:element-desktop-ssoid:${TEST_SESSION_ID}`,
                ]),
            ).toBe(USER_DATA_DIR);
        });

        it("should handle OIDC URIs with response_mode=fragment", () => {
            expect(
                handler.getProfileFromDeeplink([
                    "Element.app",
                    `${TEST_PROTOCOL}:/vector/webapp/?no_universal_links=true#code=DEADBEEF&state=foobar:element-desktop-ssoid:${TEST_SESSION_ID}`,
                ]),
            ).toBe(USER_DATA_DIR);
        });

        it("should handle malformed OIDC URIs gracefully", () => {
            expect(
                handler.getProfileFromDeeplink([
                    "Element.app",
                    `${TEST_PROTOCOL}:/vector/webapp/?no_universal_links=true#code=DEADBEEF:element-desktop-ssoid:${TEST_SESSION_ID}`,
                ]),
            ).toBeUndefined();
        });

        it("should handle unrelated URIs gracefully", () => {
            expect(handler.getProfileFromDeeplink(["Element.app", `${TEST_PROTOCOL}:/vector/webapp/`])).toBeUndefined();
            expect(handler.getProfileFromDeeplink(["Element.app", `test.unrelated:/vector/webapp/`])).toBeUndefined();
        });
    });

    it.each(["darwin", "linux", "win32"] as const)("should handle deeplink on %s", (platform) => {
        vi.spyOn(process, "platform", "get").mockReturnValue(platform);
        vi.stubGlobal("mainWindow", {
            loadURL: vi.fn(),
        });

        const handler = new ProtocolHandler(TEST_PROTOCOL);
        expect(handler).toBeTruthy();

        const incomingUri = "test.proto:/#/room/#matrix:matrix.org";
        const expectedUri = "vector://vector/webapp/#/room/#matrix:matrix.org";

        if (platform === "darwin") {
            app.emit("open-url", new Event("test"), incomingUri);
        } else {
            app.emit("second-instance", new Event("test"), ["/path/to/app", incomingUri]);
        }

        expect(global.mainWindow!.loadURL).toHaveBeenCalledWith(expectedUri);
    });

    it("should safely deal with wrong protocol deeplinks", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        vi.stubGlobal("mainWindow", {
            loadURL: vi.fn(),
        });

        const handler = new ProtocolHandler(TEST_PROTOCOL);
        expect(handler).toBeTruthy();

        app.emit("open-url", new Event("test"), "random.proto:/#/room/#matrix:matrix.org");

        expect(global.mainWindow!.loadURL).not.toHaveBeenCalled();
    });

    describe("initialise", () => {
        beforeEach(() => {
            vi.spyOn(process, "execPath", "get").mockReturnValue("/bin/element-desktop");
        });

        it("only handles a WorkChat login token for its own running profile", () => {
            vi.spyOn(process, "platform", "get").mockReturnValue("win32");
            vi.stubGlobal("mainWindow", { loadURL: vi.fn() });
            vi.mocked(app.setAsDefaultProtocolClient).mockClear();
            const handler = new ProtocolHandler("org.company.workchat");
            handler.initialise({
                userDataPath: USER_DATA_DIR,
                devtools: false,
                update: false,
                hidden: false,
                positional: [],
            });
            expect(app.setAsDefaultProtocolClient).toHaveBeenCalledTimes(2);
            expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith("workchat", "/bin/element-desktop", [
                "--no-update",
            ]);
            const store = JSON.parse(memfs.readFileSync(USER_DATA_DIR + "/sso-sessions.json", "utf8").toString());
            const id = Object.keys(store).find((key) => key !== TEST_SESSION_ID);
            expect(id).toBeTruthy();
            const valid = `org.company.workchat://vector/webapp/?element-desktop-ssoid=${id}&loginToken=test`;
            const open = (url: string): void => {
                app.emit("second-instance", new Event("test"), ["/path/to/app", url]);
            };
            open(valid.replace("org.company.workchat", "element"));
            open(valid.replace(String(id), "different"));
            open(valid + "&extra=1");
            expect(global.mainWindow!.loadURL).not.toHaveBeenCalled();
            open(valid);
            expect(global.mainWindow!.loadURL).toHaveBeenCalledWith(valid.replace("org.company.workchat", "vector"));
        });

        it.each(["workchat", "workchatlab"])("holds %s invitations until the main chat is ready", (scheme) => {
            vi.spyOn(process, "platform", "get").mockReturnValue("win32");
            vi.mocked(ipcMain.handle).mockClear();
            const frame = { url: "vector://vector/webapp/" };
            const win = { webContents: { mainFrame: frame, send: vi.fn() }, loadURL: vi.fn() };
            vi.stubGlobal("mainWindow", win);
            const handler = new ProtocolHandler("org.company." + scheme);
            const receive = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === "workchat-group-invite")![1];
            const event = { sender: win.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
            const code = "aB9_-XYZ".repeat(4);
            const url = scheme + "://join/" + code;
            const opened = handler.initialise({
                userDataPath: USER_DATA_DIR,
                devtools: false,
                update: true,
                hidden: false,
                positional: [url],
            });
            expect(opened).toBe(false);
            expect(receive({ ...event, senderFrame: null })).toBeUndefined();
            expect(receive(event)).toBe(code);
            expect(receive(event, code)).toBeUndefined();
            const other = scheme === "workchat" ? "workchatlab" : "workchat";
            for (const bad of [
                other + "://join/" + code,
                "element://join/" + code,
                url + "?loginToken=bad",
                url + "#room",
                url + "/",
                url.slice(0, -1),
                url.replace("join/", "join/../join/"),
                url.replace("join/", "vector/webapp/"),
            ]) {
                app.emit("second-instance", {}, ["/bin/element-desktop", bad]);
                expect(receive(event)).toBeUndefined();
            }
            app.emit("second-instance", {}, ["/bin/element-desktop", url, "--flag"]);
            expect(receive(event)).toBe(code);
            expect(win.loadURL).not.toHaveBeenCalled();
            expect(win.webContents.send).toHaveBeenCalledTimes(2);
        });

        it("does not let packaged test profiles replace registered WorkChat links", () => {
            vi.mocked(app.setAsDefaultProtocolClient).mockClear();
            new ProtocolHandler("org.company.workchat").initialise({
                userDataPath: USER_DATA_DIR + "/isolated",
                devtools: false,
                update: false,
                hidden: true,
                positional: [],
            });
            expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
        });

        it("should set as default protocol client", () => {
            const handler = new ProtocolHandler(TEST_PROTOCOL);
            handler.initialise({
                userDataPath: USER_DATA_DIR,
                devtools: false,
                update: false,
                hidden: false,
                positional: ["/bin/element-desktop"],
            });

            const args = ["--no-update"];
            expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith(TEST_PROTOCOL, "/bin/element-desktop", args);
            expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith("element", "/bin/element-desktop", args);
        });

        it("should handle deeplink", () => {
            vi.stubGlobal("mainWindow", {
                loadURL: vi.fn(),
            });

            const handler = new ProtocolHandler(TEST_PROTOCOL);
            handler.initialise({
                userDataPath: "/data",
                devtools: false,
                update: false,
                hidden: false,
                positional: ["/bin/element-desktop", "test.proto:/#/room/#matrix:matrix.org"],
            });

            expect(global.mainWindow!.loadURL).toHaveBeenCalledWith("vector://vector/webapp/#/room/#matrix:matrix.org");
        });
    });
});
