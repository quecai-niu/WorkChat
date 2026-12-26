/*
Modified by WorkChat, 2026-12-26.
Copyright 2024 New Vector Ltd.
Copyright 2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, it, expect, vi } from "vitest";

import { EmojiPart, PlainPart } from "./parts";
import { createPartCreator } from "./__mocks__";
import SdkConfig from "../SdkConfig";

describe("editor/parts", () => {
    describe("appendUntilRejected", () => {
        const femaleFacepalmEmoji = "🤦‍♀️";

        it("starts a WorkChat mention after Chinese text but preserves email addresses and pasted text", () => {
            const config = vi.spyOn(SdkConfig, "get").mockReturnValue(true);
            try {
                const part = new PlainPart("你好");
                expect(part.appendUntilRejected("@", "insertText")).toBe("@");
                expect(part.appendUntilRejected("@小林", "insertFromPaste")).toBeUndefined();
                expect(new PlainPart("me").appendUntilRejected("@example.com", "insertText")).toBeUndefined();
            } finally {
                config.mockRestore();
            }
        });

        it("should not accept emoji strings into type=plain", () => {
            const part = new PlainPart();
            expect(part.appendUntilRejected(femaleFacepalmEmoji, "")).toEqual(femaleFacepalmEmoji);
            expect(part.text).toEqual("");
        });

        it("should accept emoji strings into type=emoji", () => {
            const part = new EmojiPart();
            expect(part.appendUntilRejected(femaleFacepalmEmoji, "")).toBeUndefined();
            expect(part.text).toEqual(femaleFacepalmEmoji);
        });
    });

    it("should not explode on room pills for unknown rooms", () => {
        const pc = createPartCreator();
        const part = pc.roomPill("#room:server");
        expect(() => part.toDOMNode()).not.toThrow();
    });
});
