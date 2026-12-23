/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { Method, type Room } from "matrix-js-sdk/src/matrix";

export const companyApi = "/_synapse/client/company";

type Command = { action: "clear" } | { action: "timer"; lifetime_ms: number | null };

export function changeHistory(room: Room, command: Command): Promise<unknown> {
    return room.client.http.authedRequest(
        Method.Post,
        "/history",
        undefined,
        { room_id: room.roomId, ...command },
        { prefix: companyApi, localTimeoutMs: 15000 },
    );
}
