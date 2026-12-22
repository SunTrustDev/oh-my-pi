/**
 * Sends kitty images to Orca apart from the rows that show them.
 *
 * Orca feeds a hidden pane to a text-only model and rebuilds the pane from that model when it is
 * shown again, sometimes once more two seconds later. Placeholder cells are text and survive all of
 * it; what they name need only be there by the time someone looks. So rows are written at once, and
 * the images follow on their own, newest first, each once the one before is known to have arrived.
 *
 * To know, an upload travels between two numbered queries, which only a live pane parses and answers,
 * in order: a later answer without theirs means the pane dropped it, and it goes again. Only a kitty
 * query will do: Orca answers a hidden pane's device queries itself, and picks CSI queries out of the
 * output it discards.
 *
 * Orca keeps the images of a pane (both screens) at full size, 8M pixels in all, and drops the oldest
 * beyond that without a word. So images are sent reduced: the newest sharp, older ones coarser. An
 * image that ages is replaced by a coarser one under the same id; its cells never go blank.
 */
import {
	KITTY_QUERY_ID_BASE,
	kittyDelete,
	kittyDeletePlacement,
	kittyQuery,
	kittyTransmitVirtual,
	kittyVirtualPlace,
} from "./kitty";
import type { ImageSource, PngConverter } from "./store";

/** Pixels the sharp images share. */
const SHARP_PIXELS = 4_400_000;
/** Pixels the older ones share, and among how many: the smallest step they fit, so one more rarely resizes them all. */
const COARSE_PIXELS = 2_400_000;
const COARSE_STEPS = [16, 32, 48, 72, 108, 160, 240];
/** Most images a pane shows (Orca keeps 256). */
export const FEED_IMAGES = 240;
/** Small images go together up to about this many bytes. */
const BATCH_BYTES = 64 * 1024;
/** An image rejected this many times is taken for one the terminal cannot show, not one that arrived damaged. */
const REJECTIONS = 3;
/** How often to ask again while unanswered, which bounds how late a pane's return is noticed. */
const REPEAT_MS = 400;
/** Changes within this window are sent together (a replay shows its images in several writes). */
const SETTLE_MS = 60;

/** An image on screen or in history. */
export interface FedImage {
	readonly id: number;
	readonly source: ImageSource;
	/** The cell boxes it is shown in, by placement id. */
	readonly boxes: ReadonlyMap<number, { readonly columns: number; readonly rows: number }>;
}

export interface ImageFeedOptions {
	/** The images shown now, newest first. */
	readonly images: () => readonly FedImage[];
	/** How many are sharp. */
	readonly sharp: () => number;
	readonly convertPng: PngConverter;
	readonly write: (data: string) => void;
	/** `image` can be neither converted nor displayed. */
	readonly failed: (image: FedImage, error: unknown) => void;
	/** Runs `run` after `ms`; returns its cancel. */
	readonly schedule: (ms: number, run: () => void) => () => void;
}

/** What the terminal holds of an image. */
interface Held {
	readonly data: string;
	readonly pixels: number;
	/** Its placements, and whether each was made on the alternate screen (it leaves with it). */
	readonly placements: Map<number, boolean>;
}

/** An upload under way. */
interface Delivery {
	readonly first: number;
	readonly last: number;
	readonly images: readonly FedImage[];
	begun: boolean;
	/** The terminal could not show an image of it, perhaps as part of it was lost. */
	rejected: boolean;
	readonly settle: (arrived: boolean) => void;
}

export class ImageFeed {
	readonly #options: ImageFeedOptions;
	readonly #held = new Map<number, Held>();
	readonly #failed = new Set<string>();
	/** Rejections so far, by image. */
	readonly #rejections = new Map<string, number>();
	#asked = 0;
	#delivery: Delivery | undefined;
	#cancelRepeat: (() => void) | undefined;
	#cancelSettle: (() => void) | undefined;
	#running = false;
	#stopped = false;
	#alternate = false;

	constructor(options: ImageFeedOptions) {
		this.#options = options;
	}

