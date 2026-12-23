/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";
import { type Room } from "matrix-js-sdk/src/matrix";

import { flushCaptureReports, observeChatWindow, saveChatWindow, shortcutSignal } from "./captureAudit";

const room = (request: ReturnType<typeof vi.fn>): Room =>
    ({
        roomId: "!room:lab.test",
        client: { getSafeUserId: () => "@alice:lab.test", http: { authedRequest: request } },
    }) as unknown as Room;

afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

it("logs only a completed save and retries offline with the same ID and no image or path", async () => {
    const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.stubGlobal("electron", { saveChatWindow: save });
    const request = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    const initial = room(request);
    await saveChatWindow(initial);
    expect(request).not.toHaveBeenCalled();
    await saveChatWindow(initial);
    expect(request).toHaveBeenCalledTimes(1);
    const payload = request.mock.calls[0][3];
    expect(payload).toEqual({
        id: expect.any(String),
        room_id: initial.roomId,
        occurred_ms: expect.any(Number),
        source: "app_save",
    });
    await flushCaptureReports(room(request).client);
    expect(request.mock.calls[1][3]).toEqual(payload);
    expect(localStorage.getItem("company.capture.v1.@alice:lab.test")).toBeNull();
});

it("classifies only supported signals, ignoring repeats, text and untrusted events", () => {
    expect(shortcutSignal(new KeyboardEvent("keyup", { key: "PrintScreen" }))).toBe("print_screen");
    expect(shortcutSignal(new KeyboardEvent("keydown", { code: "KeyS", metaKey: true, shiftKey: true }))).toBe(
        "windows_snip",
    );
    expect(shortcutSignal(new KeyboardEvent("keydown", { key: "PrintScreen", repeat: true }))).toBeUndefined();
    expect(shortcutSignal(new KeyboardEvent("keydown", { code: "KeyS", ctrlKey: true }))).toBeUndefined();
    const request = vi.fn();
    const stop = observeChatWindow(room(request));
    const e = new KeyboardEvent("keyup", { key: "PrintScreen" });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(request).not.toHaveBeenCalled();
    stop();
});
