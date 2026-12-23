/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, type ReactNode, useEffect, useState } from "react";
import { type LoginFlow, type MatrixClient, SSOAction } from "matrix-js-sdk/src/matrix";

import { _t, getCurrentLanguage } from "../../../languageHandler";
import PlatformPeg from "../../../PlatformPeg";
import { SettingLevel } from "../../../settings/SettingLevel";
import SettingsStore from "../../../settings/SettingsStore";

interface Props {
    /** Prevent a second request while checking the server or syncing. */
    busy: boolean;
    /** Offer a retry when the configured sign-in provider cannot be reached. */
    unavailable: boolean;
    /** Start the browser login or retry connecting to the server. */
    onClick: () => void;
    /** Recovery actions for an expired session. */
    children?: ReactNode;
}

const languages = { "zh-hans": "简体中文", "en": "English" };

interface SignInProps {
    /** Only this server-advertised identity provider may be used. */
    provider: string;
    flows?: LoginFlow[];
    client?: MatrixClient;
    fragmentAfterLogin?: string;
    busy: boolean;
    onRetry: () => void;
    children?: ReactNode;
}

/** Share the provider check between initial sign-in and expired sessions. */
export function ManagedSignIn({
    provider,
    flows,
    client,
    fragmentAfterLogin,
    busy,
    onRetry,
    children,
}: SignInProps): JSX.Element {
    const available = flows?.some(
        (flow) =>
            flow.type === "m.login.sso" &&
            "identity_providers" in flow &&
            flow.identity_providers?.some(({ id }) => id === provider),
    );

    const signIn = (): void => {
        if (!available || !client) return onRetry();
        PlatformPeg.get()?.startSingleSignOn(client, "sso", fragmentAfterLogin, provider, SSOAction.LOGIN);
    };

    return (
        <ManagedLogin busy={busy} unavailable={!busy && (!available || !client)} onClick={signIn}>
            {children}
        </ManagedLogin>
    );
}

/** Single sign-in card for the managed Windows client. */
export function ManagedLogin({ busy, unavailable, onClick, children }: Props): JSX.Element {
    const language = getCurrentLanguage().toLowerCase().startsWith("zh") ? "zh-hans" : "en";
    const [hasInvite, setHasInvite] = useState(false);
    useEffect(() => window.electron?.onGroupInvitePending?.(() => setHasInvite(true)), []);

    const changeLanguage = async (value: string): Promise<void> => {
        if (value === language) return;
        await SettingsStore.setValue("language", null, SettingLevel.DEVICE, value);
        PlatformPeg.get()?.reload();
    };

    return (
        <main className="mx_ManagedLogin" lang={language}>
            <img className="mx_ManagedLogin_lake" src="themes/element/img/backgrounds/lake.jpg" alt="" />
            <div className="mx_ManagedLogin_card">
                <img className="mx_ManagedLogin_logo" src="themes/element/img/logos/element-logo.svg" alt="" />
                <h1>{_t("company_chat|brand")}</h1>
                {hasInvite && <p role="status">{_t("company_chat|group_login")}</p>}
                {unavailable && <p role="alert">{_t("company_chat|login_unavailable")}</p>}
                <button
                    type="button"
                    className="mx_ManagedLogin_action"
                    disabled={busy}
                    aria-busy={busy}
                    onClick={onClick}
                >
                    {unavailable ? _t("action|retry") : _t("action|sign_in")}
                </button>
                {children}
                <label className="mx_ManagedLogin_language">
                    <svg
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        aria-hidden="true"
                    >
                        <circle cx="12" cy="12" r="9.4" />
                        <ellipse cx="12" cy="12" rx="4.1" ry="9.4" />
                        <path d="M2.6 12h18.8" />
                    </svg>
                    <span aria-hidden="true">{languages[language]}</span>
                    <svg
                        width="14"
                        height="14"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeWidth="1.65"
                        aria-hidden="true"
                    >
                        <path d="m4 6 4 4 4-4" />
                    </svg>
                    <select
                        aria-label={_t("language_dropdown_label")}
                        value={language}
                        onChange={(event) => void changeLanguage(event.target.value)}
                    >
                        {Object.entries(languages).map(([value, label]) => (
                            <option key={value} value={value} lang={value}>
                                {label}
                            </option>
                        ))}
                    </select>
                </label>
            </div>
        </main>
    );
}