	/** The images shown may have changed: send what is missing. */
	changed(): void {
		this.#stopped = false;
		if (this.#running) return;
		this.#cancelSettle?.();
		this.#cancelSettle = this.#options.schedule(SETTLE_MS, () => {
			this.#cancelSettle = undefined;
			void this.#run();
		});
	}

	/** The terminal answered about `id`: a query's number, or an image it could not show. */
	answered(id: number, ok: boolean): void {
		const delivery = this.#delivery;
		if (id < KITTY_QUERY_ID_BASE) {
			if (ok) return;
			const image = delivery?.images.find(sent => sent.id === id);
			if (delivery && image) {
				delivery.rejected = true;
				const { key } = image.source;
				const rejections = (this.#rejections.get(key) ?? 0) + 1;
				this.#rejections.set(key, rejections);
				if (rejections >= REJECTIONS) this.#fail(image, "rejected by the terminal");
			}
			// One it held is gone: send it again.
			else if (this.#held.delete(id)) this.changed();
			return;
		}
		const n = id - KITTY_QUERY_ID_BASE;
		if (!delivery) return;
		if (n === delivery.first) delivery.begun = true;
		else if (n >= delivery.last) this.#settle(n === delivery.last && delivery.begun && !delivery.rejected);
	}

	/** The alternate screen was entered or left; placements made on it leave with it. */
	setAlternate(alternate: boolean): void {
		if (alternate === this.#alternate) return;
		this.#alternate = alternate;
		if (alternate) return;
		for (const { placements } of this.#held.values()) {
			for (const [placement, made] of placements) if (made) placements.delete(placement);
		}
		this.changed();
	}

	/** Have the terminal place everything it should hold again: it reports what it lacks, which is then sent. */
	verify(): void {
		let data = "";
		for (const { id, boxes } of this.#options.images()) {
			const placements = this.#held.get(id)?.placements;
			for (const [placement, box] of boxes) {
				if (!placements?.has(placement)) continue;
				data += kittyVirtualPlace({ id, placement, ...box }, null, 1);
				placements.set(placement, this.#alternate);
			}
		}
		if (data) this.#options.write(data);
		this.changed();
	}

	stop(): void {
		this.#stopped = true;
		this.#cancelSettle?.();
		this.#cancelSettle = undefined;
		this.#settle(false);
	}

	async #run(): Promise<void> {
		this.#running = true;
		try {
			while (!this.#stopped) {
				const batch = await this.#next();
				if (!batch || this.#stopped) return;
				// A cut off upload is ended by the delete ahead of the next try.
				let data = batch.data;
				while (!(await this.#deliver(data, batch.images))) {
					if (this.#stopped) return;
					if (batch.images.some(image => this.#failed.has(image.source.key))) break;
					data = batch.images.map(image => kittyDelete(image.id)).join("") + batch.data;
				}
				batch.arrived();
			}
		} finally {
			this.#running = false;
		}
	}

	/** Write `data` between two queries; resolves to whether it arrived, once the terminal answers. */
	#deliver(data: string, images: readonly FedImage[]): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const first = ++this.#asked;
		const last = ++this.#asked;
		this.#delivery = { first, last, images, begun: false, rejected: false, settle: resolve };
		this.#repeat();
		this.#options.write(kittyQuery(first) + data + kittyQuery(last));
		return promise;
	}

	#repeat(): void {
		this.#cancelRepeat = this.#options.schedule(REPEAT_MS, () => {
			this.#repeat();
			this.#options.write(kittyQuery(++this.#asked));
		});
	}

	#settle(arrived: boolean): void {
		const delivery = this.#delivery;
		this.#cancelRepeat?.();
		this.#cancelRepeat = undefined;
		this.#delivery = undefined;
		delivery?.settle(arrived);
	}

	/** The next output the terminal lacks, undefined when it has everything. */
	async #next(): Promise<{ data: string; images: readonly FedImage[]; arrived: () => void } | undefined> {
		const shown = this.#options.images();
		const sharp = this.#options.sharp();
		const older = shown.length - sharp;
		const coarse = COARSE_PIXELS / (COARSE_STEPS.find(step => step >= older) ?? FEED_IMAGES);
		let data = "";
		const images: FedImage[] = [];
		const arrivals: (() => void)[] = [];
		const alternate = this.#alternate;
		for (const [index, image] of shown.entries()) {
			if (data.length >= BATCH_BYTES) break;
			const { id, source, boxes } = image;
			if (boxes.size === 0 || this.#failed.has(source.key)) continue;
			const share = index < sharp ? SHARP_PIXELS / sharp : coarse;
			// Each placement keeps a copy of its own.
			const pixels = Math.min(source.widthPx * source.heightPx, Math.floor(share / boxes.size));
			const held = this.#held.get(id);
			if (held?.data === source.data && held.pixels === pixels) {
				for (const [placement, box] of boxes) {
					if (held.placements.has(placement)) continue;
					data += kittyVirtualPlace({ id, placement, ...box });
					arrivals.push(() => held.placements.set(placement, alternate));
				}
				for (const placement of held.placements.keys()) {
					if (boxes.has(placement)) continue;
					data += kittyDeletePlacement(id, placement);
					arrivals.push(() => held.placements.delete(placement));
				}
				continue;
			}
			let png: string;
			try {
				png = await this.#png(source, pixels);
			} catch (error) {
				this.#fail(image, error);
				continue;
			}
			// Transmitting and placing in one command keeps the image it replaces on screen until this one is ready.
			const [[first, box], ...others] = [...boxes] as [[number, { columns: number; rows: number }]];
			data += kittyTransmitVirtual(png, { id, placement: first, ...box });
			for (const [placement, other] of others as [number, { columns: number; rows: number }][]) {
				data += kittyVirtualPlace({ id, placement, ...other });
			}
			images.push(image);
			const placements = new Map([...boxes.keys()].map(placement => [placement, alternate]));
			arrivals.push(() => this.#held.set(id, { data: source.data, pixels, placements }));
		}
		if (!data) {
			const ids = new Set(shown.map(image => image.id));
			for (const id of this.#held.keys()) {
				if (ids.has(id)) continue;
				data += kittyDelete(id);
				arrivals.push(() => this.#held.delete(id));
			}
		}
		return data ? { data, images, arrived: () => arrivals.forEach(arrived => arrived()) } : undefined;
	}

	#fail(image: FedImage, error: unknown): void {
		this.#failed.add(image.source.key);
		this.#options.failed(image, error);
	}

	async #png(source: ImageSource, pixels: number): Promise<string> {
		const { widthPx, heightPx } = source;
		const scale = Math.sqrt(pixels / (widthPx * heightPx));
		if (scale >= 1 && source.mime === "image/png") return source.data;
		const size =
			scale < 1
				? { width: Math.max(1, Math.floor(widthPx * scale)), height: Math.max(1, Math.floor(heightPx * scale)) }
				: undefined;
		return this.#options.convertPng(Buffer.from(source.data, "base64"), size);
	}
}
