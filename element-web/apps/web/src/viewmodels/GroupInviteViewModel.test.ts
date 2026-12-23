/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { expect, it, vi } from "vitest";
import { MatrixError, type MatrixClient, type Room } from "matrix-js-sdk/src/matrix";

import {
    canReviewGroup,
    GroupInviteViewModel,
    groupUrl,
    isManagedGroup,
    parseGroupSearch,
    pendingGroups,
} from "./GroupInviteViewModel";
import SdkConfig from "../SdkConfig";

const code = "Aa_94x-3".repeat(4);
const origin = "https://sso-chat.example.org";
const roomId = "!group:lab.test";

function setup(): { client: MatrixClient; send: ReturnType<typeof vi.fn> } {
    const send = vi.fn();
    const client = {
        http: { authedRequest: send },
        getHomeserverUrl: () => origin,
        getSafeUserId: () => "@alice:lab.test",
    } as unknown as MatrixClient;
    return { client, send };
}

it("only enables group management in named, joined chat rooms", () => {
    const { client } = setup();
    const config = vi.spyOn(SdkConfig, "get").mockReturnValue(true);
    const room = {
        client,
        getType: () => undefined,
        getMyMembership: () => "join",
        currentState: { getStateEvents: () => ({ getContent: () => ({ name: "Group" }) }) },
        getCreator: () => "@bob:lab.test",
        getMember: () => ({ powerLevel: 0 }),
    } as unknown as Room;
    try {
        expect(isManagedGroup(room)).toBe(true);
        expect(canReviewGroup(room)).toBe(false);
        vi.spyOn(room, "getCreator").mockReturnValue("@alice:lab.test");
        expect(canReviewGroup(room)).toBe(true);
        vi.spyOn(room, "getType").mockReturnValue("m.space");
        expect(isManagedGroup(room)).toBe(false);
    } finally {
        config.mockRestore();
    }
});

it("uses only the configured origin and rejects non-invitation paths", () => {
    const { client } = setup();
    expect(groupUrl(client, code)).toBe(origin + "/join/" + code);
    expect(() => groupUrl(client, "https://other.test")).toThrow();
    expect(() => groupUrl(client, code + "/..")).toThrow();
});

it("separates nine-digit groups from usernames and accepts only exact local invitation URLs", () => {
    const { client } = setup();
    expect(parseGroupSearch(client, " 123456789 ")).toEqual({ number: "123456789" });
    const link = groupUrl(client, code);
    expect(parseGroupSearch(client, link + "/")).toEqual({ token: code });
    for (const invalid of ["1234567890", "1234", "012345678", link + "?a=1", link.replace(origin, "https://x.io")]) {
        expect(parseGroupSearch(client, invalid)).toBeUndefined();
    }
});

it("keeps numeric requests independent of invitation codes and confirms the displayed mode", async () => {
    const { client, send } = setup();
    const number = "123456789";
    const vm = new GroupInviteViewModel({ client, number });
    send.mockResolvedValueOnce({ number, name: "Group", mode: "review", status: "ready" });
    await vm.refresh();
    expect(send.mock.calls[0][3]).toEqual({ action: "inspect", number });
    send.mockResolvedValueOnce({ status: "pending" });
    await vm.submit({ action: "apply" });
    expect(send.mock.calls[1][3]).toEqual({ action: "apply", number, mode: "review" });
    send.mockResolvedValueOnce({ status: "ready" });
    await vm.submit({ action: "cancel" });
    expect(send.mock.calls[2][3]).toEqual({ action: "cancel", number });
    vm.dispose();
});

it("previews once, then requires an explicit application and supports cancellation", async () => {
    const { client, send } = setup();
    const vm = new GroupInviteViewModel({ client, token: code });
    send.mockResolvedValueOnce({ name: "Group", status: "ready", mode: "review" });
    await Promise.all([vm.refresh(), vm.refresh()]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][3]).toEqual({ action: "inspect", token: code });
    send.mockResolvedValueOnce({ status: "pending" }).mockResolvedValueOnce({ status: "ready" });
    await vm.submit({ action: "apply" });
    expect(vm.getSnapshot().invitation).toMatchObject({ name: "Group", status: "pending" });
    await vm.submit({ action: "cancel" });
    expect(vm.getSnapshot().invitation?.status).toBe("ready");
    vm.dispose();
    await vm.refresh();
    expect(send).toHaveBeenCalledTimes(3);
});

it("checks link revisions on changes and drops stale URLs on conflict", async () => {
    const { client, send } = setup();
    const vm = new GroupInviteViewModel({ client, roomId });
    send.mockResolvedValueOnce({ revision: "one", token: code });
    await vm.refresh();
    expect(vm.getSnapshot().url).toBe(origin + "/join/" + code);
    send.mockRejectedValueOnce(new MatrixError({ errcode: "M_UNKNOWN" }, 409));
    await vm.submit({ action: "revoke" });
    expect(send.mock.calls[1][3]).toEqual({ room_id: roomId, revision: "one", action: "revoke" });
    expect(vm.getSnapshot().url).toBeUndefined();
    expect(vm.getSnapshot().failure).toBe("conflict");
    send.mockResolvedValueOnce({ rooms: [] });
    expect(await pendingGroups(client)).toEqual([]);
});
