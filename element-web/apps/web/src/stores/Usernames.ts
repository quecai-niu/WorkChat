/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { useCallback, useSyncExternalStore } from "react";
import { type MatrixClient, Method, type RoomMember, RoomMemberEvent } from "matrix-js-sdk/src/matrix";

import { companyApi } from "../utils/managedChat";

type Directory = Awaited<ReturnType<MatrixClient["searchUserDirectory"]>>;
type Listener = () => void;
const number = /^[1-9][0-9]{9}$/;

/** Scope the display cache to the active WorkChat session, including dialogs mounted outside the timeline. */
class Usernames {
    public readonly names = new Map<string, string>();
    public readonly listeners = new Map<string, Set<Listener>>();
    private readonly queued = new Set<string>();
    private readonly pending = new Set<string>();

    public constructor(public readonly client: MatrixClient) {}

    public remember(entries: Record<string, string>): void {
        for (const [id, value] of Object.entries(entries)) {
            if (!number.test(value) || !id.startsWith("@") || this.names.has(id)) continue;
            this.names.set(id, value);
            this.listeners.get(id)?.forEach((listener) => listener());
        }
    }

    public onMember = (_event: unknown, member: RoomMember): void => this.request(member.userId);

    public request(id: string): void {
        if (!id.startsWith("@") || this.names.has(id) || this.pending.has(id)) return;
        if (!id.endsWith(":" + this.client.getDomain())) return;
        if (!this.queued.size) queueMicrotask(() => void this.load());
        this.queued.add(id);
    }

    private async load(): Promise<void> {
        const all = Array.from(this.queued);
        this.queued.clear();
        all.forEach((id) => this.pending.add(id));
        for (let i = 0; i < all.length && current === this; i += 100) {
            const ids = all.slice(i, i + 100);
            try {
                const { usernames } = await this.client.http.authedRequest<{ usernames: Record<string, string> }>(
                    Method.Post,
                    "/history",
                    undefined,
                    { action: "usernames", user_ids: ids },
                    { prefix: companyApi, localTimeoutMs: 10000 },
                );
                if (current === this) this.remember(usernames);
            } catch {
                // Leave unresolved names blank rather than showing another user's number or the login identifier.
            } finally {
                ids.forEach((id) => this.pending.delete(id));
            }
        }
    }
}

let current: Usernames | undefined;

export function installUsernames(client: MatrixClient, names?: Record<string, string>): () => void {
    if (!names) return () => {};
    const store = new Usernames(client);
    store.remember(names);
    current = store;
    client.on(RoomMemberEvent.Membership, store.onMember);
    return () => {
        client.off(RoomMemberEvent.Membership, store.onMember);
        if (current === store) current = undefined;
    };
}

export function isUsername(term: string): boolean {
    return !!current && number.test(term);
}

/** Only call this for display or copy. Matrix actions must still use the original user ID. */
export function displayUsername(id: string): string {
    return current && id.startsWith("@") ? (current.names.get(id) ?? "…") : id;
}

export function nickname(id: string, name?: string | null): string {
    if (!current) return name || id;
    const label = displayUsername(id);
    if (!name || name === id || /^learn_[0-9a-f]{24}$/.test(name)) return label;
    return name.endsWith(" (" + id + ")") ? name.slice(0, -id.length - 3) + " (" + label + ")" : name;
}

export function useUsername(id: string): string {
    const subscribe = useCallback(
        (listener: Listener) => {
            const store = current;
            if (!store || store.names.has(id)) return () => {};
            const set = store.listeners.get(id) ?? new Set<Listener>();
            store.listeners.set(id, set);
            set.add(listener);
            store.request(id);
            return () => {
                set.delete(listener);
                if (!set.size) store.listeners.delete(id);
            };
        },
        [id],
    );
    return useSyncExternalStore(subscribe, () => displayUsername(id));
}

export async function searchPeople(client: MatrixClient, opts: { term: string; limit?: number }): Promise<Directory> {
    const store = current;
    const term = opts.term.trim();
    if (!store || store.client !== client) return client.searchUserDirectory(opts);
    if (!number.test(term)) {
        const result = await client.searchUserDirectory(opts);
        result.results.forEach((person) => store.request(person.user_id));
        return result;
    }
    const result = await client.http.authedRequest<Directory>(
        Method.Post,
        "/history",
        undefined,
        { action: "usernames", username: term },
        { prefix: companyApi, localTimeoutMs: 10000 },
    );
    if (current !== store || result.results.length !== 1) return { results: [], limited: false };
    const id = result.results[0].user_id;
    store.remember({ [id]: term });
    return result;
}
