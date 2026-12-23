/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, useEffect, useState } from "react";
import { type MatrixClient, type Room } from "matrix-js-sdk/src/matrix";
import { Button, IconButton, Tooltip } from "@vector-im/compound-web";
import { useCreateAutoDisposedViewModel, useViewModel } from "@element-hq/web-shared-components";
import { copyPlainTextToClipboard } from "@element-hq/element-web-shared-utils";
import LinkIcon from "@vector-im/compound-design-tokens/assets/web/icons/link";
import { toCanvas } from "qrcode";
import FileSaver from "file-saver";

import { _t } from "../../../languageHandler";
import Modal from "../../../Modal";
import { Action } from "../../../dispatcher/actions";
import dis from "../../../dispatcher/dispatcher";
import { displayUsername } from "../../../stores/Usernames";
import {
    getGroupNumber,
    GroupInviteViewModel,
    type GroupMode,
    type GroupSource,
    type PendingGroup,
    pendingGroups,
} from "../../../viewmodels/GroupInviteViewModel";
import BaseDialog from "./BaseDialog";
import QRCode from "../elements/QRCode";

interface Props {
    source: GroupSource;
    onFinished: () => void;
}

function modeLabel(mode: GroupMode): string {
    if (mode === "direct") return _t("company_chat|group_direct");
    if (mode === "invite") return _t("company_chat|group_private");
    return _t("company_chat|group_review");
}

