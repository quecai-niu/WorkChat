/*
Modified by WorkChat, 2026-12-26.
Copyright 2025 New Vector Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import BaseAutoLaunch from "auto-launch";
import { app } from "electron";

import Store from "./store.js";
import { getConfig } from "./config.js";
import { getBuildConfig } from "./build-config.js";

export type AutoLaunchState = "enabled" | "minimised" | "disabled";

// Wrapper around auto-launch to get/set the `isHidden` option
export class AutoLaunch extends BaseAutoLaunch {
    private static internalInstance?: AutoLaunch;

    private get windowsWorkChat(): boolean {
        return process.platform === "win32" && app.isPackaged && getBuildConfig().appId === "org.company.workchat";
    }

    public static get instance(): AutoLaunch {
        if (!AutoLaunch.internalInstance) {
            if (!Store.instance) throw new Error("Store not initialized");
            AutoLaunch.internalInstance = new AutoLaunch({
                name: getConfig().brand,
                isHidden: Store.instance.get("openAtLoginMinimised"),
                mac: {
                    useLaunchAgent: true,
                },
            });
        }
        return AutoLaunch.internalInstance;
    }

    public async getState(): Promise<AutoLaunchState> {
        if (this.windowsWorkChat) {
            // Read the actual startup command, including Task Manager changes and the installer default.
            const { launchItems } = app.getLoginItemSettings({ path: process.execPath });
            const item = launchItems.find((entry) => entry.scope === "user" && entry.name === "WorkChat");
            if (!item?.enabled) return "disabled";
            return item.args.includes("--hidden") ? "minimised" : "enabled";
        }
        if (!(await this.isEnabled())) {
            return "disabled";
        }
        return this.opts.isHiddenOnLaunch ? "minimised" : "enabled";
    }

    public async setState(state: AutoLaunchState): Promise<void> {
        const openAtLoginMinimised = state === "minimised";
        if (this.windowsWorkChat) {
            app.setLoginItemSettings({
                name: "WorkChat",
                path: process.execPath,
                openAtLogin: state !== "disabled",
                args: openAtLoginMinimised ? ["--hidden"] : [],
            });
            return;
        }
        Store.instance?.set("openAtLoginMinimised", openAtLoginMinimised);
        this.opts.isHiddenOnLaunch = openAtLoginMinimised;

        if (state !== "disabled") {
            return this.enable();
        } else {
            return this.disable();
        }
    }
}
