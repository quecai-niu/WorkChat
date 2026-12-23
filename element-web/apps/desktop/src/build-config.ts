/*
Modified by WorkChat, 2026-12-23.
Copyright 2025 New Vector Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import path from "node:path";
import { fileURLToPath } from "node:url";
import { type JsonObject } from "shared-types";

import { loadJsonFile } from "./utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let buildConfig: BuildConfig;

interface BuildConfig {
    // Application User Model ID
    appId: string;
    // Protocol string used for OIDC callbacks
    protocol: string;
    // Subject name of the code signing cert used for Windows packages, if signed
    // used as a basis for the Tray GUID which must be rolled if the certificate changes.
    windowsCertSubjectName: string | undefined;
    // Only present in the isolated loopback lab package.
    labCertificateSha256?: string;
    workchatUpdate?: { origin: string; key: string };
}

export function getBuildConfig(): BuildConfig {
    if (!buildConfig) {
        const packageJson = loadJsonFile<JsonObject>(path.join(__dirname, "..", "package.json"));
        buildConfig = {
            appId: (packageJson["electron_appId"] as string) || "im.riot.app",
            protocol: (packageJson["electron_protocol"] as string) || "io.element.desktop",
            windowsCertSubjectName: packageJson["electron_windows_cert_sn"] as string,
            labCertificateSha256: packageJson["electron_lab_certificate_sha256"] as string | undefined,
            workchatUpdate: packageJson["workchat_update"] as BuildConfig["workchatUpdate"],
        };
    }

    return buildConfig;
}
