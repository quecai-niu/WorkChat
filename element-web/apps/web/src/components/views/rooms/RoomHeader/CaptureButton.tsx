/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, useEffect, useState } from "react";
import { IconButton, Tooltip } from "@vector-im/compound-web";
import { TakePhotoIcon } from "@vector-im/compound-design-tokens/assets/web/icons";
import { type Room } from "matrix-js-sdk/src/matrix";

import { _t } from "../../../../languageHandler";
import { observeChatWindow, saveChatWindow } from "../../../../utils/captureAudit";
import Modal from "../../../../Modal";
import ErrorDialog from "../../dialogs/ErrorDialog";

export function CaptureButton({ room }: { room: Room }): JSX.Element {
    const [busy, setBusy] = useState(false);
    useEffect(() => observeChatWindow(room), [room]);
    const label = _t("company_chat|capture");

    return (
        <Tooltip label={label}>
            <IconButton
                aria-label={label}
                disabled={busy}
                onClick={async (event) => {
                    event.stopPropagation();
                    if (busy) return;
                    setBusy(true);
                    try {
                        await saveChatWindow(room);
                    } catch {
                        Modal.createDialog(ErrorDialog, { title: label, description: _t("company_chat|capture_error") });
                    } finally {
                        setBusy(false);
                    }
                }}
            >
                <TakePhotoIcon />
            </IconButton>
        </Tooltip>
    );
}
