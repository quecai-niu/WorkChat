/*
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "electron";

import { AutoLaunch } from "./auto-launch.js";
import { getBuildConfig } from "./build-config.js";

vi.mock("electron", () => ({
    app: { isPackaged: true, getLoginItemSettings: vi.fn(), setLoginItemSettings: vi.fn() },
}));
vi.mock("./config.js", () => ({ getConfig: () => ({ brand: "WorkChat" }) }));
vi.mock("./store.js", () => ({ default: { instance: { get: () => true } } }));
vi.mock("./build-config.js", () => ({ getBuildConfig: vi.fn() }));

describe("Windows WorkChat startup", () => {
    const launcher = new AutoLaunch({ name: "WorkChat", path: process.execPath, isHidden: true });
    beforeEach(() => {
        vi.spyOn(process, "platform", "get").mockReturnValue("win32");
        vi.mocked(getBuildConfig).mockReturnValue({
            appId: "org.company.workchat",
            protocol: "workchat",
            windowsCertSubjectName: undefined,
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
    });

    it.each([
        ["enabled", true, []],
        ["minimised", true, ["--hidden"]],
        ["disabled", false, []],
    ] as const)("reads the Windows startup entry for %s without re-enabling it", async (state, enabled, args) => {
        vi.mocked(app.getLoginItemSettings).mockReturnValue({
            launchItems: [{ name: "WorkChat", path: process.execPath, scope: "user", enabled, args: [...args] }],
        } as Electron.LoginItemSettings);
        await expect(launcher.getState()).resolves.toBe(state);
        expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });

    it("leaves a removed entry off even after the client is reopened", async () => {
        vi.mocked(app.getLoginItemSettings).mockReturnValue({
            launchItems: [] as Electron.LaunchItems[],
        } as Electron.LoginItemSettings);
        await expect(launcher.getState()).resolves.toBe("disabled");
        expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });

    it.each(["enabled", "minimised", "disabled"] as const)("saves %s for the installed executable", async (state) => {
        await launcher.setState(state);
        expect(app.setLoginItemSettings).toHaveBeenCalledWith({
            name: "WorkChat",
            path: process.execPath,
            openAtLogin: state !== "disabled",
            args: state === "minimised" ? ["--hidden"] : [],
        });
    });

    it("keeps the lab package away from the production startup entry", async () => {
        vi.mocked(getBuildConfig).mockReturnValue({ ...getBuildConfig(), appId: "org.company.workchatlab" });
        vi.spyOn(launcher, "isEnabled").mockResolvedValue(false);
        await expect(launcher.getState()).resolves.toBe("disabled");
        expect(app.getLoginItemSettings).not.toHaveBeenCalled();
    });
});
