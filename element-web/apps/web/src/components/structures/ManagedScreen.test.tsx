/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "test-utils-rtl";
import { type MatrixClient } from "matrix-js-sdk/src/matrix";

import { ManagedScreen } from "./ManagedScreen";

afterEach(() => vi.unstubAllGlobals());

function mount(userId: string, tileSize?: number, bubble?: string): ReturnType<typeof render> {
    const textMark = Array.from("\u2060\u2061\u2062\u2064", (ch) => "\u2063\u2063" + ch.repeat(11) + "\u2063");
    const client = {
        getUserId: () => "@alice:lab.test",
        http: {
            authedRequest: vi.fn().mockResolvedValue({
                user_id: userId,
                png: "QQ==",
                tile_size: tileSize,
                bubble_png: bubble,
                text_mark: tileSize ? textMark : undefined,
            }),
        },
    } as unknown as MatrixClient;
    return render(<ManagedScreen client={client}>timeline</ManagedScreen>);
}

it("waits for the current account's image and acknowledgement and removes it on logout", async () => {
    const view = mount("@alice:lab.test");
    const img = await screen.findByTestId("screen-mark");
    expect(screen.queryByText("timeline")).toBeNull();
    fireEvent.load(img);
    fireEvent.click(screen.getByRole("button", { name: "I understand. Continue" }));
    expect(screen.getByText("timeline")).toBeTruthy();
    expect(img.style.pointerEvents).toBe("none");
    expect(img.style.opacity).toBe("1");
    view.unmount();
    expect(screen.queryByTestId("screen-mark")).toBeNull();
});

it("remembers confirmation across reloads and still waits for the account's mark", async () => {
    const workchatNotice = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    vi.stubGlobal("electron", { workchatNotice });
    const first = mount("@alice:lab.test");
    fireEvent.load(await screen.findByTestId("screen-mark"));
    fireEvent.click(await screen.findByRole("button", { name: "I understand. Continue" }));
    expect(workchatNotice).toHaveBeenCalledWith("@alice:lab.test", true);
    first.unmount();
    const pendingMark = Promise.withResolvers<{ user_id: string; png: string }>();
    const client = {
        getUserId: () => "@alice:lab.test",
        http: { authedRequest: () => pendingMark.promise },
    } as unknown as MatrixClient;
    render(<ManagedScreen client={client}>timeline</ManagedScreen>);
    await screen.findByRole("status");
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByText("timeline")).toBeNull();
    await act(async () => pendingMark.resolve({ user_id: "@alice:lab.test", png: "QQ==" }));
    fireEvent.load(await screen.findByTestId("screen-mark"));
    expect(await screen.findByText("timeline")).toBeTruthy();
    expect(workchatNotice).toHaveBeenCalledTimes(3);
});

it("does not flash the notice while loading or bypass verification after an error", async () => {
    const pending = Promise.withResolvers<boolean>();
    vi.stubGlobal("electron", { workchatNotice: () => pending.promise });
    mount("@alice:lab.test");
    fireEvent.error(await screen.findByTestId("screen-mark"));
    expect(screen.queryByRole("heading")).toBeNull();
    await act(async () => pending.resolve(true));
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("timeline")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
});

it("asks again if the profile cannot be read and accepts for this session if it cannot be written", async () => {
    vi.stubGlobal("electron", { workchatNotice: vi.fn().mockRejectedValue(new Error("read only")) });
    mount("@alice:lab.test");
    fireEvent.load(await screen.findByTestId("screen-mark"));
    fireEvent.click(await screen.findByRole("button", { name: "I understand. Continue" }));
    expect(await screen.findByText("timeline")).toBeTruthy();
});

it("repeats one tile at the negotiated size without a second stretched overlay", async () => {
    mount("@alice:lab.test", 352);
    const img = await screen.findByTestId("screen-mark");
    expect(img.style.opacity).toBe("0");
    expect(img.parentElement?.style.backgroundSize).toBe("352px");
    expect(img.parentElement?.style.backgroundRepeat).toBe("repeat");
    expect(img.parentElement?.style.backgroundImage).toContain("QQ==");
    try {
        for (const [scale, size] of [
            [1.25, 307],
            [1.5, 256],
            [2, 256],
            [1, 352],
        ]) {
            vi.stubGlobal("devicePixelRatio", scale);
            fireEvent(window, new Event("resize"));
            expect(img.parentElement?.style.backgroundSize).toBe(size + "px");
        }
    } finally {
        vi.unstubAllGlobals();
    }
    expect(screen.queryByText("timeline")).toBeNull();
});

it("waits for the 64px bubble mark before opening a marked room", async () => {
    const width = vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(64);
    const height = vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(64);
    try {
        const view = mount("@alice:lab.test", 352, "Qg==");
        fireEvent.load(await screen.findByTestId("screen-mark"));
        fireEvent.load(screen.getByTestId("bubble-mark"));
        expect(screen.queryByText("timeline")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "I understand. Continue" }));
        const room = screen.getByText("timeline");
        expect(room.classList.contains("mx_ManagedTimeline")).toBe(true);
        expect(room.style.getPropertyValue("--workchat-bubble-mark")).toContain("Qg==");
        view.unmount();
        expect(screen.queryByTestId("bubble-mark")).toBeNull();
    } finally {
        width.mockRestore();
        height.mockRestore();
    }
});

it("keeps messages closed if the supplied bubble mark has invalid dimensions", async () => {
    mount("@alice:lab.test", 352, "Qg==");
    fireEvent.load(await screen.findByTestId("screen-mark"));
    fireEvent.load(screen.getByTestId("bubble-mark"));
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("timeline")).toBeNull();
});

it("does not display the timeline when a different account's mark is returned", async () => {
    mount("@bob:lab.test");
    await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("timeline")).toBeNull();
    expect(screen.queryByTestId("screen-mark")).toBeNull();
});

it("shows background update progress without unmounting the conversation", async () => {
    const off = vi.fn();
    const onWindowsUpdate = vi.fn((_listener: (label: string, percent: number | null) => void) => off);
    vi.stubGlobal("electron", { onWindowsUpdate });
    try {
        const view = mount("@alice:lab.test");
        fireEvent.load(await screen.findByTestId("screen-mark"));
        fireEvent.click(screen.getByRole("button", { name: "I understand. Continue" }));
        const chat = screen.getByText("timeline");
        const listener = onWindowsUpdate.mock.calls.at(-1)![0];
        act(() => listener("Downloading", 37));
        expect(screen.getByRole("progressbar").getAttribute("value")).toBe("37");
        act(() => listener("Ready", null));
        expect(screen.getByText("Ready")).toBeTruthy();
        expect(screen.queryByRole("progressbar")).toBeNull();
        expect(screen.getByText("timeline")).toBe(chat);
        view.unmount();
        expect(off).toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});
