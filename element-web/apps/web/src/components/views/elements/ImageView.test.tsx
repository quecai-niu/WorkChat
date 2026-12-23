/*
Modified by WorkChat, 2026-12-23.
 * Copyright 2024 New Vector Ltd.
 * Copyright 2024 The Matrix.org Foundation C.I.C.
 *
 * SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
 * Please see LICENSE files in the repository root for full details.
 */

// @vitest-environment happy-dom

import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { act, render, fireEvent, waitFor } from "test-utils-rtl";
import userEvent from "@testing-library/user-event";
import fetchMock from "@fetch-mock/vitest";
import { MatrixEvent, MatrixEventEvent } from "matrix-js-sdk/src/matrix";
import { stubClient } from "test-utils";
import {
    MockViewModel,
    type LightboxNavigationViewActions,
    type LightboxNavigationViewSnapshot,
} from "@element-hq/web-shared-components";

import ImageView from "./ImageView";
import SdkConfig from "../../../SdkConfig";
import { FileDownloader } from "../../../utils/FileDownloader";
import Modal from "../../../Modal";
import ErrorDialog from "../dialogs/ErrorDialog";

vi.mock("../../../utils/FileDownloader");

class TestNavigationViewModel
    extends MockViewModel<LightboxNavigationViewSnapshot>
    implements LightboxNavigationViewActions
{
    public goToPrevious = vi.fn();
    public goToNext = vi.fn();

    public constructor(snapshot: Partial<LightboxNavigationViewSnapshot> = {}) {
        super({ canGoToPrevious: true, canGoToNext: true, isNavigating: false, ...snapshot });
    }
}

