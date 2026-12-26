/*
Modified by WorkChat, 2026-12-26.
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, it, expect, afterEach, vi } from "vitest";
import { mkRoom, mkRoomMember, stubClient } from "test-utils";
import { waitFor } from "test-utils-rtl";
import { KnownMembership } from "matrix-js-sdk/src/types";

import UserProvider from "./UserProvider";
import { makeUserPermalink } from "../utils/permalinks/Permalinks";
import SettingsStore from "../settings/SettingsStore";
import SdkConfig from "../SdkConfig";
import DMRoomMap from "../utils/DMRoomMap";
import { installUsernames } from "../stores/Usernames";

describe("UserProvider", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("suggests a room member whose id matches the query", async () => {
        const client = stubClient();
        const room = mkRoom(client, "!room:e.com");
        const alice = mkRoomMember(room.roomId, "@alice:e.com");
        room.getJoinedMembers.mockReturnValue([alice]);

        const userProvider = new UserProvider(room);
        const completions = await userProvider.getCompletions("@ali", { beginning: true, start: 0, end: 4 });

        expect(completions).toStrictEqual([
            {
                completion: alice.rawDisplayName,
                completionId: alice.userId,
                type: "user",
                suffix: ": ",
                href: makeUserPermalink(alice.userId),
                component: expect.anything(),
                range: { start: 0, end: 4 },
                getUserStatus: expect.any(Function),
            },
        ]);
    });

    describe("WorkChat groups", () => {
        afterEach(() => SdkConfig.reset());

        it("lists all joined members except me on @ and selects the correct account by name or number", async () => {
            const client = stubClient();
            const room = mkRoom(client, "!project:e.com");
            const me = mkRoomMember(room.roomId, client.getSafeUserId());
            const invited = mkRoomMember(room.roomId, "@invited:e.com", KnownMembership.Invite);
            const members = Array.from({ length: 25 }, (_, i) => mkRoomMember(room.roomId, "@member" + i + ":e.com"));
            const last = members[24];
            members[0].name = "小林 (" + members[0].userId + ")";
            last.name = "小林 (" + last.userId + ")";
            room.getJoinedMembers.mockReturnValue([me, ...members]);
            room.getMembersWithMembership.mockReturnValue([invited]);
            SdkConfig.put({ company_chat: true });
            const clear = installUsernames(
                client,
                Object.fromEntries(members.map((user, i) => [user.userId, String(1234567800 + i)])),
            );
            const provider = new UserProvider(room);
            const list = (text: string, limit = -1) =>
                provider.getCompletions(text, { start: text.length, end: text.length }, false, limit);
            try {
                expect((await list("@")).map((item) => item.completionId)).toEqual(members.map((m) => m.userId));
                expect(await list("@", 5)).toHaveLength(5);
                expect(await list("@小林")).toHaveLength(2);
                expect(await list("@1234567824")).toMatchObject([
                    {
                        completion: "@小林 (1234567824)",
                        completionId: last.userId,
                        href: makeUserPermalink(last.userId),
                        suffix: " ",
                    },
                ]);
                expect(await list("@invited")).toEqual([]);
                expect(await list("me@example.com")).toEqual([]);
                provider.onUserSpoke(invited);
                expect(await list("@")).toHaveLength(25);
            } finally {
                provider.destroy();
                clear();
            }
        });

        it("keeps bare @ silent in private chats", async () => {
            const client = stubClient();
            const room = mkRoom(client, "!dm:e.com");
            const peer = mkRoomMember(room.roomId, "@peer:e.com");
            room.getJoinedMembers.mockReturnValue([peer]);
            SdkConfig.put({ company_chat: true });
            const direct = new DMRoomMap(client);
            vi.spyOn(direct, "getUserIdForRoomId").mockReturnValue(peer.userId);
            vi.spyOn(DMRoomMap, "shared").mockReturnValue(direct);
            const provider = new UserProvider(room);
            try {
                expect(await provider.getCompletions("@", { start: 1, end: 1 })).toEqual([]);
            } finally {
                provider.destroy();
            }
        });
    });

    describe("getUserStatus", () => {
        const setUpRoomWithAlice = () => {
            const client = vi.mocked(stubClient());
            const room = mkRoom(client, "!room:e.com");
            const alice = mkRoomMember(room.roomId, "@alice:e.com");
            room.getJoinedMembers.mockReturnValue([alice]);

            client.doesServerSupportExtendedProfiles.mockResolvedValue(true);
            client.getExtendedProfileProperty.mockResolvedValue({ emoji: "💡", text: "Having an idea" });

            return { room, client };
        };

        it("returns the user's status once it has been fetched", async () => {
            vi.spyOn(SettingsStore, "getValue").mockImplementation((name): any => name === "feature_user_status");
            const { room } = setUpRoomWithAlice();

            const userProvider = new UserProvider(room);
            const completions = await userProvider.getCompletions("@ali", { beginning: true, start: 0, end: 4 });

            // The status is fetched asynchronously, so it is read lazily rather than captured when
            // the completion was built.
            await waitFor(() =>
                expect(completions[0].getUserStatus!()).toEqual({ emoji: "💡", text: "Having an idea" }),
            );
        });

        it("returns undefined when the feature is disabled", async () => {
            vi.spyOn(SettingsStore, "getValue").mockImplementation((): any => false);
            const { room, client } = setUpRoomWithAlice();

            const userProvider = new UserProvider(room);
            const completions = await userProvider.getCompletions("@ali", { beginning: true, start: 0, end: 4 });

            // Assert the status was never fetched, so that this can't pass merely because the
            // request had not resolved yet.
            await waitFor(() => expect(client.doesServerSupportExtendedProfiles).not.toHaveBeenCalled());
            expect(completions[0].getUserStatus!()).toBeUndefined();
        });
    });
});
