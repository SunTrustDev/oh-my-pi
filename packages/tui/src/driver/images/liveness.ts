/**
 * Detects images a terminal dropped while its pane was hidden.
 *
 * Orca feeds a hidden pane to a text-only model and rebuilds the pane from that
 * model when it is shown again, so images drawn meanwhile leave blank rows. It
 * sends no resize, and on Windows no focus report, when the pane returns. Its image
 * layer alone answers XTSMGRAPHICS though, so a query following our output shares
 * that output's fate: unanswered, the images before it are gone; answered again,
 * the pane is live and can be drawn again.
 *
 * Replies carry no id, but arrive in order and a live terminal owes one per query.
 * A slow terminal therefore catches up, while queries a hidden pane swallowed stay
 * missing: that count, not a deadline, decides, so slow output never causes a replay
 * (which would itself be slow output).
 */

/** Output within this window shares one query. */
const COALESCE_MS = 250;
/** How often an unanswered query is repeated, which bounds how late a pane's return is noticed. */
const REPEAT_MS = 400;
/**
 * Quiet time after a reply in which the next owed one must arrive. An evenly slow terminal
 * spaces replies like the queries, so this must exceed {@link REPEAT_MS}.
 */
const SETTLE_MS = 600;

export interface ImageLivenessOptions {
	/** Write one graphics query; its reply is reported through {@link ImageLiveness.answered}. */
	readonly ask: () => void;
	/** The pane is live again and lost images: draw everything anew. */
	readonly restore: () => void;
	/** Runs `run` after `ms`; returns its cancel. */
	readonly schedule: (ms: number, run: () => void) => () => void;
}

export class ImageLiveness {
	readonly #options: ImageLivenessOptions;
	#cancel: (() => void) | undefined;
	/** Output was written since the last query. */
	#dirty = false;
	#asked = 0;
	#answered = 0;

	constructor(options: ImageLivenessOptions) {
		this.#options = options;
	}

	/** Output other than the queries was written. */
	wrote(): void {
		this.#dirty = true;
		if (this.#cancel === undefined) this.#after(COALESCE_MS, this.#ask);
	}

	/** The terminal answered a graphics query. */
	answered(): void {
		if (this.#asked === 0) return;
		this.#answered++;
		if (this.#answered < this.#asked) this.#after(SETTLE_MS, this.#lost);
		else this.#settle();
	}

	stop(): void {
		this.#dirty = false;
		this.#settle();
	}

	readonly #ask = (): void => {
		this.#dirty = false;
		this.#asked++;
		this.#after(REPEAT_MS, this.#ask);
		this.#options.ask();
	};

	readonly #lost = (): void => {
		this.stop();
		this.#options.restore();
	};

	/** No query is owed a reply; ask again only for output written since the last one. */
	#settle(): void {
		this.#cancel?.();
		this.#cancel = undefined;
		this.#asked = this.#answered = 0;
		if (this.#dirty) this.#after(COALESCE_MS, this.#ask);
	}

	#after(ms: number, run: () => void): void {
		this.#cancel?.();
		this.#cancel = this.#options.schedule(ms, run);
	}
}
