/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "test-utils-rtl";
import { type MatrixClient, MatrixEvent } from "matrix-js-sdk/src/matrix";

import MatrixClientContext from "../../../contexts/MatrixClientContext";
import { MessageReadContext, MessageReadStore } from "../../../stores/MessageReadStore";
import { installUsernames } from "../../../stores/Usernames";
import { ManagedMessage } from "./ManagedMessage";

function mount(own = false): { reveal: ReturnType<typeof vi.fn>; area: HTMLElement; store: MessageReadStore } {
    const client = {
        getUserId: () => "@bob:test",
        getRoom: () => ({ getMember: () => ({ name: "Sam" }) }),
    } as unknown as MatrixClient;
    const event = new MatrixEvent({
        room_id: "!test",
        event_id: "$two",
        sender: own ? "@bob:test" : "@alice:test",
        type: "m.room.message",
        content: { msgtype: "m.text", body: own ? "My message" : "Covered" },
    });
    const store = new MessageReadStore(client);
    const reveal = vi.fn(async () => ({
        content: { body: "Message" },
        deadline: performance.now() + 5000,
        wallDeadline: Date.now() + 5000,
    }));
    vi.spyOn(store, "open").mockImplementation(reveal);
    const original = store.subscribe.bind(store);
    vi.spyOn(store, "subscribe").mockImplementation((room, id, listener) => {
        listener(["@a:test", "@b:test"], false);
        return original(room, id, listener);
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(
        <MatrixClientContext.Provider value={client}>
            <MessageReadContext.Provider value={store}>
                <ManagedMessage event={event}>{(shown) => <span>{shown.getContent().body}</span>}</ManagedMessage>
            </MessageReadContext.Provider>
        </MatrixClientContext.Provider>,
    );
    const area = screen.getByRole("button", { name: own ? "Click to view" : "Click to view for 5 seconds" });
    return { area, reveal, store };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it("distinguishes readers with the same nickname by their numeric username", () => {
    const client = { on: vi.fn(), off: vi.fn() } as unknown as MatrixClient;
    const clear = installUsernames(client, { "@a:test": "5061728394", "@b:test": "3928461570" });
    try {
        mount(true);
        fireEvent.click(screen.getByText("Read by 2 people"));
        expect(screen.getByText("Sam：5061728394")).toBeTruthy();
        expect(screen.getByText("Sam：3928461570")).toBeTruthy();
        expect(screen.queryByText(/@.*:test/)).toBeNull();
    } finally {
        clear();
    }
});

it("requires a left click and removes the body after five seconds without extending on hover or repeat clicks", async () => {
    vi.useFakeTimers();
    const { area, reveal } = mount();
    expect(screen.getByText("Unread by you · Read by 2 people")).toBeTruthy();
    fireEvent.pointerMove(area);
    fireEvent.pointerDown(area);
    fireEvent.click(area, { button: 2 });
    expect(screen.queryByText("Message")).toBeNull();
    expect(reveal).not.toHaveBeenCalled();
    await act(async () => {
        fireEvent.click(area);
    });
    expect(reveal).toHaveBeenCalledWith("!test", "$two", true, expect.anything());
    const body = screen.getByText("Message");
    fireEvent.pointerLeave(body);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    fireEvent.click(body);
    expect(screen.getByRole("timer").textContent).toContain("2");
    await act(async () => vi.advanceTimersByTimeAsync(1999));
    expect(screen.getByText("Message")).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.queryByText("Message")).toBeNull();
    fireEvent.click(screen.getByText("Message expired"));
    expect(reveal).toHaveBeenCalledTimes(1);
});

it("allows the sender to show and hide their message without a receipt or timer", () => {
    const { area, reveal } = mount(true);
    fireEvent.click(screen.getByText("Read by 2 people"));
    expect(screen.getByText("Sam：@a:test")).toBeTruthy();
    expect(screen.queryByText("My message")).toBeNull();
    fireEvent.click(area);
    expect(screen.getByText("My message")).toBeTruthy();
    expect(screen.queryByRole("timer")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByText("My message")).toBeNull();
    expect(reveal).not.toHaveBeenCalled();
});

it("keeps the body out of the DOM on failure and allows an explicit retry", async () => {
    const { area, reveal } = mount();
    reveal.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(area);
    await waitFor(() => expect(screen.getByText("Failed to load. Click to retry")).toBeTruthy());
    expect(screen.queryByText("Message")).toBeNull();
    fireEvent.click(screen.getByText("Failed to load. Click to retry"));
    await waitFor(() => expect(screen.getByText("Message")).toBeTruthy());
});

it("removes an image and its caption together when the server reports expiry", async () => {
    const { area, store, reveal } = mount();
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    reveal.mockResolvedValueOnce({
        content: { body: "Image caption", filename: "demo.png" },
        imageUrl: "blob:test",
        deadline: performance.now() + 5000,
        wallDeadline: Date.now() + 5000,
    });
    await act(async () => {
        fireEvent.click(area);
    });
    expect(screen.getByAltText("demo.png")).toBeTruthy();
    expect(screen.getByText("Image caption")).toBeTruthy();
    act(() => store.expire("!test", "$two"));
    expect(screen.queryByAltText("demo.png")).toBeNull();
    expect(screen.queryByText("Image caption")).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:test");
});

it("closes immediately on server expiry", async () => {
    const { area, store } = mount();
    await act(async () => {
        fireEvent.click(area);
    });
    act(() => store.expire("!test", "$two"));
    expect(screen.getByText("Message expired")).toBeTruthy();
    expect(screen.queryByText("Message")).toBeNull();
});
