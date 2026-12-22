import { expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { computed, createRoot, signal } from "@oh-my-pi/pi-tui";
import {
	type ImageRequest,
	type ImageRows,
	type ImageSource,
	TerminalImages,
	type TerminalImagesOptions,
} from "@oh-my-pi/pi-tui/driver/images/store";
import { FakeClock } from "../driver-io/fake-clock";
import { terminalCapabilities } from "../helpers/Utui1";

const REQUEST: ImageRequest = { maxColumns: 4, maxRows: 2, fallback: "[a]", because: why => why };
const PIXEL_LIMIT = 8_000_000;

interface Image {
	pixels: number;
	/** Placement id → made on the alternate screen. */
	readonly placements: Map<number, boolean>;
}

/**
 * An Orca pane as far as images go. Hidden, it drops all output; cleared or rebuilt, it keeps its images;
 * leaving the alternate screen takes the placements made there; past its pixels it drops the oldest image.
 */
function orca(options: Partial<TerminalImagesOptions> = {}) {
	const clock = new FakeClock();
	const pane = {
		shown: true,
		alternate: false,
		images: new Map<number, Image>(),
		uploads: [] as number[],
		dropped: 0,
		evicted: 0,
		replays: 0,
		reject: undefined as number | undefined,
		/** Uploads still to arrive with a part missing. */
		damage: 0,
	};
	/** Pixels of the last conversions, by the PNG they gave. */
	const sizes = new Map<string, number>();
	const reply = (id: number, ok: boolean): void => {
		clock.schedule(5, () => images.answered(id, ok));
	};
	const receive = (data: string): void => {
		for (const [, control = "", payload = ""] of data.matchAll(/\x1b_G([^;\x1b]*);?([^\x1b]*)\x1b\\/g)) {
			const keys = new Map(control.split(",").map(pair => pair.split("=") as [string, string]));
			const id = Number(keys.get("i"));
			const placement = Number(keys.get("p"));
			const action = keys.get("a");
			if (action === "T") pane.uploads.push(id);
			if (!pane.shown) {
				if (action === "T") pane.dropped++;
				continue;
			}
			if (action === "q") reply(id, true);
			else if (action === "T" && (pane.reject === id || pane.damage > 0)) {
				pane.damage--;
				reply(id, false);
			} else if (action === "T") {
				pane.images.delete(id);
				pane.images.set(id, {
					pixels: sizes.get(payload) ?? 1,
					placements: new Map([[placement, pane.alternate]]),
				});
				let total = [...pane.images.values()].reduce((sum, { pixels }) => sum + pixels, 0);
				for (const [oldest, { pixels }] of pane.images) {
					if (total <= PIXEL_LIMIT) break;
					pane.images.delete(oldest);
					pane.evicted++;
					total -= pixels;
				}
			} else if (action === "p") {
				if (pane.images.has(id)) pane.images.get(id)!.placements.set(placement, pane.alternate);
				else reply(id, false);
			} else if (action === "d" && keys.get("d") === "I") pane.images.delete(id);
			else if (action === "d") pane.images.get(id)?.placements.delete(placement);
		}
	};
	const caps = signal(terminalCapabilities({ images: "kitty", cell: { w: 10, h: 10 } }));
	const images: TerminalImages = new TerminalImages({
		capabilities: caps,
		placeholders: () => true,
		convertPng: async (bytes, size) => {
			const pixels = size ? size.width * size.height : 1;
			// About as large as a photo's.
			const png = Buffer.from(`${Buffer.from(bytes).toString("latin1")}@${pixels}`.padEnd(pixels, " ")).toBase64();
			sizes.set(png, pixels);
			return png;
		},
		feed: {
			write: receive,
			replay: () => void pane.replays++,
			schedule: (ms, run) => clock.schedule(ms, run),
		},
		...options,
	});
	/** Let time pass, with the conversions under way in it. */
	const pass = async (ms: number): Promise<void> => {
		for (let at = 0; at < ms; at += 5) {
			clock.advance(5);
			for (let i = 0; i < 8; i++) await Promise.resolve();
		}
	};
	const blocks: { block: object; rows: () => ImageRows }[] = [];
	const add = (key: string, side = 100): void => {
		const data = Buffer.from(key).toBase64();
		const source: ImageSource = { key, data, mime: "image/webp", widthPx: side, heightPx: side };
		const block = {};
		blocks.push({ block, rows: createRoot(() => computed(() => images.rows(source, { ...REQUEST, block }))) });
	};
	/** Paint every block and write the rows of `from` on. */
	const draw = async (screen: "main" | "alternate" = "main", from = 0): Promise<ImageRows[]> => {
		for (const { rows } of blocks) rows();
		await images.whenEncoded();
		let rows = blocks.map(({ rows }) => rows());
		const position = (block: object): number => blocks.findIndex(entry => entry.block === block);
		for (let i = 0; i < 4 && images.settle(position); i++) rows = blocks.map(({ rows }) => rows());
		const written = images.takeSequences(
			screen,
			rows.slice(from).flatMap(({ rows }) => rows),
		);
		expect(written).toEqual({ uploads: "", commands: "" });
		return rows;
	};
	/** Every image `rows` show can be drawn: the pane has it, placed. */
	const complete = (rows: readonly ImageRows[]): boolean =>
		rows.every(({ rows: [first = ""] }) => {
			const color = (code: number): number =>
				Number(
					new RegExp(`\\x1b\\[${code}[:;]2(?:::|;)(\\d+)[:;](\\d+)[:;](\\d+)m`)
						.exec(first)
						?.slice(1)
						.reduce((id, byte) => id * 256 + Number(byte), 0),
				);
			return pane.images.get(color(38))?.placements.has(color(58)) === true;
		});
	return { clock, pane, images, pass, add, draw, complete, blocks };
}

it("writes the rows at once and sends the images after them, newest first", async () => {
	const { pane, pass, add, draw, complete } = orca();
	for (let i = 0; i < 3; i++) add(`i${i}`, 2000);
	const rows = await draw();
	expect(rows.map(({ state }) => state)).toEqual(["image", "image", "image"]);
	await pass(1000);
	expect(complete(rows)).toBe(true);
	const newest = [...pane.images].at(0)![0];
	expect(pane.uploads[0]).toBe(newest);
	const sent = pane.uploads.length;
	await draw();
	await pass(60_000);
	expect(pane.uploads).toHaveLength(sent);
});

it("sends a hidden pane one image, and the rest once it is shown", async () => {
	const { pane, pass, add, draw, complete } = orca();
	for (let i = 0; i < 30; i++) add(`i${i}`, 2000);
	pane.shown = false;
	const rows = await draw();
	await pass(60_000);
	expect(pane.uploads.length).toBeLessThan(8);
	pane.shown = true;
	await pass(3000);
	expect(complete(rows)).toBe(true);
	expect(pane.replays).toBe(0);
});

it("sends again an image dropped just before the pane is live, though the pane answers what follows", async () => {
	const { pane, pass, add, draw, complete } = orca();
	add("a");
	const rows = await draw();
	pane.shown = false;
	await pass(65);
	expect(pane.dropped).toBe(1);
	pane.shown = true;
	await pass(1000);
	expect(complete(rows)).toBe(true);
});

it("shows every image of a long session within the pane's pixels, however large they are", async () => {
	const { pane, pass, add, draw, complete } = orca();
	for (let i = 0; i < 240; i++) add(`i${i}`, 3000);
	const rows = await draw();
	await pass(10_000);
	expect(pane.evicted).toBe(0);
	expect(complete(rows)).toBe(true);
	// One more, again and again: older ones are replaced by coarser ones, never dropped.
	for (let i = 0; i < 10; i++) {
		add(`new${i}`, 3000);
		await draw("main", 240 + i);
		await pass(1000);
	}
	expect(pane.evicted).toBe(0);
});

it("says why past what a pane holds, writing history anew once for many images", async () => {
	const { pane, images, pass, add, draw, complete } = orca();
	for (let i = 0; i < 240; i++) add(`i${i}`);
	await draw();
	await pass(3000);
	for (let i = 0; i < 30; i++) {
		add(`new${i}`);
		await draw("main", 240 + i);
		await pass(100);
	}
	expect(pane.replays).toBe(1);
	images.cleared();
	const rows = await draw();
	const drawn = rows.filter(({ state }) => state === "image");
	expect(drawn).toHaveLength(230);
	expect(Bun.stripANSI(rows[0]!.rows[0]!)).toBe("older image, past the 240 this terminal keeps");
	await pass(5000);
	expect(complete(drawn)).toBe(true);
});

it("sends nothing again when history is cleared and written anew, and frees what left it", async () => {
	const { pane, images, pass, add, draw, complete, blocks } = orca();
	for (let i = 0; i < 5; i++) add(`i${i}`);
	await draw();
	await pass(1000);
	const sent = pane.uploads.length;
	images.cleared();
	const rows = await draw();
	await pass(3000);
	expect(pane.uploads).toHaveLength(sent);
	expect(complete(rows)).toBe(true);
	blocks.splice(0, 4);
	images.cleared();
	await draw();
	await pass(3000);
	expect(pane.images.size).toBe(1);
});

it("restores the placements the alternate screen takes with it", async () => {
	const { pane, pass, add, draw, complete } = orca();
	add("a");
	pane.alternate = true;
	const rows = await draw("alternate");
	await pass(500);
	expect(complete(rows)).toBe(true);
	pane.alternate = false;
	for (const { placements } of pane.images.values()) placements.clear();
	await draw();
	await pass(500);
	expect(complete(rows)).toBe(true);
	expect(pane.uploads).toHaveLength(1);
});

it("finds and sends what the pane lost since, on a redraw", async () => {
	const { pane, images, pass, add, draw, complete } = orca();
	add("a");
	add("b");
	const rows = await draw();
	await pass(500);
	pane.images.delete([...pane.images.keys()][0]!);
	images.reset();
	await pass(500);
	expect(complete(rows)).toBe(true);
	expect(pane.uploads).toHaveLength(3);
});

it("sends again an image that arrived damaged, as when the pane is shown halfway through it", async () => {
	const { pane, pass, add, draw, complete } = orca();
	for (let i = 0; i < 3; i++) add(`i${i}`);
	pane.damage = 2;
	const rows = await draw();
	await pass(1000);
	expect(complete(rows)).toBe(true);
	expect((await draw()).map(({ state }) => state)).toEqual(["image", "image", "image"]);
	expect(pane.replays).toBe(0);
});

it("says so when the terminal keeps rejecting an image, and asks nothing further", async () => {
	const { pane, pass, add, draw, complete } = orca();
	add("a");
	add("b");
	const [first] = await draw();
	const [r, g, b] = /38;2;(\d+);(\d+);(\d+)/.exec(first!.rows[0]!)!.slice(1).map(Number);
	pane.reject = r! * 65536 + g! * 256 + b!;
	await pass(500);
	expect(Bun.stripANSI((await draw())[0]!.rows[0]!)).toBe("couldn't draw this image");
	expect(complete((await draw()).slice(1))).toBe(true);
	expect(pane.replays).toBe(1);
	const sent = pane.uploads.length;
	await pass(5000);
	expect(pane.uploads).toHaveLength(sent);
});

it("draws the first frame of an animated WebP", async () => {
	// 8x6: a magenta frame, then a black one.
	const data =
		"UklGRoQAAABXRUJQVlA4WAoAAAACAAAABwAABQAAQU5JTQYAAAAAAAAAAABBTk1GKgAAAAAAAAAAAAcAAAUAAGQAAAJWUDhMEQAAAC8HQAEAB1CZwte8/4GI6H8AAEFOTUYmAAAAAAAAAAAABwAABQAAZAAAAFZQOEwOAAAALwdAAQAHEBH9D0RE/wM=";
	const written: string[] = [];
	const { promise, resolve } = Promise.withResolvers<void>();
	const caps = terminalCapabilities({ images: "kitty", cell: { w: 10, h: 10 } });
	const images = new TerminalImages({
		capabilities: () => caps,
		placeholders: () => true,
		feed: {
			write: sent => {
				written.push(sent);
				resolve();
			},
			replay: () => {},
			schedule: (_ms, run) => {
				if (written.length === 0) queueMicrotask(run);
				return () => {};
			},
		},
	});
	const source = { key: "w", data, mime: "image/webp", widthPx: 8, heightPx: 6 };
	const rows = createRoot(() => computed(() => images.rows(source, REQUEST)));
	rows();
	await images.whenEncoded();
	const painted = rows();
	images.settle();
	images.takeSequences("main", painted.rows);
	await promise;
	expect(painted.state).toBe("image");
	const png = Buffer.from(/a=T,[^;]*;([^\x1b]*)/.exec(written.join(""))![1]!, "base64");
	expect(await new Bun.Image(png).metadata()).toMatchObject({ width: 8, height: 6, format: "png" });
	images.stopFeed();
});

it("leaves a viewer without images nothing but a caption that opens the file", async () => {
	const { pane, images, pass, draw, complete, blocks } = orca({
		files: { file: async () => null, viewable: async (_id, _bytes, mime) => `/blobs/a b.${mime.slice(6)}` },
	});
	const source: ImageSource = {
		key: "a",
		data: Buffer.from("a").toBase64(),
		mime: "image/webp",
		widthPx: 100,
		heightPx: 100,
	};
	const captioned = createRoot(() =>
		computed(() => images.rows(source, { ...REQUEST, caption: opens => (opens ? "open image" : "image") })),
	);
	blocks.push({ block: {}, rows: captioned });
	const pending = captioned();
	expect(pending.state).toBe("pending");
	const rows = await draw();
	const shown = rows[0]!.rows;
	// Nothing below moves once the file is found.
	expect(shown).toHaveLength(pending.rows.length);
	const cells = shown.slice(0, -1);
	expect(cells).toHaveLength(2);
	for (const row of cells) {
		// Concealed from the first cell to the last, and nothing else for a viewer to print or underline.
		expect(row).toMatch(/^\x1b\[8m[^\u{10EEEE}]*\u{10EEEE}.*\x1b\[28;[\d;]*m$/u);
		expect(row).not.toContain("\x1b]8;");
		expect(row).not.toContain("48;2");
	}
	const [, link, text] = /^\x1b\]8;;([^\x1b]+)\x1b\\(.*)\x1b\]8;;\x1b\\$/.exec(shown.at(-1)!)!;
	expect(fileURLToPath(link!).replaceAll("\\", "/")).toEndWith("/blobs/a b.webp");
	expect(text).toBe("open image");
	await pass(500);
	expect(complete(rows)).toBe(true);
	expect(pane.uploads).toHaveLength(1);
});

it("still draws and names an image that no file can be had for", async () => {
	const { images, pass, draw, complete, blocks } = orca({
		files: { file: async () => null, viewable: () => Promise.reject(new Error("disk full")) },
	});
	const source: ImageSource = { key: "a", data: "YQ==", mime: "image/webp", widthPx: 100, heightPx: 100 };
	blocks.push({
		block: {},
		rows: createRoot(() =>
			computed(() => images.rows(source, { ...REQUEST, caption: opens => (opens ? "open image" : "image") })),
		),
	});
	const rows = await draw();
	expect(rows[0]!.rows.at(-1)).toBe("image");
	await pass(500);
	expect(complete(rows)).toBe(true);
});
