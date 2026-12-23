/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { _t } from "./language-helper.js";

export type UpdateView = "required" | "blocked" | "downloading" | "failed";

/** Local content for the separate, sandboxed update window. */
export function updatePage(view: UpdateView, version: string): string {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid update version");
    const [title, body] = {
        required: [_t("windows_update|required"), _t("windows_update|required_body")],
        blocked: [_t("windows_update|blocked"), _t("windows_update|blocked_body")],
        downloading: [_t("windows_update|installing"), _t("windows_update|installing_body")],
        failed: [_t("windows_update|failed"), _t("windows_update|failed_body")],
    }[view];
    const secondary = view === "required" ? _t("windows_update|decline") : _t("action|quit");
    const primary = view === "failed" ? _t("windows_update|retry") : _t("windows_update|install");
    const buttons = `<footer>
        <button value="${view === "required" ? "decline" : "quit"}">${secondary}</button>
        <button value="update" autofocus>${primary}</button>
    </footer>`;
    return `<!doctype html>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
    <title>${title}</title>
    <style>
        :root { color-scheme: light dark; font: 14px/1.6 "Segoe UI", "Microsoft YaHei UI", sans-serif; }
        body { margin: 24px; background: light-dark(#fff,#181e25); color: light-dark(#16252a,#f3f6fb); }
        header { display: flex; align-items: center; gap: 9px; font-size: 13px; }
        svg { background: #0dba8d; border-radius: 50%; }
        h1 { font-size: 21px; line-height: 1.4; margin: 16px 0 6px; }
        p { margin: 0; color: light-dark(#485664,#c0cad6); }
        footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 24px; }
        button { border: 0; border-radius: 8px; padding: 9px 18px; font: inherit; color: inherit;
            background: light-dark(#e8edf1,#343e49); cursor: pointer; }
        button[value="update"] { background: #37d3a6; color: #03251a; font-weight: 600; }
        button:hover { filter: brightness(1.1); }
        progress { width: 100%; height: 10px; accent-color: #16b887; margin-top: 24px; }
        output { display: block; text-align: right; font-variant-numeric: tabular-nums; }
    </style>
    <header>
        <svg width="25" height="25" viewBox="0 0 64 64" aria-hidden="true">
            <path d="M28 15a14 14 0 0 1 14 14M49 28a14 14 0 0 1-14 14M36 49a14 14 0 0 1-14-14M15 36a14 14 0 0 1 14-14"
                fill="none" stroke="white" stroke-width="5" stroke-linecap="round"/>
        </svg>WorkChat · ${_t("windows_update|version", { version })}
    </header>
    <main><h1>${title}</h1><p>${body}</p>
    ${view === "downloading" ? '<progress max="100"></progress><output></output>' : buttons}</main>`;
}
