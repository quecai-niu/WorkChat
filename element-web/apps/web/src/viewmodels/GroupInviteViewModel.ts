/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { MatrixError, Method, type MatrixClient, type Room } from "matrix-js-sdk/src/matrix";
import { BaseViewModel } from "@element-hq/web-shared-components";

import SdkConfig from "../SdkConfig";
import { companyApi } from "../utils/managedChat";

/** Only named chat rooms use shareable WorkChat invitations. */
export function isManagedGroup(room: Room): boolean {
    return !!(
        SdkConfig.get("company_chat") &&
        !room.getType() &&
        room.currentState.getStateEvents("m.room.name", "")?.getContent().name &&
        room.getMyMembership() === "join"
    );
}

/** Only a group owner or an administrator may invite directly or review applications. */
export function canReviewGroup(room: Room): boolean {
    const user = room.client.getSafeUserId();
    return room.getCreator() === user || (room.getMember(user)?.powerLevel ?? 0) >= 100;
}

/** A group has just one live link. Generating another invalidates the previous revision. */
export type GroupMode = "review" | "direct" | "invite";

interface GroupInfo {
    name: string;
    number: string;
    number_mode: GroupMode;
    revision: string;
    mode: GroupMode;
    owner: boolean;
    reviewer: boolean;
    expired: boolean;
    token: string | null;
    expires_ms: number | null;
    uses: number;
    max_uses: number;
    requests: { id: string; name: string; username: string; created_ms: number }[];
    outcome: "joined" | "invited" | null;
}

export interface Invitation {
    name: string;
    number: string;
    count?: number;
    mode?: GroupMode;
    avatar?: string;
    status: "ready" | "pending" | "rejected" | "joined" | "invited";
    room_id?: string;
}

/** The inbox never includes links or the identities of applicants. */
export interface PendingGroup {
    room_id: string;
    name: string;
    count: number;
    latest: string;
}

type Command =
    | { action: "info" | "revoke" | "apply" | "inspect" | "cancel" }
    | { action: "configure"; mode: GroupMode; days: number; max_uses: number }
    | { action: "approve" | "reject"; id: string };

/** One source per dialog, always bound to the current Matrix client. */
export type GroupLookup = { token: string; number?: never } | { number: string; token?: never };

export type GroupSource = { client: MatrixClient } & (
    | { roomId: string; token?: never; number?: never }
    | (GroupLookup & { roomId?: never })
);

interface Snapshot {
    busy: boolean;
    failure?: "unavailable" | "denied" | "conflict" | "network" | "limited";
    group?: GroupInfo;
    url?: string;
    invitation?: Invitation;
}

async function request<T>(client: MatrixClient, body: Record<string, unknown>): Promise<T> {
    return client.http.authedRequest<T>(Method.Post, "/groups", undefined, body, {
        prefix: companyApi,
        localTimeoutMs: 20000,
    });
}

/** Refresh the administrator's pending requests without disclosing other groups. */
export async function pendingGroups(client: MatrixClient): Promise<PendingGroup[]> {
    const result = await request<{ rooms: PendingGroup[] }>(client, { action: "inbox" });
    return result.rooms;
}

/** Resolve share URLs against the signed-in server. Ignore URLs supplied in responses. */
export function groupUrl(client: MatrixClient, token: string): string {
    if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw new Error("Invalid invitation");
    return new URL("/join/" + token, client.getHomeserverUrl()).href;
}

/** A nine-digit group number never shadows a ten-digit account. Only accept our own HTTPS invitation links. */
export function parseGroupSearch(client: MatrixClient, query: string): GroupLookup | undefined {
    const input = query.trim();
    if (/^[1-9][0-9]{8}$/.test(input)) return { number: input };
    if (!input.startsWith("https://")) return;
    const prefix = new URL("/join/", client.getHomeserverUrl()).href;
    if (!input.startsWith(prefix)) return;
    const match = /^([A-Za-z0-9_-]{32})\/?$/.exec(input.slice(prefix.length));
    if (match) return { token: match[1] };
}

/** Fetch just the number for a joined room, without retrieving its application queue. */
export async function getGroupNumber(room: Room): Promise<string> {
    const result = await request<{ number: string }>(room.client, { action: "number", room_id: room.roomId });
    return result.number;
}

/** Opening an invitation never joins the room. Only an explicit action can request membership. */
export class GroupInviteViewModel extends BaseViewModel<Snapshot, GroupSource> {
    public constructor(source: GroupSource) {
        super(source, { busy: false });
    }

    public refresh = (): Promise<void> => this.submit({ action: this.props.roomId ? "info" : "inspect" });

    public submit = async (command: Command): Promise<void> => {
        if (this.getSnapshot().busy || this.isDisposed) return;
        this.snapshot.merge({ busy: true, failure: undefined });
        const { client, token, number, roomId } = this.props;
        try {
            if (roomId === undefined) {
                const reference = number === undefined ? { token } : { number };
                // A mode change between search and confirmation must not silently turn a request into a join.
                const confirmation =
                    number && command.action === "apply" ? { mode: this.getSnapshot().invitation?.mode } : {};
                const result = await request<Invitation>(client, { ...command, ...reference, ...confirmation });
                if (this.isDisposed) return;
                const previous = this.getSnapshot().invitation;
                this.snapshot.merge({ invitation: { ...previous, ...result } });
            } else {
                const group = await request<GroupInfo>(client, {
                    ...command,
                    room_id: roomId,
                    revision: this.getSnapshot().group?.revision ?? "",
                });
                if (this.isDisposed) return;
                this.snapshot.merge({ group, url: group.token ? groupUrl(client, group.token) : undefined });
            }
        } catch (error) {
            if (this.isDisposed) return;
            const code = error instanceof MatrixError ? error.httpStatus : undefined;
            const failure =
                code === 404
                    ? "unavailable"
                    : code === 403
                      ? "denied"
                      : code === 409
                        ? "conflict"
                        : code === 429
                          ? "limited"
                          : "network";
            this.snapshot.merge({ failure, url: undefined });
        } finally {
            if (!this.isDisposed) this.snapshot.merge({ busy: false });
        }
    };
}
