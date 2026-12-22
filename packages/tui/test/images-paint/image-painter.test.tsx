/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, createSurface, isUiNode, type JSXNode, settle, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { RESERVED_ROW, reservedRows } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { kittyPlacementRows, kittyTransmit } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages, type TerminalImagesOptions } from "@oh-my-pi/pi-tui/driver/images/store";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { type PaintEnvironment, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

import { PNG_1PX, terminalCapabilities } from "../helpers/Utui1";

const theme = loadThemeSync("dark");
const PNG_BYTES = Buffer.from(PNG_1PX, "base64");
const BLOB = registerBlob(PNG_BYTES, "image/png");

function store(overrides: Partial<TerminalCapabilities> = {}, options: Partial<TerminalImagesOptions> = {}) {
	const caps = signal(
		terminalCapabilities({
			images: "kitty",
			kittyKeyboard: true,
			hyperlinks: false,
			cell: { w: 10, h: 20 },
			...overrides,
		}),
	);
	const images = new TerminalImages({ capabilities: caps, ...options });
	return { images, seam: driverImages(images, caps) };
}

function one(jsx: JSXNode): UiNode {
	if (!isUiNode(jsx)) throw new Error("expected one node");
	return jsx;
}

/** Paint inside a root (images are referenced by the painting computation); returns the rows and a disposer. */
function paint(env: PaintEnvironment, node: UiNode, width: number, height?: number): readonly string[] {
	return paintNode(env, node, width, height).rows;
}

describe("image painter", () => {
	test("without terminal images: the muted alt, cut to the width", () => {
		createRoot(dispose => {
			const env = staticEnvironment(theme);
			const node = one(<image blob={BLOB} w={100} h={100} alt="[Image: shot.png]" />);
			expect(paint(env, node, 40)).toEqual([theme.fg("muted", "[Image: shot.png]")]);
			expect(paint(env, node, 8).map(stripEscapes)).toEqual(["[Image:…"]);
			dispose();
		});
	});

	test("kitty: per-row placements at the fitted box; the frame transmits the blob once", () => {
		createRoot(dispose => {
			const { images, seam } = store();
			const env = staticEnvironment(theme, { images: seam });
			// 100×100 px on 10×20 cells, capped at 4 columns: 4×2 cells.
			const node = one(<image blob={BLOB} w={100} h={100} alt="a" max={{ w: "4ch" }} />);
			const rows = paint(env, node, 40);
			expect(images.settle()).toBe(false);
			const { uploads, commands } = images.takeSequences("main", rows);
			const sequences = uploads + commands;
			const id = Number(/i=(\d+)/.exec(sequences)?.[1]);
			expect(sequences).toBe(kittyTransmit(PNG_1PX, id));
			expect(rows).toEqual(kittyPlacementRows({ id, widthPx: 100, heightPx: 100 }, 4, 2, 1));
			// A parent fixing one row caps the box.
			expect(paint(env, node, 40, 1)).toHaveLength(1);
			dispose();
		});
	});

	test("budget: the older image falls back to its label in the rows it took", () => {
		createRoot(dispose => {
			const { images, seam } = store({}, { budget: 1 });
			const env = staticEnvironment(theme, { images: seam });
			const other = registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([0])]), "image/png");
			const older = one(<image blob={BLOB} w={100} h={100} alt="older" max={{ w: "4ch" }} />);
			const newer = one(<image blob={other} w={100} h={100} alt="newer" max={{ w: "4ch" }} />);
			paint(env, older, 40);
			paint(env, newer, 40);
			expect(images.settle()).toBe(true);
			// The label says why, over the image's width if need be.
			const fallback = paint(env, older, 80);
			expect(fallback.map(stripEscapes)).toEqual([
				"older · older image, only the newest stay drawn (tui.maxInlineImages)",
				"",
			]);
			expect(fallback[1]).toBe(RESERVED_ROW);
			expect(paint(env, newer, 40)[0]).toContain("\x1b_Ga=p");
			dispose();
		});
	});

	test("a caption fits the height the parent fixes", () => {
		createRoot(dispose => {
			const { seam } = store(
				{},
				{ placeholders: () => true, feed: { write() {}, replay() {}, schedule: () => () => {} } },
			);
			const env = staticEnvironment(theme, { images: seam });
			const node = one(<image blob={BLOB} w={100} h={100} alt="shot.png" />);
			// 100×100 px on 10×20 cells: 5 rows and the caption.
			expect(paint(env, node, 40)).toHaveLength(6);
			expect(stripEscapes(paint(env, node, 40).at(-1)!)).toContain("▣ Image");
			expect(paint(env, node, 40, 5)).toHaveLength(5);
			// No room for both: the image.
			expect(paint(env, node, 40, 1)).toHaveLength(1);
			dispose();
		});
	});

	test("an unknown blob falls back to the label", () => {
		createRoot(dispose => {
			const env = staticEnvironment(theme, { images: store().seam });
			expect(paint(env, one(<image blob="feed" w={10} h={10} alt="gone" />), 40)).toEqual([
				theme.fg("muted", "gone"),
			]);
			dispose();
		});
	});
});

