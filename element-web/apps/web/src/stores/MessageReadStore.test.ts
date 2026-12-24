/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HTTPError, type MatrixClient, NotificationCountType, ReceiptType, type Room } from "matrix-js-sdk/src/matrix";

import { managedBadgeDiscount, MessageReadStore } from "./MessageReadStore";

const roomId = "!team:test";
const me = "@bob:test";

function setup(): {
    store: MessageReadStore;
    room: Room;
    request: ReturnType<typeof vi.fn>;
    receipt: ReturnType<typeof vi.fn>;
} {
    const visible = new Set<string>();
    const request = vi.fn(async (_method, _path, _query, { action, event_ids: ids, event_id: id }) => {
        if (action === "open") {
            visible.add(id);
            return { content: { body: "Message" }, remaining_ms: 5000 };
        }
        return {
            readers: Object.fromEntries(ids.map((key: string) => [key, visible.has(key) ? [me] : []])),
            expired: [],
        };
    });
    const receipt = vi.fn();
    const events = ["$one", "$two"].map((id) => ({
        getId: () => id,
        getSender: () => "@alice:test",
        getType: () => "m.room.message",
        isRedacted: () => false,
        isRelation: () => false,
        replacingEventId: () => undefined,
        getPushDetails: () => ({ actions: { notify: true, tweaks: { highlight: id === "$two" } } }),
    }));
    const room = {
        myUserId: me,
        getLiveTimeline: () => ({ getEvents: () => events, getPaginationToken: () => null }),
        getEventReadUpTo: () => null,
        getRoomUnreadNotificationCount: () => 8,
        emit: vi.fn(),
    } as unknown as Room;
    const client = {
        getSafeUserId: () => me,
        getRoom: () => room,
        http: { authedRequest: request },
        sendReadReceipt: receipt,
    } as unknown as MatrixClient;
    return { store: new MessageReadStore(client), room, request, receipt };
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

it("batches lookups without marking, preserves holes, and only advances the private marker after filling the gap", async () => {
    const { store, request, receipt } = setup();
    const one = vi.fn();
    const two = vi.fn();
    const first = store.subscribe(roomId, "$one", one);
    const second = store.subscribe(roomId, "$two", two);
    await vi.advanceTimersByTimeAsync(100);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][3]).toEqual({ action: "readers", room_id: roomId, event_ids: ["$one", "$two"] });
    await store.open(roomId, "$two", true, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(60);
    expect(one).toHaveBeenLastCalledWith([], false);
    expect(two).toHaveBeenLastCalledWith([me], false);
    expect(receipt).not.toHaveBeenCalled();
    await store.open(roomId, "$one", true, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(60);
    expect(receipt.mock.calls[0][0].getId()).toBe("$two");
    expect(receipt.mock.calls[0][1]).toBe(ReceiptType.ReadPrivate);
    first();
    second();
    await vi.advanceTimersByTimeAsync(10000);
    expect(request).toHaveBeenCalledTimes(3);
});

it("deducts cleared notifications and isolated reads without losing unread history outside the timeline", async () => {
    const { store, room } = setup();
    const total = NotificationCountType.Total;
    expect(managedBadgeDiscount(room, total)).toBe(0);
    store.subscribe(roomId, "$one", vi.fn());
    store.subscribe(roomId, "$two", vi.fn());
    await vi.advanceTimersByTimeAsync(80);
    expect(8 - managedBadgeDiscount(room, total)).toBe(2);
    await store.open(roomId, "$two", false, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(80);
    expect(8 - managedBadgeDiscount(room, total)).toBe(1);
    expect(8 - managedBadgeDiscount(room, NotificationCountType.Highlight)).toBe(0);
    const timeline = room.getLiveTimeline();
    vi.spyOn(timeline, "getPaginationToken").mockReturnValue("older");
    vi.spyOn(room, "getLiveTimeline").mockReturnValue(timeline);
    expect(8 - managedBadgeDiscount(room, total)).toBe(7);
    store.dispose();
});

it("never reopens a message in the background after a failed request", async () => {
    const { store, request } = setup();
    request.mockRejectedValueOnce(new Error("offline"));
    const listener = vi.fn();
    store.subscribe(roomId, "$one", listener);
    await expect(store.open(roomId, "$one", false, new AbortController().signal)).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(100);
    expect(request.mock.calls[0][3]).toMatchObject({ action: "open", event_id: "$one", shared: false });
    expect(request.mock.calls[1][3].action).toBe("readers");
    expect(listener).toHaveBeenLastCalledWith([], false);
    store.dispose();
    await vi.advanceTimersByTimeAsync(10000);
    expect(request).toHaveBeenCalledTimes(2);
});

it("forgets the member list when membership is revoked", async () => {
    const { store, request } = setup();
    const listener = vi.fn();
    store.subscribe(roomId, "$one", listener);
    await vi.advanceTimersByTimeAsync(80);
    expect(listener).toHaveBeenLastCalledWith([], false);
    request.mockRejectedValueOnce(new HTTPError("forbidden", 403));
    await vi.advanceTimersByTimeAsync(30000);
    expect(listener).toHaveBeenLastCalledWith(null, false);
    expect(request).toHaveBeenCalledTimes(2);
    store.dispose();
});

it("limits each read-only batch to 100", async () => {
    const { store, request } = setup();
    for (let i = 0; i < 101; i++) store.subscribe(roomId, "$" + i, vi.fn());
    await vi.advanceTimersByTimeAsync(110);
    const calls = request.mock.calls.map((call) => call[3]);
    expect(calls.map((call) => call.event_ids.length)).toEqual([100, 1]);
    expect(calls.every((call) => call.action === "readers")).toBe(true);
    store.dispose();
});

it("synchronises expiry from another device and never uses a cached body", async () => {
    const { store, request } = setup();
    const listener = vi.fn();
    request.mockResolvedValueOnce({ readers: { $one: [me] }, expired: ["$one"] });
    store.subscribe(roomId, "$one", listener);
    await vi.advanceTimersByTimeAsync(80);
    expect(listener).toHaveBeenLastCalledWith([me], true);
    expect(await store.open(roomId, "$one", true, new AbortController().signal)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    store.dispose();
});

it("uses only the remaining window and discards stale results on logout", async () => {
    const { store, request } = setup();
    store.subscribe(roomId, "$one", vi.fn());
    request.mockResolvedValueOnce({ content: { body: "Message" }, remaining_ms: 1260 });
    const message = await store.open(roomId, "$one", true, new AbortController().signal);
    expect(message?.wallDeadline).toBe(Date.now() + 1260);
    const late = store.open(roomId, "$one", true, new AbortController().signal);
    store.dispose();
    await expect(late).rejects.toThrow("no longer mounted");
});

it("refuses replies without an authorised deadline", async () => {
    const { store, request } = setup();
    store.subscribe(roomId, "$one", vi.fn());
    request.mockResolvedValueOnce({ content: { body: "Message" }, remaining_ms: 5001 });
    await expect(store.open(roomId, "$one", true, new AbortController().signal)).rejects.toThrow("invalid");
    store.dispose();
});
