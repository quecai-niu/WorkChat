/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createHash, createPublicKey, verify } from "node:crypto";
import { open } from "node:fs/promises";

import type { UpdateSource, WindowsRelease } from "./windows-release.js";

interface Delta {
    base: string;
    baseSize: number;
    sha256: string;
    size: number;
    spans: [number, number][];
}

export interface Delivery {
    mirror: string | null;
    delta: Delta | null;
}

function validateDelta(delta: Delta, release: WindowsRelease): void {
    const { base, baseSize, size, sha256, spans } = delta;
    if (
        typeof base !== "string" ||
        !/^[a-f0-9]{64}$/.test(base) ||
        typeof sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(baseSize) ||
        baseSize < 1 ||
        baseSize > 512 * 1024 * 1024 ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size >= release.size ||
        !Array.isArray(spans) ||
        spans.length > 2048
    )
        throw new Error("Invalid delta metadata");
    let copied = 0;
    let added = 0;
    for (const span of spans) {
        if (!Array.isArray(span) || span.length !== 2) throw new Error("Invalid delta span");
        const [offset, length] = span;
        if (
            !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(length) ||
            length < 1 ||
            length > release.size ||
            offset < -1 ||
            (offset !== -1 && offset + length > baseSize)
        )
            throw new Error("Invalid delta range");
        if (offset === -1) added += length;
        else copied += length;
    }
    if (added !== size || copied + added !== release.size) throw new Error("Invalid delta lengths");
}

/** A delivery plan cannot authorize a different release, host, app or signing key. */
export function parseDelivery(source: UpdateSource, release: WindowsRelease, text: string): Delivery {
    const { payload, signature } = JSON.parse(text);
    if (typeof payload !== "string" || typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature))
        throw new Error("Invalid delivery metadata");
    const input = ["WorkChat delivery v1", source.appId, source.origin, release.version, release.sha256, payload];
    const key = createPublicKey({ key: Buffer.from(source.key, "base64"), type: "spki", format: "der" });
    if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, Buffer.from(input.join("\n")), key, Buffer.from(signature, "base64"))
    )
        throw new Error("Invalid delivery signature");
    const { mirror, delta } = JSON.parse(payload);
    if (mirror !== null && mirror !== "https://downloads.example.org") throw new Error("Invalid download origin");
    if (delta !== null) validateDelta(delta, release);
    return { mirror, delta };
}

/** Copy only bounded ranges. The file is never executable until its full release hash has matched. */
export async function rebuildInstaller(
    base: string,
    patch: string,
    output: string,
    delta: Delta,
    release: WindowsRelease,
    progress: (value: number) => void,
    signal: AbortSignal,
): Promise<void> {
    await using source = await open(base, "r");
    await using changes = await open(patch, "r");
    await using target = await open(output, "wx");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let written = 0;
    let next = 0;
    let last = -1;
    for (const [offset, length] of delta.spans) {
        const input = offset === -1 ? changes : source;
        let position = offset === -1 ? next : offset;
        if (offset === -1) next += length;
        let remaining = length;
        while (remaining > 0) {
            signal.throwIfAborted();
            const size = Math.min(remaining, buffer.length);
            const { bytesRead } = await input.read(buffer, 0, size, position);
            if (bytesRead === 0) throw new Error("Truncated delta input");
            const chunk = buffer.subarray(0, bytesRead);
            hash.update(chunk);
            await target.writeFile(chunk);
            remaining -= bytesRead;
            position += bytesRead;
            written += bytesRead;
            const percent = 85 + Math.floor((written * 14) / release.size);
            if (percent !== last) progress(percent);
            last = percent;
        }
    }
    if (written !== release.size || hash.digest("hex") !== release.sha256)
        throw new Error("Rebuilt installer mismatch");
}
