/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createContext, createElement, type JSX } from "react";

import { graphemeSegmenter } from "./strings";

const fragment = /\u2063\u2063[\u2060\u2061\u2062\u2064]{11}\u2063/gu;
const period = 48;

/** Only the account in the authenticated screen response may supply these fragments. */
export const TextMarkContext = createContext<readonly string[] | undefined>(undefined);

export function validFragments(value: unknown): value is string[] {
    return (
        Array.isArray(value) &&
        value.length === 4 &&
        value.every((part) => typeof part === "string" && part.length === 14 && part.match(fragment)?.length === 1)
    );
}

/** Avoid passing another viewer's code along in a quote or a second copy. */
export function withoutMark(value: string): string {
    return value.replace(fragment, "");
}

/** Insert on grapheme boundaries rather than splitting emoji, combining marks, or surrogate pairs. */
export function markText(value: string, parts?: readonly string[]): string {
    if (!parts || !value.trim()) return value;
    const text = withoutMark(value);
    if (!text.trim()) return text;
    const characters = Array.from(graphemeSegmenter.segment(text), (v) => v.segment);
    for (let start = 0; start < characters.length; start += period) {
        const size = Math.min(period, characters.length - start);
        for (let i = 0; i < parts.length; i++) {
            const offset = Math.max(1, Math.floor((size * (i + 1)) / (parts.length + 1)));
            characters[start + offset - 1] += parts[i];
        }
    }
    return characters.join("");
}

/** Move glyphs inside equal-width cells. No extra printable text or spaces enter the clipboard. */
export function spaceText(text: string, parts?: readonly string[]): string | JSX.Element[] {
    if (!validFragments(parts) || !text.trim()) return text;
    const alphabet = "\u2060\u2061\u2062\u2064";
    const symbols = parts.map((part) => part.slice(3, -1)).join("");
    let index = 0;
    const runs: JSX.Element[] = [];
    let run = "";
    let previous = "";
    const flush = (): void => {
        if (run) runs.push(createElement("span", { key: runs.length, className: previous || undefined }, run));
        run = "";
    };
    for (const { segment } of graphemeSegmenter.segment(text)) {
        if (/^[\u2060-\u2064]$/u.test(segment)) {
            run += segment;
            continue;
        }
        let style = "";
        const wide = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。、！？：；（）“”《》]$/u.test(segment);
        if (wide || /^[a-zA-Z0-9]$/.test(segment)) {
            const value = alphabet.indexOf(symbols[Math.floor(index / 2)]);
            const shifted = (value >> (1 - (index % 2))) & 1;
            style = (wide ? "mx_ViewerSpacing" : "mx_ViewerSpacingLatin") + (shifted ? " mx_ViewerSpacing_shift" : "");
            index = (index + 1) % period;
        }
        if (style !== previous) flush();
        run += segment;
        previous = style;
    }
    flush();
    return runs.length ? runs : text;
}

/** Re-embed a complete tag on partial selections. Links, the composer and unrelated windows are untouched. */
export function markedSelection(): string | null {
    const selection = window.getSelection();
    const source = selection?.anchorNode;
    const parent = source instanceof Element ? source : source?.parentElement;
    const message = parent?.closest<HTMLElement>(".mx_ManagedMessage_body[data-text-mark]");
    if (!selection || selection.isCollapsed || !message || !message.contains(selection.focusNode)) return null;
    if (parent?.closest("pre, code, a, input, textarea, [contenteditable=true]")) return null;
    const parts = message.dataset.textMark?.match(fragment);
    if (!validFragments(parts)) return null;
    return markText(selection.toString(), parts);
}
