/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { type MatrixClient, Method, type Room } from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";

import { companyApi } from "./managedChat";

type Signal = "print_screen" | "windows_snip";
interface Entry {
    id: string;
    room_id: string;
    occurred_ms: number;
    source: Signal | "app_save";
}

const sending = new WeakSet<MatrixClient>();
const queues = new WeakMap<MatrixClient, Entry[]>();

function key(client: MatrixClient): string {
    return "company.capture.v1." + client.getSafeUserId();
}

function queue(client: MatrixClient): Entry[] {
    let items = queues.get(client);
    if (!items) {
        items = [];
        try {
            const saved = JSON.parse(localStorage.getItem(key(client)) ?? "[]");
            if (Array.isArray(saved)) items = saved;
        } catch {
            logger.warn("Cannot load pending chat capture reports");
        }
        queues.set(client, items);
    }
    return items;
}

function persist(client: MatrixClient): void {
    const items = queue(client);
    try {
        if (items.length) localStorage.setItem(key(client), JSON.stringify(items));
        else localStorage.removeItem(key(client));
    } catch {
        logger.warn("Cannot persist pending chat capture reports");
    }
}

export async function flushCaptureReports(client: MatrixClient): Promise<void> {
    if (sending.has(client)) return;
    sending.add(client);
    try {
        const items = queue(client);
        while (items.length) {
            const { id, room_id, source, occurred_ms } = items[0];
            try {
                await client.http.authedRequest(
                    Method.Post,
                    "/capture",
                    undefined,
                    { id, room_id, source, occurred_ms },
                    { prefix: companyApi, localTimeoutMs: 10000 },
                );
            } catch (err) {
                const status = (err as { httpStatus?: number }).httpStatus;
                // A malformed record or a room we have left must not block the rest of the queue.
                if (status !== 400 && status !== 403) return;
                logger.warn("Rejected chat capture report", status);
            }
            items.shift();
            persist(client);
        }
    } finally {
        sending.delete(client);
    }
}

function record(room: Room, source: Entry["source"], time: number): void {
    const client = room.client;
    queue(client).push({ id: crypto.randomUUID(), room_id: room.roomId, occurred_ms: time, source });
    persist(client);
    void flushCaptureReports(client);
}

export async function saveChatWindow(room: Room): Promise<void> {
    const time = Date.now();
    if (await window.electron?.saveChatWindow?.()) record(room, "app_save", time);
}

export function shortcutSignal(event: KeyboardEvent): Signal | undefined {
    if (event.repeat) return;
    if (event.key === "PrintScreen" || event.code === "PrintScreen") return "print_screen";
    if (event.type === "keydown" && event.metaKey && event.shiftKey && event.code === "KeyS") return "windows_snip";
}

/** Only listen for trusted shortcut signals received by the active chat. Never intercept them. */
export function observeChatWindow(room: Room): () => void {
    let last = 0;
    const handler = (event: KeyboardEvent): void => {
        if (!event.isTrusted || !document.hasFocus() || document.hidden) return;
        const signal = shortcutSignal(event);
        const now = Date.now();
        if (!signal || now - last < 750) return;
        last = now;
        record(room, signal, now);
    };
    window.addEventListener("keydown", handler, true);
    window.addEventListener("keyup", handler, true);
    return () => {
        window.removeEventListener("keydown", handler, true);
        window.removeEventListener("keyup", handler, true);
    };
}

export function retryPendingCaptures(client: MatrixClient): () => void {
    const retry = (): void => void flushCaptureReports(client);
    retry();
    const timer = window.setInterval(retry, 30000);
    window.addEventListener("online", retry);
    return () => {
        window.clearInterval(timer);
        window.removeEventListener("online", retry);
    };
}
