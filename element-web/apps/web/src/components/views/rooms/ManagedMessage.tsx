/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { MatrixEvent } from "matrix-js-sdk/src/matrix";

import MatrixClientContext from "../../../contexts/MatrixClientContext";
import { _t } from "../../../languageHandler";
import SettingsStore from "../../../settings/SettingsStore";
import Modal from "../../../Modal";
import ImageView from "../elements/ImageView";
import { MessageReadContext, type OpenMessage } from "../../../stores/MessageReadStore";
import { nickname, useUsername } from "../../../stores/Usernames";
import { markedSelection, markText, spaceText, TextMarkContext } from "../../../utils/messageMark";

interface Props {
    /** The original event ID owns the viewing window, including subsequent edits. */
    event: MatrixEvent;
    children: (visible: MatrixEvent) => ReactNode;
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

function millisecondsLeft(opened: OpenMessage): number {
    return Math.min(opened.deadline - performance.now(), opened.wallDeadline - Date.now());
}

/** Use the decoded original in memory. Closing the bubble also closes any enlarged view. */
function ReceivedImage({ url, name }: { url: string; name: string }): JSX.Element {
    const close = useRef<(() => void) | null>(null);
    useEffect(() => () => close.current?.(), []);
    const enlarge = (): void => {
        if (close.current) return;
        const dialog = Modal.createDialog(ImageView, { src: url, name }, "mx_Dialog_lightbox", undefined, true);
        close.current = () => dialog.close();
        void dialog.finished.then(() => {
            close.current = null;
        });
    };
    return (
        <button type="button" className="mx_ManagedMessage_image" onClick={enlarge}>
            <img alt={name} src={url} draggable={false} />
        </button>
    );
}

/** Only an explicit click can retrieve the body. The sender can reopen their own messages without a timer. */
export function ManagedMessage({ event, children }: Props): JSX.Element {
    const store = useContext(MessageReadContext);
    const parts = useContext(TextMarkContext);
    const client = useContext(MatrixClientContext);
    const roomId = event.getRoomId();
    const id = event.getId() ?? "";
    const saved = id.startsWith("$") && !!roomId;
    const own = event.getSender() === client.getUserId();
    const [opened, setOpened] = useState<OpenMessage>();
    const [seconds, setSeconds] = useState(0);
    const [status, setStatus] = useState<"closed" | "loading" | "visible" | "expired" | "error">("closed");
    const [readers, setReaders] = useState<readonly string[] | null>();
    const loading = useRef<AbortController | null>(null);

    useEffect(() => {
        if (!saved || !store) return;
        const unsubscribe = store.subscribe(roomId, id, (names, expired) => {
            setReaders(names);
            if (!own && expired) {
                loading.current?.abort();
                setOpened(undefined);
                setStatus("expired");
            }
        });
        return () => {
            loading.current?.abort();
            unsubscribe();
        };
    }, [store, roomId, id, saved, own]);

    useEffect(() => {
        if (!opened || !store || !roomId) return;
        let timer: number;
        const tick = (): void => {
            window.clearTimeout(timer);
            const ms = millisecondsLeft(opened);
            if (ms <= 0) {
                store.expire(roomId, id);
                return;
            }
            const count = Math.ceil(ms / 1000);
            setSeconds(count);
            timer = window.setTimeout(tick, Math.ceil(ms - (count - 1) * 1000));
        };
        tick();
        window.addEventListener("focus", tick);
        document.addEventListener("visibilitychange", tick);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener("focus", tick);
            document.removeEventListener("visibilitychange", tick);
            if (opened.imageUrl) URL.revokeObjectURL(opened.imageUrl);
        };
    }, [opened, store, roomId, id]);

    const reveal = async (e: React.MouseEvent): Promise<void> => {
        if (e.button !== 0 || loading.current || document.hidden || !document.hasFocus()) return;
        if (own) {
            setStatus("visible");
            return;
        }
        if (!saved || !store || status === "expired" || opened) return;
        const controller = new AbortController();
        loading.current = controller;
        setStatus("loading");
        try {
            const shared = SettingsStore.getValue("sendReadReceipts", roomId);
            const message = await store.open(roomId, id, shared, controller.signal);
            if (controller.signal.aborted || !message || millisecondsLeft(message) <= 0) {
                if (message?.imageUrl) URL.revokeObjectURL(message.imageUrl);
                if (!controller.signal.aborted) store.expire(roomId, id);
                return;
            }
            setSeconds(Math.ceil(millisecondsLeft(message) / 1000));
            setOpened(message);
            setStatus("visible");
        } catch {
            if (!controller.signal.aborted) setStatus("error");
        } finally {
            loading.current = null;
        }
    };

    const visible = useMemo(() => {
        if (!opened) return own ? event : undefined;
        // The original event stays covered for quotes, search, context menus and the room list.
        const copy = new MatrixEvent({ ...event.event, content: opened.content, unsigned: {} });
        copy.sender = event.sender;
        return copy;
    }, [event, opened, own]);
    const hint = _t(own ? "company_chat|click" : "company_chat|click_once");
    return (
        <div className="mx_ManagedMessage">
            <div className="mx_ManagedMessage_area">
                {status === "expired" ? (
                    <span className="mx_ManagedMessage_expired">{_t("company_chat|destroyed")}</span>
                ) : status === "visible" && visible ? (
                    <div
                        className="mx_ManagedMessage_body"
                        data-text-mark={parts?.join("")}
                        onCopy={(e) => {
                            const text = markedSelection();
                            if (text === null) return;
                            e.clipboardData.setData("text/plain", text);
                            e.preventDefault();
                        }}
                    >
                        {opened?.imageUrl ? (
                            <>
                                <ReceivedImage
                                    url={opened.imageUrl}
                                    name={opened.content.filename || opened.content.body || _t("common|image")}
                                />
                                {opened.content.filename &&
                                    opened.content.body &&
                                    opened.content.filename !== opened.content.body && (
                                        <div>{spaceText(markText(opened.content.body, parts), parts)}</div>
                                    )}
                            </>
                        ) : (
                            children(visible)
                        )}
                    </div>
                ) : (
                    <button
                        type="button"
                        className="mx_ManagedMessage_mask"
                        disabled={status === "loading"}
                        onClick={reveal}
                        aria-label={status === "error" ? _t("action|retry") : hint}
                    >
                        {status === "loading" ? (
                            _t("common|loading")
                        ) : status === "error" ? (
                            _t("company_chat|open_retry")
                        ) : (
                            <>
                                <span className="mx_ManagedMessage_label">{_t("company_chat|click")}</span>
                                <span className="mx_ManagedMessage_hint">{hint}</span>
                            </>
                        )}
                    </button>
                )}
            </div>
            {status === "visible" &&
                (own ? (
                    <button type="button" className="mx_ManagedMessage_hide" onClick={() => setStatus("closed")}>
                        {_t("company_chat|hide")}
                    </button>
                ) : (
                    <div className="mx_ManagedMessage_timer" role="timer">
                        {_t("company_chat|countdown", { seconds })}
                    </div>
                ))}
            {saved && store && <Readers roomId={roomId} own={own} ids={readers} />}
        </div>
    );
}
