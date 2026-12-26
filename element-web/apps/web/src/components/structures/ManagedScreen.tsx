/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { type MatrixClient, Method } from "matrix-js-sdk/src/matrix";
import { Button } from "@vector-im/compound-web";

import dis from "../../dispatcher/dispatcher";
import { _t } from "../../languageHandler";
import { companyApi } from "../../utils/managedChat";
import { retryPendingCaptures } from "../../utils/captureAudit";
import { MessageReadContext, MessageReadStore } from "../../stores/MessageReadStore";
import { GroupInbox } from "../views/dialogs/GroupInviteDialog";
import { installUsernames } from "../../stores/Usernames";
import { TextMarkContext, validFragments } from "../../utils/messageMark";

interface Props {
    client: MatrixClient;
    children: ReactNode;
}

interface Mark {
    user_id: string;
    png: string;
    tile_size?: number;
    bubble_png?: string;
    text_mark?: string[];
    usernames?: Record<string, string>;
}

function UpdateStatus(): JSX.Element | null {
    const [status, setStatus] = useState<{ message: string; percent: number | null }>();
    useEffect(() => window.electron?.onWindowsUpdate?.((message, percent) => setStatus({ message, percent })), []);
    if (!status?.message) return null;
    return (
        <div
            role="status"
            style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                padding: "8px 16px",
                fontSize: 13,
                background: "var(--cpd-color-bg-subtle-secondary)",
            }}
        >
            {status.message}
            {status.percent !== null && (
                <>
                    <progress aria-label={status.message} value={status.percent} max={100} style={{ flex: 1 }} />
                    <span>{status.percent}%</span>
                </>
            )}
        </div>
    );
}

