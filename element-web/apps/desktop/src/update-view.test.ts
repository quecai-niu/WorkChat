/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { expect, it, vi } from "vitest";

import { updatePage } from "./update-view.js";

vi.mock("./language-helper.js", () => ({ _t: (key: string) => key }));

it("offers updating or declining first, then only updating or quitting", () => {
    const prompt = updatePage("required", "1.12.39");
    expect(prompt).toContain('value="decline"');
    expect(prompt).toContain('value="update"');
    const paused = updatePage("blocked", "1.12.39");
    expect(paused).toContain('value="quit"');
    expect(paused).not.toContain('value="decline"');
    expect(updatePage("failed", "1.12.39")).toContain("windows_update|retry");
    expect(updatePage("downloading", "1.12.39")).toContain("<progress");
    expect(() => updatePage("required", "<script>")).toThrow();
});
