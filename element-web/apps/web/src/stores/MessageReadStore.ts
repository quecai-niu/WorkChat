/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createContext } from "react";
import {
    Direction,
    HTTPError,
    type MatrixClient,
    type MatrixEvent,
    Method,
    NotificationCountType,
    ReceiptType,
    RelationType,
    type Room,
    RoomEvent,
} from "matrix-js-sdk/src/matrix";

import { companyApi } from "../utils/managedChat";

type Listener = (readers: readonly string[] | null) => void;

interface RoomState {
    listeners: Map<string, Set<Listener>>;
    readers: Map<string, readonly string[] | null>;
    pending: Map<string, boolean>;
    timer?: number;
    busy: boolean;
}

interface Result {
    readers: Record<string, string[]>;
}

const myReads = new WeakMap<Room, Set<string>>();
const messageTypes = new Set([
    "m.room.message",
    "m.sticker",
    "m.poll.start",
    "org.matrix.msc3381.poll.start",
    "m.poll.end",
    "org.matrix.msc3381.poll.end",
]);

function incoming(event: MatrixEvent, userId: string): boolean {
    return (
        messageTypes.has(event.getType()) &&
        event.getSender() !== userId &&
        !event.isRedacted() &&
        !event.isRelation(RelationType.Replace)
    );
}

/** Only discount confirmed reads in the room timeline. Preserve other threads and unloaded history. */
export function managedBadgeDiscount(room: Room, type: NotificationCountType): number {
    const seen = myReads.get(room);
    if (!seen) return 0;
    const count = room.getRoomUnreadNotificationCount(type);
    if (!count) return 0;
    const timeline = room.getLiveTimeline();
    const previous = room.getEventReadUpTo(room.myUserId, true);
    let complete = !timeline.getPaginationToken(Direction.Backward);
    let read = 0;
    let unread = 0;
    const events = timeline.getEvents();
    for (let i = events.length - 1; i >= 0; --i) {
        const event = events[i];
        if (event.getId() === previous) {
            complete = true;
            break;
        }
        if (!incoming(event, room.myUserId)) continue;
        const actions = event.getPushDetails().actions;
        if (actions && !actions.notify) continue;
        if (type === NotificationCountType.Highlight && !actions?.tweaks.highlight) continue;
        if (seen.has(event.replacingEventId() ?? event.getId() ?? "")) read++;
        else if (++unread >= count) return 0;
    }
    return complete ? Math.max(0, count - unread) : Math.min(read, count);
}

/** One instance per signed-in client. Subscribing to the timeline never creates a receipt. */
export class MessageReadStore {
    private readonly rooms = new Map<string, RoomState>();

    public constructor(private readonly client: MatrixClient) {}

    public subscribe(roomId: string, eventId: string, listener: Listener): () => void {
        let state = this.rooms.get(roomId);
        if (!state) {
            state = { listeners: new Map(), readers: new Map(), pending: new Map(), busy: false };
            this.rooms.set(roomId, state);
        }
        const set = state.listeners.get(eventId) ?? new Set<Listener>();
        set.add(listener);
        state.listeners.set(eventId, set);
        if (state.readers.has(eventId)) listener(state.readers.get(eventId)!);
        this.schedule(roomId, state, 60);
        return () => {
            set.delete(listener);
            if (!set.size) state.listeners.delete(eventId);
            this.release(roomId, state);
        };
    }

    /** Record only a rendered message. Never turn a private receipt into a public one on retry. */
    public reveal(roomId: string, eventId: string, shared: boolean): void {
        const state = this.rooms.get(roomId);
        if (!state?.listeners.has(eventId) || state.pending.has(eventId)) return;
        if (state.readers.get(eventId)?.includes(this.client.getSafeUserId())) return;
        state.pending.set(eventId, shared);
        this.schedule(roomId, state, 30);
    }

    public refresh = (): void => {
        for (const [roomId, state] of this.rooms) this.schedule(roomId, state, 50);
    };

    public dispose(): void {
        for (const state of this.rooms.values()) window.clearTimeout(state.timer);
        this.rooms.clear();
    }

