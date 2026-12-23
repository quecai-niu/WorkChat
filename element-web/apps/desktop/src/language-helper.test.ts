/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 WorkChat contributors

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { expect, it, vi } from "vitest";

import { _t, AppLocalization } from "./language-helper.js";
import type Store from "./store.js";
import * as utils from "./utils.js";

it("uses the exact packaged menu filenames when switching languages", () => {
    const read = vi.spyOn(utils, "loadJsonFile");
    const store = { has: () => false, set: vi.fn() } as unknown as Store;
    const app = new AppLocalization({ components: [], store });
    try {
        app.setAppLocale("zh-hans");
        expect(read).toHaveBeenLastCalledWith(expect.any(String), "i18n", "strings", "zh_Hans.json");
        expect(_t("file_menu|label")).toBe("文件");
        app.setAppLocale("en");
        expect(read).toHaveBeenLastCalledWith(expect.any(String), "i18n", "strings", "en_EN.json");
        expect(_t("file_menu|label")).toBe("File");
    } finally {
        read.mockRestore();
    }
});