function GroupSettings({ vm, back }: { vm: GroupInviteViewModel; back: () => void }): JSX.Element {
    const { busy, group } = useViewModel(vm);
    const [mode, setMode] = useState<GroupMode>(group!.mode);
    const [days, setDays] = useState(7);
    const [limit, setLimit] = useState(String(group!.max_uses));
    const valid = mode === "invite" || (/^\d{1,5}$/.test(limit) && Number(limit) <= 10000);
    const replace = !!group?.token;
    return (
        <form
            className="mx_GroupInvites_stack"
            onSubmit={async (event) => {
                event.preventDefault();
                if (busy || !valid) return;
                await vm.submit({ action: "configure", mode, days, max_uses: mode === "invite" ? 0 : Number(limit) });
                if (!vm.getSnapshot().failure) back();
            }}
        >
            <fieldset disabled={busy}>
                <legend>{_t("company_chat|group_mode")}</legend>
                <div className="mx_GroupInvites_modes">
                    {(["review", "direct", "invite"] as const).map((option) => (
                        <label key={option}>
                            <input
                                type="radio"
                                name="group-mode"
                                checked={option === mode}
                                onChange={() => setMode(option)}
                            />
                            {modeLabel(option)}
                        </label>
                    ))}
                </div>
                <p>
                    {mode === "direct"
                        ? _t("company_chat|group_warning_direct")
                        : mode === "invite"
                          ? _t("company_chat|group_warning_invite")
                          : _t("company_chat|group_warning_review")}
                </p>
            </fieldset>
            {mode !== "invite" && (
                <div>
                    <div className="mx_GroupInvites_fields">
                        <label>
                            {_t("company_chat|group_days")}
                            <select value={days} onChange={(e) => setDays(Number(e.target.value))} disabled={busy}>
                                {[1, 7, 30, 0].map((n) => (
                                    <option key={n} value={n}>
                                        {n
                                            ? _t("company_chat|group_valid", { number: n })
                                            : _t("company_chat|group_forever")}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label>
                            {_t("company_chat|group_limit")}
                            <input
                                type="number"
                                min={0}
                                max={10000}
                                disabled={busy}
                                value={limit}
                                onChange={(e) => setLimit(e.target.value)}
                                aria-invalid={!valid}
                            />
                        </label>
                    </div>
                    <p>{_t("company_chat|group_zero")}</p>
                </div>
            )}
            {replace && <p className="mx_GroupInvites_warn">{_t("company_chat|group_warn")}</p>}
            <div className="mx_GroupInvites_actions">
                {group?.revision && (
                    <Button type="button" kind="secondary" onClick={back} disabled={busy}>
                        {_t("action|cancel")}
                    </Button>
                )}
                <Button type="submit" disabled={busy || !valid}>
                    {mode === "invite"
                        ? _t("action|save")
                        : replace
                          ? _t("company_chat|group_replace")
                          : _t("company_chat|group_generate")}
                </Button>
            </div>
        </form>
    );
}

function InviteCode({ url }: { url: string }): JSX.Element {
    const [copied, setCopied] = useState<boolean>();
    const save = async (): Promise<void> => {
        const canvas = await toCanvas(url, { width: 640, errorCorrectionLevel: "M" });
        canvas.toBlob((blob) => {
            if (blob) FileSaver.saveAs(blob, "WorkChat-Invite.png");
        });
    };
    return (
        <div className="mx_GroupInvites_code">
            <QRCode data={url} width={166} errorCorrectionLevel="M" />
            <div className="mx_GroupInvites_stack">
                <strong>{_t("company_chat|group_link")}</strong>
                <div className="mx_GroupInvites_url" dir="ltr">
                    {url}
                </div>
                <div className="mx_GroupInvites_actions">
                    <Button size="md" onClick={async () => setCopied(await copyPlainTextToClipboard(url))}>
                        {copied ? _t("share|link_copied") : _t("action|copy_link")}
                    </Button>
                    <Button size="md" kind="secondary" onClick={save}>
                        {_t("company_chat|group_qr_download")}
                    </Button>
                </div>
                {copied === false && <p role="alert">{_t("company_chat|group_copy_failed")}</p>}
            </div>
        </div>
    );
}

/** Display the stable number below the room name, even when there is no active sharing link. */
export function GroupHeaderNumber({ room }: { room: Room }): JSX.Element | null {
    const [number, setNumber] = useState<string>();
    useEffect(() => {
        let active = true;
        void getGroupNumber(room)
            .then((value) => {
                if (active) setNumber(value);
            })
            .catch(() => {});
        return () => {
            active = false;
        };
    }, [room]);
    return number ? (
        <span className="mx_GroupHeaderNumber mx_RoomHeader_truncated">
            {_t("company_chat|group_number", { number })}
        </span>
    ) : null;
}

function NumberCard({ number, privateGroup }: { number: string; privateGroup: boolean }): JSX.Element {
    const [copied, setCopied] = useState<boolean>();
    return (
        <div className="mx_GroupInvites_number">
            <div>
                <strong>{_t("company_chat|group_number", { number })}</strong>
                {!privateGroup && <p>{_t("company_chat|group_number_help")}</p>}
                {copied === false && <p role="alert">{_t("company_chat|group_copy_failed")}</p>}
            </div>
            <Button size="md" kind="secondary" onClick={async () => setCopied(await copyPlainTextToClipboard(number))}>
                {copied ? _t("company_chat|group_number_copied") : _t("company_chat|group_number_copy")}
            </Button>
        </div>
    );
}

function Management({ vm }: { vm: GroupInviteViewModel }): JSX.Element | null {
    const { group, busy, url } = useViewModel(vm);
    const [panel, setPanel] = useState<"settings" | "revoke" | "home">("home");
    if (!group) return null;
    const settings = panel === "settings" || (group.owner && !group.revision);
    return (
        <>
            <div className="mx_GroupInvites_row">
                <strong>{group.name}</strong>
                {!settings && <span className="mx_GroupInvites_badge">{modeLabel(group.number_mode ?? group.mode)}</span>}
            </div>
            {group.number && <NumberCard number={group.number} privateGroup={group.mode === "invite"} />}
            {settings ? (
                <GroupSettings vm={vm} back={() => setPanel("home")} />
            ) : panel === "revoke" ? (
                <>
                    <p className="mx_GroupInvites_warn">{_t("company_chat|group_warn")}</p>
                    <div className="mx_GroupInvites_actions">
                        <Button kind="secondary" onClick={() => setPanel("home")} disabled={busy}>
                            {_t("action|cancel")}
                        </Button>
                        <Button
                            destructive
                            disabled={busy}
                            onClick={async () => {
                                await vm.submit({ action: "revoke" });
                                setPanel("home");
                            }}
                        >
                            {_t("company_chat|group_remove")}
                        </Button>
                    </div>
                </>
            ) : (
                <>
                    {url ? (
                        <>
                            <InviteCode key={url} url={url} />
                            <p>
                                {group.max_uses
                                    ? _t("company_chat|group_usage_limit", { used: group.uses, max: group.max_uses })
                                    : _t("company_chat|group_usage", { used: group.uses })}
                                {" · "}
                                {group.expires_ms
                                    ? _t("company_chat|group_expires", {
                                          time: new Date(group.expires_ms).toLocaleString(),
                                      })
                                    : _t("company_chat|group_forever")}
                            </p>
                        </>
                    ) : (
                        <p>
                            {group.mode === "invite"
                                ? _t("company_chat|group_warning_invite")
                                : group.expired
                                  ? _t("company_chat|group_expired")
                                  : _t("company_chat|group_no_link")}
                        </p>
                    )}
                    {group.owner && (
                        <div className="mx_GroupInvites_actions">
                            <Button size="md" kind="secondary" onClick={() => setPanel("settings")} disabled={busy}>
                                {_t("company_chat|group_manage")}
                            </Button>
                            {url && (
                                <Button
                                    size="md"
                                    kind="tertiary"
                                    destructive
                                    onClick={() => setPanel("revoke")}
                                    disabled={busy}
                                >
                                    {_t("company_chat|group_remove")}
                                </Button>
                            )}
                        </div>
                    )}
                    {group.outcome && (
                        <p role="status">
                            {group.outcome === "invited"
                                ? _t("company_chat|group_done_invite")
                                : _t("company_chat|group_reviewed")}
                        </p>
                    )}
                    {group.reviewer && (group.number_mode ?? group.mode) === "review" && (
                        <section className="mx_GroupInvites_stack">
                            <div className="mx_GroupInvites_row">
                                <strong>{_t("company_chat|group_requests")}</strong>
                                <Button kind="tertiary" size="md" disabled={busy} onClick={vm.refresh}>
                                    {_t("action|refresh")}
                                </Button>
                            </div>
                            {!group.requests.length && <p>{_t("company_chat|group_none")}</p>}
                            {group.requests.map((item) => (
                                <div key={item.id} className="mx_GroupInvites_row">
                                    <div>
                                        <bdi>{item.name}</bdi> · {item.username}
                                        <p>{new Date(item.created_ms).toLocaleString()}</p>
                                    </div>
                                    <div className="mx_GroupInvites_actions">
                                        <Button
                                            size="md"
                                            kind="secondary"
                                            disabled={busy}
                                            onClick={() => vm.submit({ action: "reject", id: item.id })}
                                        >
                                            {_t("company_chat|group_decline")}
                                        </Button>
                                        <Button
                                            size="md"
                                            disabled={busy}
                                            onClick={() => vm.submit({ action: "approve", id: item.id })}
                                        >
                                            {_t("company_chat|group_approve")}
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </section>
                    )}
                </>
            )}
        </>
    );
}

/** Membership settings, the review queue and the recipient's confirmation share one dialog. */
export function GroupInviteDialog({ source, onFinished }: Props): JSX.Element {
    const vm = useCreateAutoDisposedViewModel(() => new GroupInviteViewModel(source));
    const { busy, failure, invitation, group } = useViewModel(vm);
    useEffect(() => {
        void vm.refresh();
    }, [vm]);

    const label = _t("company_chat|group_title");
    const status = invitation?.status;
    const roomId = invitation?.room_id;
    return (
        <BaseDialog className="mx_GroupInvites" title={label} onFinished={onFinished} hasCancel={!busy}>
            <div className="mx_GroupInvites_stack" aria-busy={busy}>
                {failure ? (
                    <>
                        <p role="alert">
                            {
                                {
                                    unavailable: source.number
                                        ? _t("company_chat|group_not_found")
                                        : _t("company_chat|group_closed"),
                                    denied: _t("company_chat|group_denied"),
                                    limited: _t("company_chat|group_limited"),
                                    conflict: _t("company_chat|group_conflict"),
                                    network: _t("company_chat|group_network"),
                                }[failure]
                            }
                        </p>
                        <Button kind="secondary" onClick={vm.refresh}>
                            {_t("action|refresh")}
                        </Button>
                    </>
                ) : group ? (
                    <Management vm={vm} />
                ) : invitation ? (
                    <div className="mx_GroupInvites_recipient">
                        {invitation.avatar && (
                            <img width={64} height={64} alt="" src={"data:image/png;base64," + invitation.avatar} />
                        )}
                        <strong>{invitation.name}</strong>
                        {invitation.number && <p>{_t("company_chat|group_number", { number: invitation.number })}</p>}
                        {invitation.count !== undefined && (
                            <p>
                                {_t("company_chat|group_count", { size: invitation.count })} ·{" "}
                                {modeLabel(invitation.mode!)}
                            </p>
                        )}
                        <p>
                            {_t("company_chat|group_using", { name: displayUsername(source.client.getSafeUserId()) })}
                        </p>
                        {status === "ready" && (
                            <>
                                {invitation.mode === "review" && <p>{_t("company_chat|group_wait")}</p>}
                                <Button disabled={busy} onClick={() => vm.submit({ action: "apply" })}>
                                    {invitation.mode === "direct"
                                        ? _t("company_chat|group_join")
                                        : _t("company_chat|group_apply")}
                                </Button>
                            </>
                        )}
                        {status === "pending" && (
                            <>
                                <p role="status">{_t("company_chat|group_pending")}</p>
                                <div className="mx_GroupInvites_actions">
                                    <Button
                                        kind="secondary"
                                        disabled={busy}
                                        onClick={() => vm.submit({ action: "cancel" })}
                                    >
                                        {_t("company_chat|group_withdraw")}
                                    </Button>
                                    <Button disabled={busy} onClick={vm.refresh}>
                                        {_t("action|refresh")}
                                    </Button>
                                </div>
                            </>
                        )}
                        {status === "rejected" && <p role="status">{_t("company_chat|group_rejected")}</p>}
                        {roomId && (
                            <>
                                <p role="status">
                                    {status === "joined"
                                        ? _t("company_chat|group_accepted")
                                        : _t("company_chat|group_invited")}
                                </p>
                                <Button
                                    onClick={() => {
                                        onFinished();
                                        dis.dispatch({ action: Action.ViewRoom, room_id: roomId });
                                    }}
                                >
                                    {_t("company_chat|group_open")}
                                </Button>
                            </>
                        )}
                    </div>
                ) : (
                    <p role="status">{_t("company_chat|loading")}</p>
                )}
            </div>
        </BaseDialog>
    );
}

/** Open the invitation manager for a room the current account has joined. */
export function openGroupInvite(room: Room): void {
    Modal.createDialog(GroupInviteDialog, { source: { client: room.client, roomId: room.roomId } });
}

/** The group toolbar entry is visible to members even when only admins can invite by username. */
export function GroupInviteButton({ room }: { room: Room }): JSX.Element {
    const title = _t("company_chat|group_title");
    return (
        <Tooltip label={title}>
            <IconButton aria-label={title} onClick={() => openGroupInvite(room)}>
                <LinkIcon />
            </IconButton>
        </Tooltip>
    );
}

/** Receive links after sign-in and surface pending applications outside their room. */
export function GroupInbox({ client }: { client: MatrixClient }): JSX.Element | null {
    const [rooms, setRooms] = useState<PendingGroup[]>([]);
    const [dismissed, setDismissed] = useState<string[]>([]);
    useEffect(() => {
        const off = window.electron?.onGroupInvite?.((token) => {
            Modal.createDialog(GroupInviteDialog, { source: { client, token } });
        });
        let active = true;
        let busy = false;
        const refresh = async (): Promise<void> => {
            if (busy || !active || document.hidden) return;
            busy = true;
            try {
                const pending = await pendingGroups(client);
                if (active) setRooms(pending ?? []);
            } catch {
                if (active) setRooms([]);
            } finally {
                busy = false;
            }
        };
        void refresh();
        const timer = window.setInterval(refresh, 30000);
        document.addEventListener("visibilitychange", refresh);
        return () => {
            active = false;
            off?.();
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, [client]);
    const item = rooms.find((room) => !dismissed.includes(room.latest));
    if (!item) return null;
    const dismiss = (): void => setDismissed((prev) => [...prev, item.latest]);
    return (
        <div className="mx_GroupInbox" role="status">
            <span>{_t("company_chat|group_inbox", { room: item.name, n: item.count })}</span>
            <Button size="md" kind="tertiary" onClick={dismiss}>
                {_t("company_chat|group_later")}
            </Button>
            <Button
                size="md"
                onClick={() => {
                    const room = client.getRoom(item.room_id);
                    if (room) openGroupInvite(room);
                    dismiss();
                }}
            >
                {_t("company_chat|group_inbox_show")}
            </Button>
        </div>
    );
}