test("past the budget, a replay keeps the images at the end of the document, not the last ones painted", async () => {
	const term = await startProcessDriver({ env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "0" } });
	term.driver.images.setBudget(2);
	const blobs = Array.from({ length: 6 }, (_, i) =>
		registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([1, i])]), "image/png"),
	);
	const surface = createSurface(() => ({
		main: blobs.map((blob, i) => <image key={`p${i}`} blob={blob} w={100} h={200} alt={`pic${i}`} />),
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
		frameInterval: 0,
	});
	try {
		backend.start();
		for (let i = 0; i < 20; i++) backend.renderNow();
		term.output.length = 0;
		backend.replayHistory();
		for (let i = 0; i < 20; i++) backend.renderNow();
		const replay = stripEscapes(term.output.join(""));
		expect(replay).toContain("pic0");
		expect(replay).not.toContain("pic4");
		expect(replay).not.toContain("pic5");
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("past the budget, an image that loads late still ranks by where it is, not as the newest", async () => {
	const term = await startProcessDriver({ env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "0" } });
	term.driver.images.setBudget(1);
	const [early, late] = [1, 2].map(n => registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([2, n])]), "image/png"));
	const loaded = signal<string | undefined>(undefined);
	const surface = createSurface(() => ({
		main: [
			<col key="old">
				<image blob={() => loaded()} w={100} h={40} alt="early" />
			</col>,
			<col key="new">
				<image blob={late} w={100} h={40} alt="late" />
			</col>,
		],
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
		frameInterval: 0,
	});
	try {
		backend.start();
		loaded.set(early);
		for (let i = 0; i < 5; i++) backend.renderNow();
		term.output.length = 0;
		backend.replayHistory();
		for (let i = 0; i < 5; i++) backend.renderNow();
		const replay = term.output.join("");
		expect(stripEscapes(replay)).toContain("early · older image");
		expect(stripEscapes(replay)).not.toContain("late · older image");
		expect(replay).toContain("\x1b_Ga=p,");
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("the first Ghostty history write includes images from above the viewport (#20523)", async () => {
	const term = await startProcessDriver({ env: { TERM_PROGRAM: "ghostty" } });
	const tail = Array.from({ length: term.driver.rows + 1 }, (_, i) => `later row ${i}`);
	const surface = createSurface(() => ({
		main: [
			<rows key="caption" lines={["restored image"]} />,
			<image key="image" blob={BLOB} w={100} h={100} max={{ w: "4ch" }} />,
			<rows key="tail" lines={tail} />,
		],
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
	});
	try {
		term.output.length = 0;
		backend.start();
		const bytes = term.output.join("");
		expect(bytes).toContain("restored image");
		expect(bytes).toMatch(/\x1b_Ga=t,[^;]*\bi=(\d+);[\s\S]*\x1b_Ga=p,[^\x1b]*\bi=\1,/);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("the backend paints images through its supplied image store", async () => {
	const term = await startProcessDriver();
	const surface = createSurface(() => ({
		dock: <image blob={BLOB} w={100} h={100} alt="dock" max={{ w: "4ch" }} />,
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: store().seam,
		frameInterval: 0,
	});
	try {
		term.output.length = 0;
		backend.start();
		expect(term.output.join("").match(/\x1b_Ga=p/g)).toHaveLength(2);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("a settled block waits for its kitty PNG conversion before going to in-place history (#21150)", async () => {
	const term = await startProcessDriver({
		env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "1" },
		inPlaceResize: true,
	});
	const jpeg = registerBlob(await new Bun.Image(PNG_BYTES).jpeg().bytes(), "image/jpeg");
	const tail = Array.from({ length: term.driver.rows + 1 }, (_, i) => `later row ${i}`);
	const surface = createSurface(() => ({
		main: [<image key="image" blob={jpeg} w={100} h={100} max={{ w: "4ch" }} />, <rows key="tail" lines={tail} />],
	}));
	for (const node of surface.main()) settle(node);
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
		frameInterval: 0,
	});
	try {
		term.output.length = 0;
		backend.start();
		await term.driver.images.whenEncoded();
		backend.renderNow();
		const bytes = term.output.join("");
		expect(bytes).toContain("later row 0");
		expect(bytes).toMatch(/\x1b_Ga=p,U=1,/);
		expect(bytes).toContain(String.fromCodePoint(0x10eeee));
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("the images of a long transcript are prepared together, not each once those above it are in history", async () => {
	const term = await startProcessDriver();
	const asked = new Set<string>();
	const surface = createSurface(() => ({
		main: Array.from({ length: 40 }, (_, i) => (
			<image
				key={`p${i}`}
				blob={registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([3, i])]), "image/png")}
				w={100}
				h={100}
				alt=""
			/>
		)),
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: {
			...store().seam,
			rows: source => {
				asked.add(source.key);
				return { rows: reservedRows(5), columns: 10, state: "pending" };
			},
			pending: () => true,
		},
	});
	for (const node of surface.main()) settle(node);
	try {
		backend.start();
		expect(asked.size).toBe(40);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});
