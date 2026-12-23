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
import { type MatrixClient, type MatrixEvent } from "matrix-js-sdk/src/matrix";

import MatrixClientContext from "../../../contexts/MatrixClientContext";
import { MessageReadContext, MessageReadStore } from "../../../stores/MessageReadStore";
import { installUsernames } from "../../../stores/Usernames";
import { ManagedMessage } from "./ManagedMessage";

function mount(own = false): { reveal: ReturnType<typeof vi.fn>; area: HTMLElement } {
    const client = {
        getUserId: () => "@bob:test",
        getRoom: () => ({ getMember: () => ({ name: "Sam" }) }),
    } as unknown as MatrixClient;
    const event = {
        getRoomId: () => "!test",
        getId: () => "$two",
        getSender: () => (own ? "@bob:test" : "@alice:test"),
        replacingEventId: () => undefined,
    } as unknown as MatrixEvent;
    const store = new MessageReadStore(client);
    const reveal = vi.fn();
    vi.spyOn(store, "reveal").mockImplementation(reveal);
    vi.spyOn(store, "subscribe").mockImplementation((_room, _event, listener) => {
        listener(["@a:test", "@b:test"]);
        return vi.fn();
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(
        <MatrixClientContext.Provider value={client}>
            <MessageReadContext.Provider value={store}>
                <ManagedMessage event={event}>
                    <span>Message</span>
                </ManagedMessage>
            </MessageReadContext.Provider>
        </MatrixClientContext.Provider>,
    );
    const area = screen.getByText("Hover to view").parentElement!;
    vi.spyOn(document, "elementFromPoint").mockReturnValue(area);
    return { area, reveal };
}

afterEach(() => vi.restoreAllMocks());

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

it("only acknowledges a painted bubble and hides it again on leave and window blur", async () => {
    const { area, reveal } = mount();
    const body = screen.getByText("Message").parentElement!;
    expect(body.getAttribute("aria-hidden")).toBe("true");
    expect(reveal).not.toHaveBeenCalled();
    expect(screen.getByText("Unread by you · Read by 2 people")).toBeTruthy();
    fireEvent.pointerMove(area);
    expect(body.getAttribute("aria-hidden")).toBe("false");
    await waitFor(() => expect(reveal).toHaveBeenCalledWith("!test", "$two", true));
    fireEvent.pointerLeave(area);
    expect(body.getAttribute("aria-hidden")).toBe("true");
    fireEvent.pointerMove(area);
    act(() => {
        window.dispatchEvent(new Event("blur"));
    });
    expect(body.getAttribute("aria-hidden")).toBe("true");
});

it("keeps the content covered when viewing the readers and never marks the sender", async () => {
    const { area, reveal } = mount(true);
    fireEvent.click(screen.getByText("Read by 2 people"));
    expect(screen.getByText("Sam：@a:test")).toBeTruthy();
    expect(screen.getByText("Hover to view")).toBeTruthy();
    fireEvent.pointerMove(area);
    await act(
        async () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    );
    expect(reveal).not.toHaveBeenCalled();
});

it("cancels an unpainted reveal and blocks inactive windows", async () => {
    const { area, reveal } = mount();
    fireEvent.pointerMove(area);
    fireEvent.pointerLeave(area);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    fireEvent.pointerMove(area);
    await act(
        async () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    );
    expect(screen.getByText("Hover to view")).toBeTruthy();
    expect(reveal).not.toHaveBeenCalled();
});
