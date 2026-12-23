/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

import { type Delivery, parseDelivery, rebuildInstaller } from "./windows-delta.js";

export interface UpdateSource {
    appId: string;
    origin: string;
    key: string;
}

export interface WindowsRelease {
    version: string;
    size: number;
    sha256: string;
    signature: string;
}

export interface UpdatePolicy {
    release: WindowsRelease | null;
    minimum: string | null;
}

function validVersion(value: unknown): value is string {
    return typeof value === "string" && /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(value);
}

export function olderThan(current: string, target: string): boolean {
    if (!validVersion(current) || !validVersion(target)) throw new Error("Invalid WorkChat version");
    const right = target.split(".").map(Number);
    for (const [index, part] of current.split(".").entries()) {
        if (Number(part) !== right[index]) return Number(part) < right[index];
    }
    return false;
}

/** Only the embedded app identity, host and signing key can authorize a package. */
export function parsePolicy(source: UpdateSource, text: string): UpdatePolicy {
    if (text.length > 8192) throw new Error("Oversize update policy");
    const { release, minimum } = JSON.parse(text);
    if (release === null && minimum === null) return { release, minimum };
    const { version, size, sha256, signature } = release;
    if (
        !validVersion(version) ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > 512 * 1024 * 1024 ||
        typeof sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(sha256) ||
        typeof signature !== "string" ||
        !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
        (minimum !== null && olderThan(version, minimum))
    )
        throw new Error("Invalid update policy");
    const key = createPublicKey({ key: Buffer.from(source.key, "base64"), type: "spki", format: "der" });
    const payload = [source.appId, source.origin, version, size, sha256].join("\n");
    if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64"))
    )
        throw new Error("Invalid WorkChat release signature");
    return { release: { version, size, sha256, signature }, minimum };
}

type RequestFile = (url: string, init: RequestInit) => Promise<Response>;
type FileDigest = Pick<WindowsRelease, "sha256" | "size">;

async function readMetadata(url: string, request: RequestFile, limit: number, signal: AbortSignal): Promise<string> {
    const response = await request(url, {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal,
    });
    if (response.status !== 200 || !response.body || response.redirected) {
        await response.body?.cancel().catch(() => {});
        throw new Error("No update metadata");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) {
            await reader.cancel();
            throw new Error("Oversize update metadata");
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
}

export async function fetchPolicy(source: UpdateSource, request: RequestFile): Promise<UpdatePolicy> {
    const url = source.origin + "/_synapse/client/company/windows";
    return parsePolicy(source, await readMetadata(url, request, 8192, AbortSignal.timeout(8000)));
}

/** Recheck cached bytes immediately before starting NSIS. */
export function matchesRelease(file: string, release: FileDigest): boolean {
    try {
        const fd = openSync(file, "r");
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size !== release.size) return false;
            const hash = createHash("sha256");
            const buffer = Buffer.allocUnsafe(1024 * 1024);
            let count = 0;
            while (count < release.size) {
                const length = readSync(fd, buffer, 0, Math.min(buffer.length, release.size - count), null);
                if (!length) return false;
                hash.update(buffer.subarray(0, length));
                count += length;
            }
            return hash.digest("hex") === release.sha256;
        } finally {
            closeSync(fd);
        }
    } catch {
        return false;
    }
}

/** NSIS also keeps a full installer after a manual installation. Never modify that copy. */
function findBase(source: UpdateSource, directory: string, expected: FileDigest): string | undefined {
    const cached = path.join(directory, expected.sha256 + ".exe");
    if (matchesRelease(cached, expected)) return cached;
    const local = process.env.LOCALAPPDATA;
    const app = source.appId === "org.company.workchat" ? "workchat" : "workchatlab";
    if (local) {
        const installer = path.join(local, app + "-updater", "installer.exe");
        if (matchesRelease(installer, expected)) return installer;
    }
}

