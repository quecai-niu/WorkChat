/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, expect, it } from "vitest";

import { markedSelection, markText, spaceText, validFragments, withoutMark } from "./messageMark";

const parts = Array.from("\u2060\u2061\u2062\u2064", (ch) => "\u2063\u2063" + ch.repeat(11) + "\u2063");

afterEach(() => {
    window.getSelection()?.removeAllRanges();
    document.body.replaceChildren();
});

it("uses only the current viewer's fragments without splitting a grapheme", () => {
    expect(validFragments(parts)).toBe(true);
    expect(validFragments(parts.slice(1))).toBe(false);
    expect(validFragments(["a", "b", "c", "d"])).toBe(false);
    for (const text of ["中文消息", "x", "hello world", "hi 👩🏽‍🔧", "e\u0301", "🌱"]) {
        const marked = markText(text, parts);
        expect(withoutMark(marked)).toBe(text);
        expect(markText(marked, parts)).toBe(marked);
        for (const part of parts) expect(marked).toContain(part);
    }
    expect(markText("hi 👩🏽‍🔧", parts)).toContain("👩🏽‍🔧");
    expect(markText("unmanaged")).toBe("unmanaged");
});

it("repeats both channels in long messages and preserves each original visible character", () => {
    const source = "文字间距".repeat(36);
    const marked = markText(source, parts);
    for (const part of parts) expect(marked.split(part)).toHaveLength(4);
    expect(withoutMark(marked)).toBe(source);
    expect(markText(marked, parts)).toBe(marked);
    const runs = spaceText(marked, parts);
    if (typeof runs === "string") throw new Error("Missing spacing");
    expect(runs.map((run) => run.props.children).join("")).toBe(marked);
    const bits = runs
        .map((run) =>
            (run.props.className.endsWith("_shift") ? "1" : "0").repeat(withoutMark(run.props.children).length),
        )
        .join("");
    expect(bits.length).toBe(144);
    expect(bits.slice(0, 48)).toBe(bits.slice(48, 96));
    expect(bits.slice(0, 48)).toBe(bits.slice(96));
    expect(bits).toContain("01");
    expect(spaceText("原文")).toBe("原文");
});

it("rebuilds a full mark for a partial selection only inside a single message", () => {
    const message = document.createElement("span");
    message.textContent = "新的会话";
    document.body.append(message);
    const range = document.createRange();
    range.setStart(message.firstChild!, 0);
    range.setEnd(message.firstChild!, 2);
    window.getSelection()!.addRange(range);
    expect(markedSelection()).toBeNull();
    message.className = "mx_ManagedMessage_body";
    message.dataset.textMark = parts.join("");
    expect(markedSelection()).toBe(markText("新的", parts));
});
