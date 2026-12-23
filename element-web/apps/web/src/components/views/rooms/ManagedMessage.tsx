/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { type MatrixEvent } from "matrix-js-sdk/src/matrix";

import MatrixClientContext from "../../../contexts/MatrixClientContext";
import { _t } from "../../../languageHandler";
import SettingsStore from "../../../settings/SettingsStore";
import { MessageReadContext } from "../../../stores/MessageReadStore";
import { nickname, useUsername } from "../../../stores/Usernames";
import { markedSelection, TextMarkContext } from "../../../utils/messageMark";

interface Props {
    /** The event actually displayed, including a replacement when present. */
    event: MatrixEvent;
    children: ReactNode;
}

interface ReadersProps {
    roomId: string;
    own: boolean;
    ids: readonly string[] | null | undefined;
}

function readerLabel(id: string, username: string, name?: string): string {
    const nick = nickname(id, name);
    return nick === username ? username : nick + "：" + username;
}

function Reader({ id, name }: { id: string; name?: string }): JSX.Element {
    const username = useUsername(id);
    return (
        <li>
            <bdi>{readerLabel(id, username, name)}</bdi>
        </li>
    );
}

function Readers({ roomId, own, ids }: ReadersProps): JSX.Element {
    const client = useContext(MatrixClientContext);
    const room = client.getRoom(roomId);
    const first = useUsername(ids?.[0] ?? "");
    if (!ids?.length) {
        const status =
            ids === undefined
                ? _t("company_chat|checking")
                : ids === null
                  ? _t("company_chat|read_unavailable")
                  : _t("company_chat|unread");
        return <div className="mx_ManagedMessage_receipts">{status}</div>;
    }
    const name = (id: string): string | undefined => {
        const member = room?.getMember(id);
        return member?.rawDisplayName || member?.name || client.getUser?.(id)?.displayName;
    };
    const label =
        ids.length === 1
            ? _t("company_chat|read_by", { name: readerLabel(ids[0], first, name(ids[0])) })
            : _t("company_chat|read_count", { readers: ids.length });
    return (
        <details className="mx_ManagedMessage_receipts">
            <summary title={_t("company_chat|readers")}>
                {own || ids.includes(client.getUserId() ?? "")
                    ? label
                    : _t("company_chat|unread_by_me", { readers: label })}
            </summary>
            <ul aria-label={_t("company_chat|readers")}>
                {ids.map((id) => (
                    <Reader key={id} id={id} name={name(id)} />
                ))}
            </ul>
        </details>
    );
}

/** A pointer must reveal the actual bubble before a read receipt may be sent. */
export function ManagedMessage({ event, children }: Props): JSX.Element {
    const store = useContext(MessageReadContext);
    const parts = useContext(TextMarkContext);
    const client = useContext(MatrixClientContext);
    const roomId = event.getRoomId();
    const id = event.replacingEventId() ?? event.getId() ?? "";
    const saved = id.startsWith("$") && !!roomId;
    const own = event.getSender() === client.getUserId();
    const [open, setOpen] = useState(false);
    const [readers, setReaders] = useState<readonly string[] | null>();
    const area = useRef<HTMLDivElement>(null);
    const pointer = useRef({ x: 0, y: 0 });

    useEffect(() => {
        if (saved) return store?.subscribe(roomId, id, setReaders);
    }, [store, roomId, id, saved]);

    useEffect(() => {
        if (!open) return;
        const hide = (): void => setOpen(false);
        const check = (): boolean => {
            const { x, y } = pointer.current;
            const hit = document.elementFromPoint(x, y);
            if (document.hidden || !document.hasFocus() || !hit || !area.current?.contains(hit)) {
                hide();
                return false;
            }
            return true;
        };
        // A quick pass which never painted a visible frame must not acknowledge a message.
        let frame = requestAnimationFrame(() => {
            if (!check()) return;
            frame = requestAnimationFrame(() => {
                if (check() && saved && !own) {
                    store?.reveal(roomId, id, SettingsStore.getValue("sendReadReceipts", roomId));
                }
            });
        });
        window.addEventListener("blur", hide);
        document.addEventListener("visibilitychange", hide);
        document.addEventListener("scroll", check, true);
        return () => {
            cancelAnimationFrame(frame);
            window.removeEventListener("blur", hide);
            document.removeEventListener("visibilitychange", hide);
            document.removeEventListener("scroll", check, true);
        };
    }, [open, saved, own, store, roomId, id]);

    const reveal = (e: React.PointerEvent): void => {
        if (e.pointerType === "touch" || document.hidden || !document.hasFocus()) return;
        pointer.current = { x: e.clientX, y: e.clientY };
        if (!open) setOpen(true);
    };

    return (
        <div className="mx_ManagedMessage">
            <div
                ref={area}
                className="mx_ManagedMessage_area"
                onPointerMove={reveal}
                onPointerDown={reveal}
                onPointerLeave={() => setOpen(false)}
                onPointerCancel={() => setOpen(false)}
            >
                <div
                    className="mx_ManagedMessage_body"
                    inert={!open}
                    aria-hidden={!open}
                    data-text-mark={parts?.join("")}
                    onCopy={(e) => {
                        const text = markedSelection();
                        if (text === null) return;
                        e.clipboardData.setData("text/plain", text);
                        e.preventDefault();
                    }}
                >
                    {children}
                </div>
                {!open && <span className="mx_ManagedMessage_mask">{_t("company_chat|hover")}</span>}
            </div>
            {saved && store && <Readers roomId={roomId} own={own} ids={readers} />}
        </div>
    );
}
