/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "test-utils-rtl";
import { type MatrixClient, Method } from "matrix-js-sdk/src/matrix";

import { displayUsername, installUsernames, isUsername, nickname, searchPeople, useUsername } from "./Usernames";

const own = "@learn_0123456789abcdef01234567:lab.test";
const bob = "@bob:lab.test";
let clear: (() => void) | undefined;

function setup() {
    const authedRequest = vi.fn();
    const directory = vi.fn().mockResolvedValue({ results: [], limited: false });
    const client = {
        http: { authedRequest },
        getDomain: () => "lab.test",
        on: vi.fn(),
        off: vi.fn(),
        searchUserDirectory: directory,
    } as unknown as MatrixClient;
    clear = installUsernames(client, { [own]: "1234567890" });
    return { client, authedRequest, directory };
}

afterEach(() => clear?.());

it("keeps Matrix identities intact when resolving a number and uses ordinary directory search for names", async () => {
    const { client, authedRequest, directory } = setup();
    expect(displayUsername(own)).toBe("1234567890");
    expect(nickname(own, "learn_0123456789abcdef01234567")).toBe("1234567890");
    expect(nickname(own, "Alex (" + own + ")")).toBe("Alex (1234567890)");
    expect(isUsername("123456789")).toBe(false);
    authedRequest.mockResolvedValueOnce({ results: [{ user_id: bob, display_name: "Bob" }], limited: false });
    const result = await searchPeople(client, { term: "2345678901" });
    expect(result.results[0].user_id).toBe(bob);
    expect(displayUsername(bob)).toBe("2345678901");
    expect(authedRequest).toHaveBeenCalledWith(
        Method.Post,
        "/history",
        undefined,
        { action: "usernames", username: "2345678901" },
        expect.anything(),
    );
    expect(directory).not.toHaveBeenCalled();
    await searchPeople(client, { term: "Bob" });
    expect(directory).toHaveBeenCalledWith({ term: "Bob" });
});

it("batches lookups of newly joined users and refreshes their labels", async () => {
    const { authedRequest } = setup();
    authedRequest.mockResolvedValue({ usernames: { [bob]: "2345678901" } });
    const { result } = renderHook(() => [useUsername(bob), useUsername(bob)]);
    expect(result.current).toEqual(["…", "…"]);
    await waitFor(() => expect(result.current).toEqual(["2345678901", "2345678901"]));
    expect(authedRequest).toHaveBeenCalledTimes(1);
    expect(authedRequest.mock.calls[0][3]).toEqual({ action: "usernames", user_ids: [bob] });
});

it("discards a late lookup from another login", async () => {
    const { client, authedRequest } = setup();
    authedRequest.mockResolvedValueOnce({ results: [{ user_id: bob }] });
    const response = searchPeople(client, { term: "2345678901" });
    clear?.();
    clear = installUsernames(client, { [bob]: "5432167890" });
    expect((await response).results).toEqual([]);
    expect(displayUsername(bob)).toBe("5432167890");
    clear();
    expect(displayUsername(bob)).toBe(bob);
});
