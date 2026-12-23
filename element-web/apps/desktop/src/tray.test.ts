/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { EventEmitter } from "node:events";
import { expect, describe, it, beforeEach, afterEach, vi } from "vitest";
import { type BrowserWindow, ipcMain, Tray, nativeImage } from "electron";

import { getConfig } from "./config.js";

vi.mock("electron", async () => ({
    ipcMain: new (await import("node:events")).EventEmitter(),
    Tray: vi.fn(
        class {
            public setToolTip = vi.fn();
            public setImage = vi.fn();
            public destroy = vi.fn();
            public setContextMenu = vi.fn();
            public on = vi.fn();
        },
    ),
    Menu: {
        buildFromTemplate: vi.fn(),
    },
    nativeImage: {
        createFromPath: vi.fn(),
        createFromBitmap: vi.fn(),
    },
    app: {
        isPackaged: true,
    },
}));

vi.mock("./icon.js");
vi.mock("./config.js");

describe("create", () => {
    let create: () => Promise<void>;

    beforeEach(async () => {
        // The tray is disabled on macOS so test under win32
        vi.spyOn(process, "platform", "get").mockReturnValue("win32");
        ({ create } = await import("./tray.js"));
    });

    afterEach(async () => {
        (await import("./tray.js")).destroy();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("should use config.brand", async () => {
        vi.mocked(getConfig).mockReturnValue({ brand: "ChatApp", help_url: "HELP_URL", web_base_url: "WEB_BASE_URL" });
        await create();
        const tray = vi.mocked(Tray).mock.instances[0];
        expect(tray.setToolTip).toHaveBeenCalledWith("ChatApp");
    });

    it("blinks in place until focus or read, without accumulating timers or listeners", async () => {
        vi.useFakeTimers();
        const icon = { isEmpty: () => false } as Electron.NativeImage;
        const blank = { isEmpty: () => true } as Electron.NativeImage;
        vi.mocked(nativeImage.createFromPath).mockReturnValue(icon);
        vi.mocked(nativeImage.createFromBitmap).mockReturnValue(blank);
        vi.mocked(getConfig).mockReturnValue({
            company_chat: true,
            brand: "WorkChat",
            help_url: "HELP_URL",
            web_base_url: "WEB_BASE_URL",
        });
        const window = Object.assign(new EventEmitter(), {
            webContents: new EventEmitter(),
            isFocused: vi.fn(() => false),
            isVisible: vi.fn(() => true),
            isMinimized: vi.fn(() => false),
            isDestroyed: vi.fn(() => false),
            flashFrame: vi.fn(),
        });
        await create();
        const tray = vi.mocked(Tray).mock.instances.at(-1)!;
        const { watchUnreadMessages } = await import("./tray.js");
        watchUnreadMessages(window as unknown as BrowserWindow);
        const event = { sender: window.webContents };
        ipcMain.emit("setBadgeCount", { sender: {} }, 1);
        ipcMain.emit("setBadgeCount", event, 0, undefined, true);
        expect(window.flashFrame).not.toHaveBeenCalled();
        ipcMain.emit("setBadgeCount", event, 1);
        ipcMain.emit("loudNotification", event);
        ipcMain.emit("setBadgeCount", event, 2);
        expect(window.flashFrame.mock.calls).toEqual([[true]]);
        vi.advanceTimersByTime(580);
        expect(tray.setImage).toHaveBeenLastCalledWith(blank);
        vi.advanceTimersByTime(580);
        expect(tray.setImage).toHaveBeenLastCalledWith(icon);
        vi.advanceTimersByTime(580);
        window.emit("focus");
        expect(tray.setImage).toHaveBeenLastCalledWith(icon);
        expect(window.flashFrame).toHaveBeenLastCalledWith(false);
        expect(vi.getTimerCount()).toBe(0);
        window.isFocused.mockReturnValue(true);
        ipcMain.emit("loudNotification", event);
        expect(vi.getTimerCount()).toBe(0);
        window.isMinimized.mockReturnValue(true);
        ipcMain.emit("loudNotification", event);
        expect(vi.getTimerCount()).toBe(1);
        window.isMinimized.mockReturnValue(false);
        window.emit("restore");
        expect(vi.getTimerCount()).toBe(0);
        window.isVisible.mockReturnValue(false);
        ipcMain.emit("loudNotification", event);
        expect(vi.getTimerCount()).toBe(1);
        window.isVisible.mockReturnValue(true);
        window.emit("focus");
        window.isFocused.mockReturnValue(false);
        ipcMain.emit("setBadgeCount", event, 1);
        expect(vi.getTimerCount()).toBe(0);
        ipcMain.emit("loudNotification", event);
        expect(vi.getTimerCount()).toBe(1);
        ipcMain.emit("setBadgeCount", event, 0);
        expect(vi.getTimerCount()).toBe(0);
        ipcMain.emit("setBadgeCount", event, 1);
        window.emit("closed");
        expect(vi.getTimerCount()).toBe(0);
        expect(ipcMain.listenerCount("setBadgeCount")).toBe(0);
        expect(ipcMain.listenerCount("loudNotification")).toBe(0);
    });
});
