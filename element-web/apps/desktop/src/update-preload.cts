/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

/// <reference lib="dom" />

import { ipcRenderer } from "electron";

// No main-window bridge or Node APIs are exposed to the update page.
window.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("button").forEach((button) => {
        button.addEventListener("click", () => ipcRenderer.send("workchat-update-choice", button.value));
    });
    const progress = document.querySelector("progress");
    const output = document.querySelector("output");
    if (progress && output) {
        ipcRenderer.on("workchat-update-progress", (_event, value: number) => {
            progress.value = value;
            output.textContent = value + "%";
        });
    }
});
