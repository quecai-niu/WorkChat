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
    const request = vi.fn(async (_method, _path, _query, { event_ids: ids, seen }) => {
        for (const id of seen) visible.add(id);
        return { readers: Object.fromEntries(ids.map((id: string) => [id, visible.has(id) ? [me] : []])) };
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
    expect(request.mock.calls[0][3].seen).toEqual([]);
    store.reveal(roomId, "$two", true);
    store.reveal(roomId, "$two", true);
    await vi.advanceTimersByTimeAsync(60);
    expect(one).toHaveBeenLastCalledWith([]);
    expect(two).toHaveBeenLastCalledWith([me]);
    expect(receipt).not.toHaveBeenCalled();
    store.reveal(roomId, "$one", true);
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
    store.reveal(roomId, "$two", false);
    await vi.advanceTimersByTimeAsync(80);
    expect(8 - managedBadgeDiscount(room, total)).toBe(1);
    expect(8 - managedBadgeDiscount(room, NotificationCountType.Highlight)).toBe(0);
    const timeline = room.getLiveTimeline();
    vi.spyOn(timeline, "getPaginationToken").mockReturnValue("older");
    vi.spyOn(room, "getLiveTimeline").mockReturnValue(timeline);
    expect(8 - managedBadgeDiscount(room, total)).toBe(7);
    store.dispose();
});

it("keeps privacy on retry and does not deliver results into the next session", async () => {
    const { store, request } = setup();
    request.mockRejectedValueOnce(new Error("offline"));
    const listener = vi.fn();
    store.subscribe(roomId, "$one", listener);
    store.reveal(roomId, "$one", false);
    await vi.advanceTimersByTimeAsync(50);
    expect(listener).toHaveBeenLastCalledWith(null);
    store.reveal(roomId, "$one", true);
    store.refresh();
    await vi.advanceTimersByTimeAsync(60);
    expect(request.mock.calls[1][3]).toMatchObject({ seen: ["$one"], shared: false });
    expect(listener).toHaveBeenLastCalledWith([me]);
    store.dispose();
    await vi.advanceTimersByTimeAsync(10000);
    expect(request).toHaveBeenCalledTimes(2);
});

it("forgets the member list and pending reads when membership is revoked", async () => {
    const { store, request } = setup();
    const listener = vi.fn();
    store.subscribe(roomId, "$one", listener);
    await vi.advanceTimersByTimeAsync(80);
    expect(listener).toHaveBeenLastCalledWith([]);
    request.mockRejectedValueOnce(new HTTPError("forbidden", 403));
    store.reveal(roomId, "$one", true);
    await vi.advanceTimersByTimeAsync(30000);
    expect(listener).toHaveBeenLastCalledWith(null);
    expect(request).toHaveBeenCalledTimes(2);
    store.refresh();
    await vi.advanceTimersByTimeAsync(80);
    expect(request.mock.calls[2][3].seen).toEqual([]);
    store.dispose();
});

it("limits each batch to 100 and never exposes private reads alongside public ones", async () => {
    const { store, request } = setup();
    for (let i = 0; i < 101; i++) store.subscribe(roomId, "$" + i, vi.fn());
    store.reveal(roomId, "$0", true);
    store.reveal(roomId, "$1", false);
    await vi.advanceTimersByTimeAsync(110);
    const calls = request.mock.calls.map((call) => call[3]);
    expect(calls.every(({ event_ids: ids }) => ids.length <= 100)).toBe(true);
    expect(calls[0]).toMatchObject({ seen: ["$1"], shared: false });
    expect(calls[2]).toMatchObject({ seen: ["$0"], shared: true });
    store.dispose();
});
