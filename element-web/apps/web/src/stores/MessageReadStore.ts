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
    type IContent,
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

type Listener = (readers: readonly string[] | null, expired: boolean) => void;

/** Held by the open bubble only. Never place the body on a synced Matrix event. */
export interface OpenMessage {
    content: IContent;
    imageUrl?: string;
    deadline: number;
    wallDeadline: number;
}

interface OpenResult {
    content?: IContent;
    remaining_ms?: number;
    image_revision?: string;
}

interface RoomState {
    listeners: Map<string, Set<Listener>>;
    readers: Map<string, readonly string[] | null>;
    expired: Set<string>;
    timer?: number;
    busy: boolean;
}

interface Result {
    readers: Record<string, string[]>;
    expired: string[];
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
        if (seen.has(event.getId() ?? "")) read++;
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
            state = { listeners: new Map(), readers: new Map(), expired: new Set(), busy: false };
            this.rooms.set(roomId, state);
        }
        const set = state.listeners.get(eventId) ?? new Set<Listener>();
        set.add(listener);
        state.listeners.set(eventId, set);
        if (state.readers.has(eventId)) listener(state.readers.get(eventId)!, state.expired.has(eventId));
        this.schedule(roomId, state, 60);
        return () => {
            set.delete(listener);
            if (!set.size) state.listeners.delete(eventId);
            this.release(roomId, state);
        };
    }

    /** A click always asks the server, even when the bubble was recently opened on this device. */
    public async open(
        roomId: string,
        eventId: string,
        shared: boolean,
        signal: AbortSignal,
    ): Promise<OpenMessage | null> {
        const state = this.rooms.get(roomId);
        if (!state?.listeners.has(eventId) || state.expired.has(eventId)) return null;
        const params = { room_id: roomId, event_id: eventId, shared };
        const opts = { prefix: companyApi, localTimeoutMs: 5000, abortSignal: signal };
        const check = (): void => {
            if (signal.aborted || this.rooms.get(roomId) !== state || !state.listeners.has(eventId)) {
                throw new Error("Message no longer mounted");
            }
        };
        const claim = (revision?: string): Promise<OpenResult> =>
            this.client.http.authedRequest(
                Method.Post,
                "/history",
                undefined,
                { ...params, action: "open", image_revision: revision },
                opts,
            );
        let url: string | undefined;
        try {
            let result = await claim();
            check();
            if (result.image_revision) {
                const revision = result.image_revision;
                const blob = await this.client.http.authedRequest<Blob>(
                    Method.Post,
                    "/history",
                    undefined,
                    { ...params, action: "image", image_revision: revision },
                    { ...opts, rawResponseBody: true, localTimeoutMs: 60000 },
                );
                check();
                const image = new Image();
                url = URL.createObjectURL(blob);
                image.src = url;
                await image.decode();
                check();
                if (!image.naturalWidth || document.hidden) throw new Error("Image not ready");
                result = await claim(revision);
                check();
            }
            const remaining = result.remaining_ms;
            if (remaining === 0 || state.expired.has(eventId)) {
                this.expire(roomId, eventId);
                return null;
            }
            if (
                !result.content ||
                typeof remaining !== "number" ||
                !Number.isFinite(remaining) ||
                remaining <= 0 ||
                remaining > 5000 ||
                result.image_revision
            ) {
                throw new Error("Missing or invalid viewing window");
            }
            const opened = {
                content: result.content,
                imageUrl: url,
                deadline: performance.now() + remaining,
                wallDeadline: Date.now() + remaining,
            };
            const readers = state.readers.get(eventId) ?? [];
            const me = this.client.getSafeUserId();
            if (!readers.includes(me)) {
                const next = [...readers, me];
                state.readers.set(eventId, next);
                state.listeners.get(eventId)?.forEach((listener) => listener(next, false));
            }
            this.updateBadge(roomId, state);
            void this.advanceNotifications(roomId, state).catch(() => this.refresh());
            url = undefined; // The mounted bubble owns the object URL until expiry.
            return opened;
        } finally {
            if (url) URL.revokeObjectURL(url);
        }
    }

    /** Expiry is irreversible for all copies of this event, including an open thread. */
    public expire(roomId: string, eventId: string): void {
        const state = this.rooms.get(roomId);
        if (!state || state.expired.has(eventId)) return;
        state.expired.add(eventId);
        state.listeners.get(eventId)?.forEach((listener) => listener(state.readers.get(eventId) ?? null, true));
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
        if (state.listeners.size) return false;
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
        if (document.hidden) return;
        state.busy = true;
        let failed = false;
        let denied = false;
        try {
            const ids = [...state.listeners.keys()];
            for (let i = 0; i < ids.length; i += 100) {
                const eventIds = ids.slice(i, i + 100);
                const result = await this.client.http.authedRequest<Result>(
                    Method.Post,
                    "/history",
                    undefined,
                    { action: "readers", room_id: roomId, event_ids: eventIds },
                    { prefix: companyApi, localTimeoutMs: 10000 },
                );
                if (this.rooms.get(roomId) !== state) return;
                for (const id of result.expired ?? []) this.expire(roomId, id);
                for (const id of eventIds) {
                    const next = result.readers[id] ?? null;
                    const old = state.readers.get(id);
                    // A poll started before a click must not undo the newly confirmed receipt.
                    const me = this.client.getSafeUserId();
                    if (next && old?.includes(me) && !next.includes(me)) continue;
                    if (next && old && next.length === old.length && next.every((v, j) => old[j] === v)) continue;
                    state.readers.set(id, next);
                    state.listeners.get(id)?.forEach((listener) => listener(next, state.expired.has(id)));
                }
            }
            this.updateBadge(roomId, state);
        } catch (error) {
            if (this.rooms.get(roomId) !== state) return;
            failed = true;
            denied = error instanceof HTTPError && [401, 403].includes(error.httpStatus ?? 0);
            if (denied) {
                // Access has been revoked. Do not replay old reads or keep showing a membership list.
                state.readers.clear();
                const room = this.client.getRoom(roomId);
                if (room) myReads.delete(room);
            }
            for (const [id, listeners] of state.listeners) {
                if (!state.readers.has(id)) listeners.forEach((listener) => listener(null, state.expired.has(id)));
            }
        } finally {
            state.busy = false;
            if (!this.release(roomId, state) && !denied) {
                this.schedule(roomId, state, failed ? 10000 : 5000);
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
            const id = event.getId();
            if (!id || !state.readers.get(id)?.includes(userId)) break;
            last = event;
        }
        if (last) await this.client.sendReadReceipt(last, ReceiptType.ReadPrivate);
    }
}

export const MessageReadContext = createContext<MessageReadStore | null>(null);
