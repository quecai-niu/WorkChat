/*
Modified by WorkChat, 2026-12-23.
Copyright 2026 quecai-niu

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { downloadRelease, fetchPolicy, matchesRelease, olderThan, parsePolicy } from "./windows-release.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const source = {
    appId: "org.company.workchatlab",
    origin: "https://127.0.0.1:18443",
    key: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
};
const data = Buffer.from("test package");
const version = "1.12.39";
const sha256 = createHash("sha256").update(data).digest("hex");
const payload = [source.appId, source.origin, version, data.length, sha256].join("\n");
const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
const release = { version, size: data.length, sha256, signature };
const policy = { release, minimum: version };
let directory: string;

beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "windows-update-"));
});

afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
});

it("compares numeric version segments, rejects paths and prevents downgrades", () => {
    expect(olderThan("1.12.9", version)).toBe(true);
    expect(olderThan("1.13.0", version)).toBe(false);
    expect(olderThan(version, version)).toBe(false);
    for (const bad of ["1.2", "../1.2.3", "1.2.03", "0.0.1-beta", "1.2.100000"]) {
        expect(() => olderThan(version, bad)).toThrow();
    }
});

it("checks the release identity and bounds the minimum version", () => {
    const text = JSON.stringify(policy);
    expect(parsePolicy(source, text)).toEqual(policy);
    expect(parsePolicy(source, JSON.stringify({ release: null, minimum: null })).release).toBeNull();
    expect(() => parsePolicy({ ...source, origin: "https://example.org" }, text)).toThrow();
    expect(() => parsePolicy({ ...source, appId: "org.company.workchat" }, text)).toThrow();
    expect(() => parsePolicy(source, JSON.stringify({ release, minimum: "1.12.40" }))).toThrow();
    for (const changed of [
        { size: 0 },
        { size: 123 },
        { version: "2.0.0" },
        { sha256: "0".repeat(64) },
        { signature: "" },
    ]) {
        expect(() => parsePolicy(source, JSON.stringify({ ...policy, release: { ...release, ...changed } }))).toThrow();
    }
});

it("uses only the fixed policy endpoint, without redirects or credentials", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify(policy)));
    expect(await fetchPolicy(source, request)).toEqual(policy);
    expect(request).toHaveBeenCalledWith(
        source.origin + "/_synapse/client/company/windows",
        expect.objectContaining({ redirect: "error", credentials: "omit", cache: "no-store" }),
    );
    await expect(fetchPolicy(source, async () => new Response(" ".repeat(8200)))).rejects.toThrow("Oversize");
});

it("keeps only a verified installer, reuses it and detects replacement", async () => {
    const request = vi.fn(async (url: string) =>
        url.endsWith(".json") ? new Response(null, { status: 404 }) : new Response(data),
    );
    const progress = vi.fn();
    const download = (): Promise<string> =>
        downloadRelease(source, release, directory, request, progress, new AbortController().signal);
    const file = await download();
    expect(progress).toHaveBeenLastCalledWith(100);
    expect(request).toHaveBeenCalledWith(
        source.origin + "/updates/windows/WorkChat-1.12.39-x64.exe",
        expect.objectContaining({ redirect: "error", credentials: "omit" }),
    );
    expect(await download()).toBe(file);
    expect(request).toHaveBeenCalledTimes(2);
    await writeFile(file, Buffer.alloc(data.length));
    expect(matchesRelease(file, release)).toBe(false);
    expect(await download()).toBe(file);
    expect(request).toHaveBeenCalledTimes(4);
    expect(matchesRelease(file, release)).toBe(true);
});

it("discards partial, wrong, oversized and cancelled downloads", async () => {
    for (const response of [
        new Response("", { status: 404 }),
        new Response("bad"),
        new Response(Buffer.alloc(data.length)),
        new Response(Buffer.alloc(64)),
        new Response(data, { headers: { "content-length": "4" } }),
    ]) {
        await expect(
            downloadRelease(
                source,
                release,
                directory,
                async (url) => (url.endsWith(".json") ? new Response(null, { status: 404 }) : response),
                vi.fn(),
                new AbortController().signal,
            ),
        ).rejects.toThrow();
        expect(await readdir(directory)).toEqual([]);
    }
    await expect(
        downloadRelease(source, release, directory, async () => new Response(data), vi.fn(), AbortSignal.abort()),
    ).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]);
});

const mirror = "https://downloads.example.org";
const name = "/WorkChat-" + version + "-x64";
const origin = source.origin + "/updates/windows" + name;
const base = Buffer.from("test package-old");
const changed = Buffer.from("pack");
const hash = (value: Buffer): string => createHash("sha256").update(value).digest("hex");
const delta = {
    base: hash(base),
    baseSize: base.length,
    sha256: hash(changed),
    size: changed.length,
    spans: [
        [0, 5],
        [-1, 4],
        [9, 3],
    ],
};

function delivery(changes: Record<string, unknown> = {}, signer = privateKey): string {
    const payload = JSON.stringify({ mirror, delta, ...changes });
    const message = ["WorkChat delivery v1", source.appId, source.origin, version, sha256, payload].join("\n");
    return JSON.stringify({ payload, signature: sign(null, Buffer.from(message), signer).toString("base64") });
}

async function runDownload(
    responses: (string | Buffer | Error)[],
    signal = new AbortController().signal,
): Promise<string[]> {
    const urls: string[] = [];
    const progress = vi.fn();
    const file = await downloadRelease(
        source,
        release,
        directory,
        async (url, init) => {
            urls.push(url);
            expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
            const item = responses.shift();
            if (item instanceof Error) throw item;
            if (item === undefined) throw new Error("Unexpected download");
            return new Response(typeof item === "string" ? item : new Uint8Array(item));
        },
        progress,
        signal,
    );
    expect(matchesRelease(file, release)).toBe(true);
    expect(progress).toHaveBeenLastCalledWith(100);
    expect((await readdir(directory)).filter((name) => name.includes(".part"))).toEqual([]);
    return urls;
}

it("rebuilds using only the mirror delta and never modifies the cached base", async () => {
    const old = path.join(directory, delta.base + ".exe");
    await writeFile(old, base);
    expect(await runDownload([delivery(), changed])).toEqual([origin + ".json", mirror + name + ".delta"]);
    expect(matchesRelease(old, { sha256: delta.base, size: base.length })).toBe(true);
});

it("also reuses the installer stored by NSIS after manual setup", async () => {
    vi.stubEnv("LOCALAPPDATA", directory);
    try {
        const cache = path.join(directory, "workchatlab-updater");
        await mkdir(cache);
        await writeFile(path.join(cache, "installer.exe"), base);
        expect(await runDownload([delivery({ mirror: null }), changed])).toEqual([origin + ".json", origin + ".delta"]);
    } finally {
        vi.unstubAllEnvs();
    }
});

it("skips the delta for a corrupt base and falls back when the mirror returns wrong bytes", async () => {
    await writeFile(path.join(directory, delta.base + ".exe"), Buffer.alloc(base.length));
    expect(await runDownload([delivery(), Buffer.alloc(data.length), data])).toEqual([
        origin + ".json",
        mirror + name + ".exe",
        origin + ".exe",
    ]);
});

it("retries the same delta from the origin before falling back to the full installer", async () => {
    await writeFile(path.join(directory, delta.base + ".exe"), base);
    expect(await runDownload([delivery(), new Error("network"), changed])).toEqual([
        origin + ".json",
        mirror + name + ".delta",
        origin + ".delta",
    ]);
});

it("rejects bad patch bytes from both sources and verifies the full fallback", async () => {
    await writeFile(path.join(directory, delta.base + ".exe"), base);
    expect(await runDownload([delivery(), "xxxx", "xy", data])).toEqual([
        origin + ".json",
        mirror + name + ".delta",
        origin + ".delta",
        mirror + name + ".exe",
    ]);
});

it("checks the entire rebuilt package even for a validly signed patch", async () => {
    await writeFile(path.join(directory, delta.base + ".exe"), base);
    const wrong = {
        ...delta,
        spans: [
            [1, 5],
            [-1, 4],
            [9, 3],
        ],
    };
    expect(await runDownload([delivery({ delta: wrong }), changed, data])).toEqual([
        origin + ".json",
        mirror + name + ".delta",
        mirror + name + ".exe",
    ]);
});

it("ignores tampered, oversized, foreign, or out-of-bounds plans", async () => {
    await writeFile(path.join(directory, delta.base + ".exe"), base);
    for (const text of [
        delivery().replace("downloads", "untrusted"),
        delivery({ mirror: mirror + ".example" }),
        delivery({}, generateKeyPairSync("ed25519").privateKey),
        delivery({
            delta: {
                ...delta,
                spans: [
                    [0, 8],
                    [-1, 3],
                ],
            },
        }),
        delivery({
            delta: {
                ...delta,
                spans: [
                    [9, 8],
                    [-1, 4],
                ],
            },
        }),
        delivery({
            delta: {
                ...delta,
                spans: [
                    [-2, 8],
                    [-1, 4],
                ],
            },
        }),
        delivery({ delta: { ...delta, base: "../escape" } }),
        "x".repeat(65537),
    ]) {
        expect(await runDownload([text, data])).toEqual([origin + ".json", origin + ".exe"]);
        await rm(path.join(directory, sha256 + ".exe"));
    }
});

it("does not start fallback downloads on cancellation", async () => {
    const controller = new AbortController();
    await writeFile(path.join(directory, delta.base + ".exe"), base);
    const request = vi.fn(async (url: string) => {
        if (url.endsWith(".json")) return new Response(delivery());
        controller.abort();
        return new Response(changed);
    });
    await expect(downloadRelease(source, release, directory, request, vi.fn(), controller.signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
    expect(await readdir(directory)).toEqual([delta.base + ".exe"]);
});
