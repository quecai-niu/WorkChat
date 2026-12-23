/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type BrowserWindow } from "electron";

import { WorkChatUpdater } from "./workchat-updater.js";

const fake = vi.hoisted(() => ({
    fetch: vi.fn(),
    download: vi.fn(),
    valid: vi.fn(),
    spawn: vi.fn(),
    quit: vi.fn(),
    relaunch: vi.fn(),
    load: vi.fn(),
    destroy: vi.fn(),
    status: vi.fn(),
    agent: vi.fn(),
    directory: "",
    frame: {},
    contents: {},
}));

vi.mock("node:child_process", () => ({ spawn: fake.spawn }));
vi.mock("./windows-release.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./windows-release.js")>()),
    fetchPolicy: fake.fetch,
    parsePolicy: (_source: unknown, text: string) => JSON.parse(text),
    downloadRelease: fake.download,
    matchesRelease: fake.valid,
}));
vi.mock("./icon.js", () => ({ getIconPath: async () => "icon.ico" }));
vi.mock("./tray.js", () => ({ destroy: vi.fn() }));
vi.mock("./language-helper.js", () => ({ _t: (key: string) => key }));
vi.mock("./update-view.js", () => ({ updatePage: (view: string) => view }));
vi.mock("electron", async () => {
    const { EventEmitter } = await import("node:events");
    return {
        app: Object.assign(new EventEmitter(), {
            getVersion: () => "1.12.38",
            getPath: () => fake.directory,
            isPackaged: true,
            quit: fake.quit,
            relaunch: fake.relaunch,
        }),
        ipcMain: new EventEmitter(),
        powerMonitor: new EventEmitter(),
        BrowserWindow: class {
            public static getAllWindows = (): object[] => [{ destroy: fake.destroy }];
            public webContents = Object.assign(new EventEmitter(), {
                setWindowOpenHandler: vi.fn(),
                mainFrame: fake.frame,
                send: vi.fn(),
            });
            public constructor() {
                fake.contents = this.webContents;
            }
            public loadURL = fake.load;
            public isDestroyed = (): boolean => false;
            public isVisible = (): boolean => true;
            public show = vi.fn();
            public focus = vi.fn();
            public setMenu = vi.fn();
            public setProgressBar = vi.fn();
        },
        session: {
            defaultSession: {
                setUserAgent: fake.agent,
                getUserAgent: () => "Default",
                webRequest: { onCompleted: vi.fn() },
            },
        },
    };
});
const { app, ipcMain, powerMonitor } = await import("electron");
const source = { appId: "test", origin: "https://example.org", key: "key" };
const release = { version: "1.12.39", size: 123, sha256: "a".repeat(64), signature: "signature" };
const optional = { release, minimum: null };
const mandatory = { release, minimum: release.version };

function choose(choice: string, sender = fake.contents): void {
    ipcMain.emit("workchat-update-choice", { sender, senderFrame: fake.frame }, choice);
}

function cleanup(): void {
    for (const emitter of [app, ipcMain, powerMonitor]) (emitter as EventEmitter).removeAllListeners();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    fake.directory = mkdtempSync(path.join(os.tmpdir(), "update-test-"));
    fake.valid.mockReturnValue(true);
    fake.spawn.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
        void Promise.resolve().then(() => child.emit("spawn"));
        return child;
    });
    fake.download.mockResolvedValue("verified.exe");
    global.appQuitting = false;
    global.mainWindow = { webContents: { send: fake.status } } as unknown as BrowserWindow;
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    global.mainWindow = null;
    rmSync(fake.directory, { recursive: true, force: true });
});

it("installs immediately after verification and quits once Windows starts the installer", async () => {
    const download = Promise.withResolvers<string>();
    fake.fetch.mockResolvedValue(optional);
    fake.download.mockReturnValueOnce(download.promise);
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    fake.spawn.mockReturnValueOnce(child);
    expect(await new WorkChatUpdater(source).start()).toBe(true);
    expect(fake.agent).toHaveBeenCalledWith("Default WorkChatDesktop/1.12.38");
    expect(fake.status).toHaveBeenCalledWith("workchat-update-status", "windows_update|download", 0);
    expect(fake.spawn).not.toHaveBeenCalled();
    download.resolve("verified.exe");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.valid).toHaveBeenCalledWith("verified.exe", release);
    expect(fake.status).toHaveBeenCalledWith("workchat-update-status", "windows_update|ready", null);
    expect(fake.spawn).toHaveBeenCalledWith("verified.exe", ["/S", "--updated", "--force-run"], expect.any(Object));
    expect(fake.quit).not.toHaveBeenCalled();
    child.emit("spawn");
    await vi.advanceTimersByTimeAsync(300000);
    expect(child.unref).toHaveBeenCalledOnce();
    expect(fake.quit).toHaveBeenCalledOnce();
    app.emit("will-quit");
    expect(fake.spawn).toHaveBeenCalledOnce();
    expect(fake.relaunch).not.toHaveBeenCalled();
});