/** Don't mount the timeline until the mark for this account has actually decoded. */
export function ManagedScreen({ client, children }: Props): JSX.Element {
    const [attempt, setAttempt] = useState(0);
    const [reads] = useState(() => new MessageReadStore(client));
    const [image, setImage] = useState<Mark>();
    const [failed, setFailed] = useState(false);
    const [ready, setReady] = useState(false);
    const [bubbleReady, setBubbleReady] = useState(false);
    const [accepted, setAccepted] = useState<boolean>();
    const userId = client.getUserId();
    const [target, setTarget] = useState(document.fullscreenElement ?? document.body);
    const [pixelRatio, setPixelRatio] = useState(window.devicePixelRatio);
    // Keep enough periods in small photos on scaled Windows displays without losing distant captures to JPEG.
    const tileSize = image?.tile_size && Math.min(image.tile_size, Math.max(256, Math.round(384 / pixelRatio)));

    useEffect(() => {
        const resize = (): void => setPixelRatio(window.devicePixelRatio);
        window.addEventListener("resize", resize);
        return () => window.removeEventListener("resize", resize);
    }, []);

    useEffect(() => {
        window.addEventListener("online", reads.refresh);
        window.addEventListener("focus", reads.refresh);
        document.addEventListener("visibilitychange", reads.refresh);
        return () => {
            window.removeEventListener("online", reads.refresh);
            window.removeEventListener("focus", reads.refresh);
            document.removeEventListener("visibilitychange", reads.refresh);
            reads.dispose();
        };
    }, [reads]);

    useEffect(() => {
        let active = true;
        const check = userId && window.electron?.workchatNotice?.(userId);
        if (check) {
            void check
                .catch(() => false)
                .then((confirmed) => {
                    if (active) setAccepted(confirmed);
                });
        } else {
            setAccepted(false);
        }
        return () => {
            active = false;
        };
    }, [userId]);

    const acknowledge = (): void => {
        if (userId) {
            void window.electron?.workchatNotice?.(userId, true).catch(() => {
                // A read-only profile can still acknowledge for this session.
            });
        }
        setAccepted(true);
    };

    const marksReady = ready && bubbleReady && !failed;
    useEffect(() => {
        if (accepted && marksReady && window.electron?.saveChatWindow) return retryPendingCaptures(client);
    }, [accepted, marksReady, client]);

    useEffect(() => {
        const update = (): void => setTarget(document.fullscreenElement ?? document.body);
        document.addEventListener("fullscreenchange", update);
        return () => document.removeEventListener("fullscreenchange", update);
    }, []);

    useEffect(() => {
        let active = true;
        let clearUsernames: (() => void) | undefined;
        setFailed(false);
        setReady(false);
        setBubbleReady(false);
        setImage(undefined);
        client.http
            .authedRequest<Mark>(Method.Get, "/mark", { v: "2", bubble: "1" }, undefined, {
                prefix: companyApi,
                localTimeoutMs: 15000,
            })
            .then((mark) => {
                if (!active) return;
                if (
                    mark.user_id !== client.getUserId() ||
                    !mark.png ||
                    (mark.bubble_png !== undefined && !/^[A-Za-z0-9+/]+={0,2}$/.test(mark.bubble_png)) ||
                    (mark.tile_size !== undefined && (mark.tile_size !== 352 || !validFragments(mark.text_mark)))
                ) {
                    setFailed(true);
                    return;
                }
                clearUsernames = installUsernames(client, mark.usernames);
                const prefix = "data:image/png;base64,";
                setBubbleReady(!mark.bubble_png);
                setImage({
                    ...mark,
                    png: prefix + mark.png,
                    bubble_png: mark.bubble_png && prefix + mark.bubble_png,
                });
            })
            .catch(() => {
                if (active) setFailed(true);
            });
        return () => {
            active = false;
            clearUsernames?.();
        };
    }, [client, attempt]);

    return (
        <>
            {image?.bubble_png && (
                <img
                    hidden
                    alt=""
                    data-testid="bubble-mark"
                    src={image.bubble_png}
                    onLoad={(event) => {
                        const { naturalWidth, naturalHeight } = event.currentTarget;
                        if (naturalWidth === 64 && naturalHeight === 64) setBubbleReady(true);
                        else setFailed(true);
                    }}
                    onError={() => setFailed(true)}
                />
            )}
            {image &&
                createPortal(
                    <div
                        aria-hidden="true"
                        style={{
                            position: "fixed",
                            inset: 0,
                            width: "100vw",
                            height: "100vh",
                            pointerEvents: "none",
                            userSelect: "none",
                            zIndex: 2147483647,
                            backgroundImage: image.tile_size ? `url("${image.png}")` : undefined,
                            backgroundSize: tileSize ? `${tileSize}px` : undefined,
                            backgroundRepeat: "repeat",
                        }}
                    >
                        {/* Decode the same resource before mounting messages. Older servers supply a full-window mark. */}
                        <img
                            alt=""
                            draggable={false}
                            data-testid="screen-mark"
                            style={{
                                width: "100%",
                                height: "100%",
                                opacity: image.tile_size ? 0 : 1,
                                pointerEvents: "none",
                            }}
                            src={image.png}
                            onLoad={() => setReady(true)}
                            onError={() => setFailed(true)}
                        />
                    </div>,
                    target,
                )}
            {marksReady && accepted ? (
                <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
                    <GroupInbox client={client} />
                    <div
                        className={image?.bubble_png ? "mx_ManagedTimeline" : undefined}
                        style={{
                            flex: 1,
                            minHeight: 0,
                            ...(image?.bubble_png && { "--workchat-bubble-mark": `url("${image.bubble_png}")` }),
                        }}
                    >
                        <MessageReadContext.Provider value={reads}>
                            <TextMarkContext.Provider value={image?.text_mark}>{children}</TextMarkContext.Provider>
                        </MessageReadContext.Provider>
                    </div>
                    <UpdateStatus />
                </div>
            ) : (
                <main style={{ display: "grid", height: "100dvh", placeItems: "center" }}>
                    <section style={{ maxWidth: 440, padding: 32, lineHeight: 1.7 }}>
                        {accepted === false && (
                            <>
                                <h1>{_t("company_chat|title")}</h1>
                                <p>{_t("company_chat|notice")}</p>
                            </>
                        )}
                        <div role="status">
                            {failed
                                ? _t("company_chat|failed")
                                : (!marksReady || accepted === undefined) && _t("company_chat|loading")}
                        </div>
                        <div style={{ display: "flex", gap: 12, marginTop: 24 }}>
                            {failed ? (
                                <Button onClick={() => setAttempt(attempt + 1)}>{_t("action|retry")}</Button>
                            ) : (
                                accepted === false && (
                                    <Button disabled={!marksReady} onClick={acknowledge}>
                                        {_t("company_chat|acknowledge")}
                                    </Button>
                                )
                            )}
                            {(failed || accepted === false) && (
                                <Button kind="secondary" onClick={() => dis.dispatch({ action: "logout" })}>
                                    {_t("action|logout")}
                                </Button>
                            )}
                        </div>
                    </section>
                </main>
            )}
        </>
    );
}
