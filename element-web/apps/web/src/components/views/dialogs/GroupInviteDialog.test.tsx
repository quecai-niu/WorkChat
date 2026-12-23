/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "test-utils-rtl";
import { stubClient, withClientContextRenderOptions } from "test-utils";

import { GroupInviteDialog } from "./GroupInviteDialog";

vi.mock("../elements/QRCode", () => ({
    default: ({ data }: { data: string }) => <span data-testid="qr">{data}</span>,
}));

it("defaults to approval and generates a QR code for the same first-party link", async () => {
    const client = stubClient();
    const send = vi.fn();
    Object.assign(client, { http: { authedRequest: send } });
    const info = {
        name: "Studio",
        number: "123456789",
        mode: "review",
        owner: true,
        reviewer: true,
        revision: "",
        max_uses: 0,
        requests: [],
    };
    send.mockResolvedValueOnce(info).mockResolvedValueOnce({
        ...info,
        token: "T".repeat(32),
        revision: "new",
        uses: 0,
    });
    vi.spyOn(client, "getHomeserverUrl").mockReturnValue("https://sso-chat.example.org");
    render(
        <GroupInviteDialog source={{ client, roomId: "!test" }} onFinished={vi.fn()} />,
        withClientContextRenderOptions(client),
    );
    expect(await screen.findByRole("radio", { name: "Approval required" })).toBeChecked();
    expect(screen.getByText("Group ID 123456789")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy group ID" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create link and QR code" }));
    const url = "https://sso-chat.example.org/join/" + "T".repeat(32);
    expect((await screen.findByTestId("qr")).textContent).toBe(url);
    expect(screen.getAllByText(url)).toHaveLength(2);
    expect(send.mock.calls[1][3]).toMatchObject({ mode: "review", days: 7, max_uses: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Revoke link" }));
    expect(screen.getByText(/pending requests will expire/)).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(2);
});

it("requires the recipient to confirm the account before applying", async () => {
    const client = stubClient();
    const send = vi.fn();
    Object.assign(client, { http: { authedRequest: send } });
    const preview = { name: "Studio", mode: "review", count: 4 };
    send.mockResolvedValueOnce({ ...preview, status: "ready" }).mockResolvedValueOnce({
        ...preview,
        status: "pending",
    });
    render(
        <GroupInviteDialog source={{ client, token: "T".repeat(32) }} onFinished={vi.fn()} />,
        withClientContextRenderOptions(client),
    );
    const button = await screen.findByRole("button", { name: "Request to join" });
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "Withdraw request" })).toBeTruthy();
    expect(send.mock.calls[1][3]).toMatchObject({ action: "apply" });
});