/** Stop a stalled connection without imposing a short total timeout on a slow download. */
async function downloadFile(
    url: string,
    expected: FileDigest,
    part: string,
    request: RequestFile,
    onProgress: (percent: number) => void,
    limit: number,
    signal: AbortSignal,
): Promise<void> {
    const stall = new AbortController();
    const deadline = setTimeout(() => stall.abort(), 20000);
    const active = AbortSignal.any([signal, stall.signal]);
    try {
        active.throwIfAborted();
        const response = await request(url, {
            cache: "no-store",
            redirect: "error",
            credentials: "omit",
            signal: active,
        });
        const length = response.headers.get("content-length");
        if (
            response.status !== 200 ||
            response.redirected ||
            !response.body ||
            (length !== null && Number(length) !== expected.size)
        ) {
            await response.body?.cancel().catch(() => {});
            throw new Error("Invalid installer response");
        }
        const reader = response.body.getReader();
        try {
            const hash = createHash("sha256");
            let bytes = 0;
            let percent = -1;
            await using handle = await open(part, "wx");
            for (;;) {
                active.throwIfAborted();
                const { done, value } = await reader.read();
                if (done) break;
                deadline.refresh();
                bytes += value.length;
                if (bytes > expected.size) throw new Error("Oversize installer");
                hash.update(value);
                await handle.writeFile(value);
                const next = Math.floor((bytes * limit) / expected.size);
                if (percent !== next) {
                    percent = next;
                    onProgress(percent);
                }
            }
            active.throwIfAborted();
            if (bytes !== expected.size || hash.digest("hex") !== expected.sha256)
                throw new Error("Installer mismatch");
        } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
        }
    } finally {
        clearTimeout(deadline);
    }
}

export async function downloadRelease(
    source: UpdateSource,
    release: WindowsRelease,
    directory: string,
    request: RequestFile,
    onProgress: (percent: number) => void,
    signal: AbortSignal,
): Promise<string> {
    signal.throwIfAborted();
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, release.sha256 + ".exe");
    if (matchesRelease(file, release)) return file;

    const name = "WorkChat-" + release.version + "-x64";
    const origin = source.origin + "/updates/windows/" + name;
    let plan: Delivery = { mirror: null, delta: null };
    try {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
        plan = parseDelivery(source, release, await readMetadata(origin + ".json", request, 65536, timeout));
    } catch {
        // Older releases have no delivery plan. Invalid plans must never change the download origin.
        signal.throwIfAborted();
    }
    const { mirror, delta } = plan;
    const fetchFile = async (extension: string, expected: FileDigest, output: string, limit: number): Promise<void> => {
        if (mirror) {
            try {
                await downloadFile(
                    mirror + "/" + name + extension,
                    expected,
                    output,
                    request,
                    onProgress,
                    limit,
                    signal,
                );
                return;
            } catch {
                signal.throwIfAborted();
                await rm(output, { force: true });
                console.warn("WorkChat mirror failed, retrying from origin");
            }
        }
        await downloadFile(origin + extension, expected, output, request, onProgress, limit, signal);
    };

    const part = path.join(directory, randomUUID() + ".part");
    try {
        const base = delta && findBase(source, directory, { sha256: delta.base, size: delta.baseSize });
        let rebuilt = false;
        if (delta && base) {
            const patch = part + ".delta";
            try {
                await fetchFile(".delta", delta, patch, 85);
                await rebuildInstaller(base, patch, part, delta, release, onProgress, signal);
                rebuilt = true;
                console.log("WorkChat delta verified", release.version, delta.size, release.size);
            } catch {
                signal.throwIfAborted();
                await rm(part, { force: true });
                console.warn("WorkChat delta unavailable, using full installer");
            } finally {
                await rm(patch, { force: true });
            }
        }
        if (!rebuilt) await fetchFile(".exe", release, part, 99);
        signal.throwIfAborted();
        await rename(part, file);
        onProgress(100);
        return file;
    } finally {
        await rm(part, { force: true });
    }
}