it("does not start an installer when quitting during a download", async () => {
    const download = Promise.withResolvers<string>();
    fake.fetch.mockResolvedValue(optional);
    fake.download.mockReturnValueOnce(download.promise);
    await new WorkChatUpdater(source).start();
    app.emit("will-quit");
    download.resolve("verified.exe");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(fake.quit).not.toHaveBeenCalled();
});

it("refuses a file changed after downloading and leaves chat running", async () => {
    fake.fetch.mockResolvedValue(optional);
    fake.valid.mockReturnValue(false);
    await new WorkChatUpdater(source).start();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.valid).toHaveBeenCalledOnce();
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(fake.quit).not.toHaveBeenCalled();
});

it("keeps chat open on a Windows launch error and retries on the next check", async () => {
    const child = new EventEmitter();
    fake.fetch.mockResolvedValue(optional);
    fake.spawn.mockReturnValueOnce(child);
    await new WorkChatUpdater(source).start();
    child.emit("error", new Error("cannot launch"));
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.quit).not.toHaveBeenCalled();
    expect(fake.status).toHaveBeenLastCalledWith("workchat-update-status", "", null);
    await vi.advanceTimersByTimeAsync(300000);
    expect(fake.spawn).toHaveBeenCalledTimes(2);
    expect(fake.quit).toHaveBeenCalledOnce();
});

it("blocks on startup, ignores other renderers and stays blocked offline after refusal", async () => {
    fake.fetch.mockResolvedValueOnce(mandatory).mockRejectedValueOnce(new Error("offline"));
    expect(await new WorkChatUpdater(source).start()).toBe(false);
    expect(fake.load).toHaveBeenLastCalledWith(expect.stringMatching(/,required$/));
    choose("update", {});
    expect(fake.load).toHaveBeenCalledTimes(1);
    choose("decline");
    expect(fake.load).toHaveBeenLastCalledWith(expect.stringMatching(/,blocked$/));
    choose("quit");
    expect(fake.quit).toHaveBeenCalledTimes(1);
    expect(fake.download).not.toHaveBeenCalled();
    app.emit("will-quit");
    expect(fake.spawn).not.toHaveBeenCalled();
    cleanup();
    expect(await new WorkChatUpdater(source).start()).toBe(false);
});

it("requires consent when a live policy change overtakes the download, and honors cancellation", async () => {
    const download = Promise.withResolvers<string>();
    fake.download.mockReturnValueOnce(download.promise);
    fake.fetch.mockResolvedValueOnce(optional).mockResolvedValueOnce(mandatory).mockResolvedValueOnce(optional);
    await new WorkChatUpdater(source).start();
    await vi.advanceTimersByTimeAsync(300000);
    expect(fake.destroy).toHaveBeenCalledOnce();
    choose("decline");
    download.resolve("verified.exe");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(fake.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300000);
    expect(fake.relaunch).toHaveBeenCalledOnce();
    app.emit("will-quit");
    expect(fake.spawn).not.toHaveBeenCalled();
});

it("allows retry after a failed download and reopens after a confirmed mandatory update", async () => {
    fake.fetch.mockResolvedValue(mandatory);
    fake.download.mockRejectedValueOnce(new Error("interrupted"));
    await new WorkChatUpdater(source).start();
    choose("update");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.load).toHaveBeenLastCalledWith(expect.stringMatching(/,failed$/));
    expect(fake.quit).not.toHaveBeenCalled();
    choose("update");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.quit).toHaveBeenCalledOnce();
    app.emit("will-quit");
    expect(fake.spawn).toHaveBeenCalledWith("verified.exe", ["/S", "--updated", "--force-run"], expect.any(Object));
});