    private release(roomId: string, state: RoomState): boolean {
        if (this.rooms.get(roomId) !== state) return true;
        if (state.listeners.size || state.pending.size) return false;
        window.clearTimeout(state.timer);
        this.rooms.delete(roomId);
        return true;
    }

    private schedule(roomId: string, state: RoomState, delay: number): void {
        if (state.busy) return;
        window.clearTimeout(state.timer);
        state.timer = window.setTimeout(() => void this.poll(roomId, state), delay);
    }

    private async poll(roomId: string, state: RoomState): Promise<void> {
        if (this.release(roomId, state)) return;
        if (!state.pending.size && document.hidden) return;
        state.busy = true;
        let failed = false;
        let denied = false;
        let acknowledged = false;
        try {
            const ids = [...new Set([...state.pending.keys(), ...state.listeners.keys()])];
            for (let i = 0; i < ids.length; i += 100) {
                const eventIds = ids.slice(i, i + 100);
                const shared = eventIds.every((id) => state.pending.get(id) !== false);
                const seen = eventIds.filter((id) => state.pending.get(id) === shared);
                const result = await this.client.http.authedRequest<Result>(
                    Method.Post,
                    "/history",
                    undefined,
                    { action: "readers", room_id: roomId, event_ids: eventIds, seen, shared },
                    { prefix: companyApi, localTimeoutMs: 10000 },
                );
                if (this.rooms.get(roomId) !== state) return;
                for (const id of seen) state.pending.delete(id);
                for (const id of eventIds) {
                    const next = result.readers[id] ?? null;
                    const old = state.readers.get(id);
                    if (next && old && next.length === old.length && next.every((v, j) => old[j] === v)) continue;
                    state.readers.set(id, next);
                    state.listeners.get(id)?.forEach((listener) => listener(next));
                }
                if (seen.length) acknowledged = true;
            }
            this.updateBadge(roomId, state);
            if (acknowledged) await this.advanceNotifications(roomId, state);
        } catch (error) {
            if (this.rooms.get(roomId) !== state) return;
            failed = true;
            denied = error instanceof HTTPError && [401, 403].includes(error.httpStatus ?? 0);
            if (denied) {
                // Access has been revoked. Do not replay old reads or keep showing a membership list.
                state.pending.clear();
                state.readers.clear();
                const room = this.client.getRoom(roomId);
                if (room) myReads.delete(room);
            }
            for (const [id, listeners] of state.listeners) {
                if (!state.readers.has(id)) listeners.forEach((listener) => listener(null));
            }
        } finally {
            state.busy = false;
            if (!this.release(roomId, state) && !denied) {
                this.schedule(roomId, state, failed ? 10000 : state.pending.size ? 30 : 5000);
            }
        }
    }

    private updateBadge(roomId: string, state: RoomState): void {
        const room = this.client.getRoom(roomId);
        if (!room) return;
        const seen = myReads.get(room) ?? new Set<string>();
        const userId = this.client.getSafeUserId();
        let changed = !myReads.has(room);
        for (const [id, readers] of state.readers) {
            if (!readers || !readers.includes(userId) || seen.has(id)) continue;
            seen.add(id);
            changed = true;
        }
        if (!changed) return;
        myReads.set(room, seen);
        room.emit(RoomEvent.UnreadNotifications);
    }

    /** Matrix only has a contiguous marker. Do not move it past any skipped message. */
    private async advanceNotifications(roomId: string, state: RoomState): Promise<void> {
        const room = this.client.getRoom(roomId);
        if (!room) return;
        const userId = this.client.getSafeUserId();
        const events = room.getLiveTimeline().getEvents();
        const previous = room.getEventReadUpTo(userId, true);
        const start = events.findIndex((event) => event.getId() === previous);
        if (previous && start < 0) return;
        let last;
        for (const event of events.slice(start + 1)) {
            if (!incoming(event, userId)) continue;
            const id = event.replacingEventId() ?? event.getId();
            if (!id || !state.readers.get(id)?.includes(userId)) break;
            last = event;
        }
        if (last) await this.client.sendReadReceipt(last, ReceiptType.ReadPrivate);
    }
}

export const MessageReadContext = createContext<MessageReadStore | null>(null);
