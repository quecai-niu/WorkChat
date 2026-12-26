/*
Modified by WorkChat, 2026-12-23.
Copyright 2024 New Vector Ltd.
Copyright 2018, 2019 , 2021 New Vector Ltd

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// This file is compiled to CommonJS rather than ESM otherwise the browser chokes on the import statement.

import { ipcRenderer, contextBridge, type IpcRendererEvent } from "electron";
import type { ConfigOptions } from "./config.js" with { "resolution-mode": "import" };
import type { X509Api } from "shared-types" with { "resolution-mode": "import" };

// Expose only expected IPC wrapper APIs to the renderer process to avoid
// handing out generalised messaging access.

const CHANNELS = [
    "app_onAction",
    "before-quit",
    "check_updates",
    "install_update",
    "ipcCall",
    "ipcReply",
    "loudNotification",
    "preferences",
    "seshat",
    "seshatReply",
    "setBadgeCount",
    "update-downloaded",
    "userDownloadCompleted",
    "userDownloadAction",
    "openDesktopCapturerSourcePicker",
    "userAccessToken",
    "homeserverUrl",
    "serverSupportedVersions",
    "showToast",
    "widgetPermissionRequest",
    "widgetPermissionResponse",
];

contextBridge.exposeInMainWorld("electron", {
    on(channel: string, listener: (event: IpcRendererEvent, ...args: any[]) => void): void {
        if (!CHANNELS.includes(channel)) {
            console.error(`Unknown IPC channel ${channel} ignored`);
            return;
        }
        ipcRenderer.on(channel, listener);
    },
    send(channel: string, ...args: any[]): void {
        if (!CHANNELS.includes(channel)) {
            console.error(`Unknown IPC channel ${channel} ignored`);
            return;
        }
        ipcRenderer.send(channel, ...args);
    },

    async initialise(): Promise<{
        protocol: string;
        sessionId: string;
        config: ConfigOptions;
        supportedSettings: Record<string, boolean>;
        /**
         * Do we need to render badge overlays for new notifications?
         */
        supportsBadgeOverlay: boolean;
    }> {
        ipcRenderer.emit("initialise");
        const [{ protocol, sessionId }, config, supportedSettings] = await Promise.all([
            ipcRenderer.invoke("getProtocol"),
            ipcRenderer.invoke("getConfig"),
            ipcRenderer.invoke("getSupportedSettings"),
        ]);
        return { protocol, sessionId, config, supportedSettings, supportsBadgeOverlay: process.platform === "win32" };
    },

    async setSettingValue(settingName: string, value: any): Promise<void> {
        return ipcRenderer.invoke("setSettingValue", settingName, value);
    },
    async getSettingValue(settingName: string): Promise<any> {
        return ipcRenderer.invoke("getSettingValue", settingName);
    },

    // Logs
    async getMainProcessLogs(): Promise<string> {
        return ipcRenderer.invoke("getMainProcessLogs");
    },

    onGroupInvitePending(listener: () => void): () => void {
        // The sign-in card may show a hint, but must not consume or forward the invitation.
        let active = true;
        const pending = (): void => {
            if (active) listener();
        };
        ipcRenderer.on("workchat-group-ready", pending);
        void ipcRenderer.invoke("workchat-group-invite").then((code) => {
            if (code) pending();
        });
        return () => {
            active = false;
            ipcRenderer.off("workchat-group-ready", pending);
        };
    },

    onGroupInvite(listener: (code: string) => void): () => void {
        let active = true;
        let last: string | undefined;
        const read = async (): Promise<void> => {
            const code: string | undefined = await ipcRenderer.invoke("workchat-group-invite");
            if (!active || !code || last === code) return;
            last = code;
            listener(code);
            await ipcRenderer.invoke("workchat-group-invite", code);
            last = undefined;
        };
        ipcRenderer.on("workchat-group-ready", read);
        void read();
        return () => {
            active = false;
            ipcRenderer.off("workchat-group-ready", read);
        };
    },

    async workchatNotice(userId: string, acknowledge = false): Promise<boolean> {
        return ipcRenderer.invoke("workchat-notice", userId, acknowledge);
    },

    async saveChatWindow(): Promise<boolean> {
        return ipcRenderer.invoke("saveChatWindow");
    },

    onWindowsUpdate(listener: (message: string, percent: number | null) => void): () => void {
        const display = (_event: IpcRendererEvent, message: string, percent: number | null): void => {
            listener(message, percent);
        };
        ipcRenderer.on("workchat-update-status", display);
        ipcRenderer.send("workchat-update-current");
        return () => ipcRenderer.off("workchat-update-status", display);
    },

    // X.509 hardware-key IPC
    x509: {
        getUserCertificate: () => ipcRenderer.invoke("x509", "getUserCertificate"),
        listHardwareKeys: () => ipcRenderer.invoke("x509", "listHardwareKeys"),
        getKeyState: (serialNumber: string) => ipcRenderer.invoke("x509", "getKeyState", serialNumber),
        logIntoKey: (serialNumber: string, pin: string) => ipcRenderer.invoke("x509", "logIntoKey", serialNumber, pin),
        signData: (serialNumber: string, data: Uint8Array) =>
            ipcRenderer.invoke("x509", "signData", serialNumber, data),
    } satisfies X509Api,
});