describe("<ImageView />", () => {
    afterEach(() => {
        vi.resetAllMocks();
        SdkConfig.put({});
    });

    it("closes only the currently displayed image when managed history is cleared", () => {
        stubClient();
        SdkConfig.put({ company_chat: true });
        const image = {
            type: "m.room.message",
            origin_server_ts: Date.now(),
            content: { body: "photo.png", msgtype: "m.image", url: "mxc://test.dummy/photo.png" },
        };
        const first = new MatrixEvent({ ...image, event_id: "$a" });
        const second = new MatrixEvent({ ...image, event_id: "$b" });
        const clear = new MatrixEvent({ type: "m.room.redaction", event_id: "$synthetic_redaction" });
        const onFinished = vi.fn();
        const view = (event: MatrixEvent): React.ReactElement => (
            <ImageView src="https://example.com/image.png" mxEvent={event} onFinished={onFinished} />
        );
        const { rerender, unmount } = render(view(first));
        rerender(view(second));
        first.emit(MatrixEventEvent.BeforeRedaction, first, clear);
        expect(onFinished).not.toHaveBeenCalled();
        second.emit(MatrixEventEvent.BeforeRedaction, second, clear);
        expect(onFinished).toHaveBeenCalledTimes(1);
        unmount();
        second.emit(MatrixEventEvent.BeforeRedaction, second, clear);
        expect(onFinished).toHaveBeenCalledTimes(1);
    });

    it("renders correctly", () => {
        const { container } = render(<ImageView src="https://example.com/image.png" onFinished={vi.fn()} />);
        expect(container).toMatchSnapshot();
    });

    it("should close on Escape when the lightbox itself has focus", async () => {
        const onFinished = vi.fn();
        const { getByRole } = render(<ImageView src="https://example.com/image.png" onFinished={onFinished} />);
        const lightbox = getByRole("dialog");
        // Clicking non-interactive content, like the image, focuses the nearest focusable ancestor. Unless that
        // is the lightbox, focus falls back to the body, where the lightbox never sees the Escape key.
        expect(lightbox).toHaveAttribute("tabindex", "-1");
        lightbox.focus();
        expect(lightbox).toHaveFocus();

        await userEvent.keyboard("{Escape}");
        expect(onFinished).toHaveBeenCalled();
    });

    it("should download on click", async () => {
        fetchMock.get("https://example.com/image.png", "TESTFILE");
        const { getByRole } = render(
            <ImageView src="https://example.com/image.png" name="filename.png" onFinished={vi.fn()} />,
        );
        fireEvent.click(getByRole("button", { name: "Download" }));
        await waitFor(() =>
            expect(vi.mocked(FileDownloader).mock.instances[0].download).toHaveBeenCalledWith({
                blob: expect.anything(),
                name: "filename.png",
            }),
        );
        expect(fetchMock).toHaveFetched("https://example.com/image.png");
    });

    it("should use event as download source if given", async () => {
        stubClient();

        const event = new MatrixEvent({
            event_id: "$eventId",
            type: "m.image",
            content: {
                body: "fromEvent.png",
                url: "mxc://test.dummy/fromEvent.png",
                file_name: "filename.png",
            },
            origin_server_ts: new Date(2000, 0, 1, 0, 0, 0, 0).getTime(),
        });

        fetchMock.get("http://this.is.a.url/test.dummy/fromEvent.png", "TESTFILE");
        const { getByRole } = render(
            <ImageView src="https://test.dummy/fromSrc.png" name="fromName.png" onFinished={vi.fn()} mxEvent={event} />,
        );
        fireEvent.click(getByRole("button", { name: "Download" }));
        await waitFor(() =>
            expect(vi.mocked(FileDownloader).mock.instances[0].download).toHaveBeenCalledWith({
                blob: expect.anything(),
                name: "fromEvent.png",
            }),
        );
        expect(fetchMock).toHaveFetched("http://this.is.a.url/test.dummy/fromEvent.png");
    });

    it("should start download on Ctrl+S", async () => {
        fetchMock.get("https://example.com/image.png", "TESTFILE");

        const { container } = render(
            <ImageView src="https://example.com/image.png" name="filename.png" onFinished={vi.fn()} />,
        );

        const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
        dialog?.focus();

        fireEvent.keyDown(dialog!, { key: "s", code: "KeyS", ctrlKey: true });

        await waitFor(() => {
            expect(vi.mocked(FileDownloader).mock.instances[0].download).toHaveBeenCalledWith({
                blob: expect.anything(),
                name: "filename.png",
            });
        });

        expect(fetchMock).toHaveFetched("https://example.com/image.png");
    });

    describe("navigation", () => {
        it("shows no navigation buttons without a navigation view model", () => {
            const { queryByRole } = render(<ImageView src="https://example.com/image.png" onFinished={vi.fn()} />);
            expect(queryByRole("button", { name: "Previous" })).toBeNull();
            expect(queryByRole("button", { name: "Next" })).toBeNull();
        });

        it("shows the navigation buttons beside the image", () => {
            const navigation = new TestNavigationViewModel({ canGoToPrevious: false });
            const { getByRole, queryByRole } = render(
                <ImageView src="https://example.com/image.png" onFinished={vi.fn()} navigation={navigation} />,
            );
            expect(queryByRole("button", { name: "Previous" })).toBeNull();

            fireEvent.click(getByRole("button", { name: "Next" }));
            expect(navigation.goToNext).toHaveBeenCalled();
        });

        it("navigates with the arrow keys", () => {
            const navigation = new TestNavigationViewModel();
            const onFinished = vi.fn();
            const { container } = render(
                <ImageView src="https://example.com/image.png" onFinished={onFinished} navigation={navigation} />,
            );
            const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;

            fireEvent.keyDown(dialog, { key: "ArrowLeft" });
            expect(navigation.goToPrevious).toHaveBeenCalledTimes(1);
            fireEvent.keyDown(dialog, { key: "ArrowRight" });
            expect(navigation.goToNext).toHaveBeenCalledTimes(1);
            expect(onFinished).not.toHaveBeenCalled();
        });

        it("resets zoom and rotation when the image changes", () => {
            const navigation = new TestNavigationViewModel();
            const { container, getByRole, rerender } = render(
                <ImageView src="https://example.com/image.png" onFinished={vi.fn()} navigation={navigation} />,
            );
            const image = container.querySelector<HTMLImageElement>(".mx_ImageView_image")!;
            fireEvent.click(getByRole("button", { name: "Rotate Right" }));
            expect(image.style.transform).toContain("rotate(90deg)");

            rerender(<ImageView src="https://example.com/other.png" onFinished={vi.fn()} navigation={navigation} />);
            expect(image.getAttribute("src")).toBe("https://example.com/other.png");
            expect(image.style.transform).toContain("rotate(0deg)");
        });
    });

    it("shows an error in place of an image that could not be loaded", () => {
        const { container, getByText } = render(<ImageView src={null} onFinished={vi.fn()} />);
        expect(getByText("Unable to show image due to error")).toBeInTheDocument();
        expect(container.querySelector(".mx_ImageView_image")).not.toBeVisible();
    });

    it("keeps the decoded thumbnail on failure and replaces it when retry succeeds", () => {
        const thumb = document.createElement("img");
        Object.defineProperties(thumb, {
            src: { value: "blob:thumb" },
            complete: { value: true },
            naturalWidth: { value: 800 },
            naturalHeight: { value: 490 },
        });
        const drawImage = vi.fn();
        const context = vi
            .spyOn(HTMLCanvasElement.prototype, "getContext")
            .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
        try {
            const onFinished = vi.fn();
            const { container, getByRole, queryByRole } = render(
                <ImageView
                    src="https://example.com/original.png"
                    onFinished={onFinished}
                    thumbnailInfo={{
                        positionX: 0,
                        positionY: 0,
                        width: 200,
                        height: 122,
                        preview: { image: thumb, src: thumb.src },
                    }}
                />,
            );
            expect(drawImage).toHaveBeenCalledWith(thumb, 0, 0, 800, 490);
            const original = container.querySelector("img.mx_ImageView_image")!;
            fireEvent.error(original);
            expect(getByRole("status")).toHaveTextContent("Error downloading image");
            expect(container.querySelector("canvas")).toBeInTheDocument();
            const retry = getByRole("button", { name: "Retry" });
            fireEvent.mouseDown(retry);
            fireEvent.click(retry);
            expect(onFinished).not.toHaveBeenCalled();
            const retried = container.querySelector("img.mx_ImageView_image")!;
            expect(retried).not.toBe(original);
            expect(retried).toHaveAttribute("src", "https://example.com/original.png");
            Object.defineProperties(retried, { naturalWidth: { value: 2093 }, naturalHeight: { value: 1283 } });
            fireEvent.load(retried);
            expect(queryByRole("status")).toBeNull();
            expect(container.querySelector("canvas")).toBeNull();
            expect(retried).toBeVisible();
            expect((retried as HTMLImageElement).style.transform).not.toContain("scale(0)");
        } finally {
            context.mockRestore();
        }
    });

    it("offers a retry for a stalled image, resets on navigation and accepts late success", () => {
        vi.useFakeTimers();
        try {
            const { container, getByRole, queryByRole, rerender, unmount } = render(
                <ImageView src="https://example.com/slow.png" onFinished={vi.fn()} />,
            );
            act(() => {
                vi.advanceTimersByTime(15000);
            });
            expect(getByRole("button", { name: "Retry" })).toBeVisible();
            rerender(<ImageView src="https://example.com/next.png" onFinished={vi.fn()} />);
            expect(queryByRole("button", { name: "Retry" })).toBeNull();
            const image = container.querySelector<HTMLImageElement>("img.mx_ImageView_image")!;
            Object.defineProperties(image, {
                complete: { value: true },
                naturalWidth: { value: 2093 },
                naturalHeight: { value: 1283 },
            });
            act(() => {
                vi.advanceTimersByTime(15000);
            });
            expect(queryByRole("status")).toBeNull();
            expect(image.style.transform).not.toContain("scale(0)");
            unmount();
        } finally {
            vi.useRealTimers();
        }
    });

    it("closes on Escape key", () => {
        const onFinished = vi.fn();
        const { container } = render(<ImageView src="https://example.com/image.png" onFinished={onFinished} />);

        const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
        fireEvent.keyDown(dialog, { key: "Escape" });

        expect(onFinished).toHaveBeenCalledTimes(1);
    });

    it("zooms in and out via toolbar buttons after image load", async () => {
        const { container, getByRole } = render(<ImageView src="https://example.com/image.png" onFinished={vi.fn()} />);

        const wrapper = container.querySelector<HTMLDivElement>(".mx_ImageView_image_wrapper")!;
        const img = container.querySelector<HTMLImageElement>("img.mx_ImageView_image")!;

        expect(wrapper).toBeTruthy();
        expect(img).toBeTruthy();

        Object.defineProperty(wrapper, "clientWidth", { value: 800, configurable: true });
        Object.defineProperty(wrapper, "clientHeight", { value: 600, configurable: true });

        Object.defineProperty(img, "naturalWidth", { value: 1600, configurable: true });
        Object.defineProperty(img, "naturalHeight", { value: 1200, configurable: true });

        fireEvent.load(img);

        const zoomIn = getByRole("button", { name: "Zoom in" });
        const zoomOut = getByRole("button", { name: "Zoom out" });

        const initialTransform = img.style.transform;
        expect(initialTransform).toContain("scale(");

        fireEvent.click(zoomIn);
        const afterZoomIn = img.style.transform;
        expect(afterZoomIn).toContain("scale(");
        expect(afterZoomIn).not.toEqual(initialTransform);

        fireEvent.click(zoomOut);
        const afterZoomOut = img.style.transform;
        expect(afterZoomOut).toContain("scale(");
        expect(afterZoomOut).not.toEqual(afterZoomIn);
    });

    it("should handle download errors", async () => {
        const modalSpy = vi.spyOn(Modal, "createDialog");
        fetchMock.get("https://example.com/image.png", { status: 500 });
        const { getByRole } = render(
            <ImageView src="https://example.com/image.png" name="filename.png" onFinished={vi.fn()} />,
        );
        fireEvent.click(getByRole("button", { name: "Download" }));
        await waitFor(() =>
            expect(modalSpy).toHaveBeenCalledWith(
                ErrorDialog,
                expect.objectContaining({
                    title: "Download failed",
                }),
            ),
        );
    });
});
