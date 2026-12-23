/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, useState } from "react";
import { Button, IconButton, Tooltip } from "@vector-im/compound-web";
import { HistoryIcon } from "@vector-im/compound-design-tokens/assets/web/icons";
import { type Room } from "matrix-js-sdk/src/matrix";

import { _t } from "../../../../languageHandler";
import { useRoomState } from "../../../../hooks/useRoomState";
import { changeHistory } from "../../../../utils/managedChat";
import Modal from "../../../../Modal";
import BaseDialog from "../../dialogs/BaseDialog";

interface Props {
    room: Room;
}

function HistoryDialog({ room, onFinished }: Props & { onFinished: () => void }): JSX.Element {
    const policy = useRoomState(room, (state) => state.getStateEvents("m.room.retention", ""));
    const current = policy?.getContent<{ max_lifetime?: number }>().max_lifetime ?? 0;
    const units = [
        [86400000, _t("company_chat|days")],
        [3600000, _t("company_chat|hours")],
        [60000, _t("company_chat|minutes")],
        [1000, _t("company_chat|seconds")],
    ] as const;
    const defaultUnit = current ? (units.find(([ms]) => current % ms === 0)?.[0] ?? 1000) : 0;
    const [unit, setUnit] = useState<number>(defaultUnit);
    const [amount, setAmount] = useState(String(defaultUnit ? current / defaultUnit : 1));
    const [confirm, setConfirm] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    const duration = Number(amount) * unit;
    const valid = !unit || (Number.isSafeInteger(Number(amount)) && duration > 0 && duration <= 3660 * 86400000);

    const submit = async (): Promise<void> => {
        if (busy) return;
        setBusy(true);
        setError(false);
        try {
            await changeHistory(
                room,
                confirm ? { action: "clear" } : { action: "timer", lifetime_ms: duration || null },
            );
            onFinished();
        } catch {
            setError(true);
            setBusy(false);
        }
    };

    return (
        <BaseDialog title={_t("company_chat|history")} onFinished={onFinished} hasCancel={!busy} fixedWidth={true}>
            {confirm ? (
                <p>{_t("company_chat|clear_confirm", { room: room.name })}</p>
            ) : (
                <>
                    <h3>{_t("company_chat|timer")}</h3>
                    <div style={{ display: "flex", gap: 12, marginBlock: 16 }}>
                        {unit !== 0 && (
                            <input
                                type="number"
                                aria-label={_t("company_chat|duration")}
                                value={amount}
                                min={1}
                                max={Math.floor((3660 * 86400000) / unit)}
                                onChange={(e) => setAmount(e.target.value)}
                                disabled={busy}
                                style={{ padding: 10, width: 100 }}
                            />
                        )}
                        <select
                            aria-label={_t("company_chat|timer_unit")}
                            value={unit}
                            onChange={(e) => setUnit(Number(e.target.value))}
                            disabled={busy}
                            style={{ padding: 10, flex: 1 }}
                        >
                            <option value="0">{_t("company_chat|off")}</option>
                            {units.map(([ms, label]) => (
                                <option key={ms} value={ms}>
                                    {label}
                                </option>
                            ))}
                        </select>
                    </div>
                    <p>{_t("company_chat|timer_note")}</p>
                </>
            )}
            {error && <p role="alert">{_t("company_chat|history_error")}</p>}
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginTop: 24 }}>
                {confirm ? (
                    <>
                        <Button disabled={busy} kind="secondary" onClick={() => setConfirm(false)}>
                            {_t("action|back")}
                        </Button>
                        <Button disabled={busy} destructive={true} onClick={submit}>
                            {_t("company_chat|clear")}
                        </Button>
                    </>
                ) : (
                    <>
                        <Button disabled={busy} kind="tertiary" destructive={true} onClick={() => setConfirm(true)}>
                            {_t("company_chat|clear")}
                        </Button>
                        <Button disabled={busy || !valid || duration === current} onClick={submit}>
                            {_t("company_chat|apply_timer")}
                        </Button>
                    </>
                )}
            </div>
        </BaseDialog>
    );
}

export function HistoryButton({ room }: Props): JSX.Element {
    const label = _t("company_chat|history");
    return (
        <Tooltip label={label}>
            <IconButton
                aria-label={label}
                onClick={(event) => {
                    event.stopPropagation();
                    Modal.createDialog(HistoryDialog, { room });
                }}
            >
                <HistoryIcon />
            </IconButton>
        </Tooltip>
    );
}
