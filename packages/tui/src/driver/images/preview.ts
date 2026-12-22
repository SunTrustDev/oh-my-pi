/**
 * What the placeholder cells of an image show where the terminal draws no images.
 *
 * Orca shows one pane both on the desktop, which draws images over their cells, and in its phone app,
 * which cannot and is never announced to us: it prints the cells as they are. So the cells are concealed,
 * leaving no glyph, and colored like the part of the image they stand for.
 */
import { type RgbaPixels, readRgba } from "@oh-my-pi/pi-utils/rgba";
import { stillFromAnimatedWebp } from "@oh-my-pi/pi-utils/webp-still";

/** A cell left uncolored. */
export const NO_COLOR = -1;
/** Most pixels kept per side; a phone shows about 80 columns. */
const MAX_SIDE = 128;
/** Pixels blended at full size; an image with more is reduced to these first. */
const MAX_BLENDED = 4_000_000;

/** How far blending and reducing move a level. */
const BLENDING_ERROR = 3;

export interface Preview {
	/** The image reduced, opaque; absent when it could not be read. */
	readonly pixels?: RgbaPixels;
	/**
	 * The image over the background, as PNG, when that shows through it. It is what the terminal gets to
	 * draw then: through the image itself the colors of its cells would show.
	 */
	readonly blended?: Uint8Array;
}

/**
 * Prepares the {@link Preview} of an image shown over `background` (24-bit RGB; undefined: unknown, and an
 * image that lets it through gets neither).
 */
export type PreviewReader = (
	bytes: Uint8Array,
	size: { readonly widthPx: number; readonly heightPx: number },
	background: number | undefined,
) => Promise<Preview>;

export const readPreview: PreviewReader = async (bytes, { widthPx, heightPx }, background) => {
	const image = stillFromAnimatedWebp(bytes) ?? bytes;
	const { width, height } = previewSize(widthPx, heightPx);
	const pixels = await readRgba(new Bun.Image(image).resize(width, height));
	if (!pixels || isOpaque(pixels)) return { pixels };
	if (background === undefined) return {};
	const scale = Math.min(1, Math.sqrt(MAX_BLENDED / (widthPx * heightPx)));
	const whole = await readRgba(
		new Bun.Image(image).resize(Math.max(1, Math.floor(widthPx * scale)), Math.max(1, Math.floor(heightPx * scale))),
	);
	if (!whole) return {};
	const blended = await new Bun.Image(bitmap(whole, background)).png().bytes();
	return { pixels: await readRgba(new Bun.Image(blended).resize(width, height)), blended };
};

function isOpaque({ pixels }: RgbaPixels): boolean {
	for (let at = 3; at < pixels.length; at += 4) if (pixels[at] !== 255) return false;
	return true;
}

/** `image` over `background` as a 24-bit BMP, the one raw layout `Bun.Image` reads. */
function bitmap({ width, height, pixels }: RgbaPixels, background: number): Uint8Array {
	const header = 54;
	const stride = (width * 3 + 3) & ~3;
	const bmp = Buffer.alloc(header + stride * height);
	bmp.write("BM", "latin1");
	bmp.writeUInt32LE(bmp.length, 2);
	bmp.writeUInt32LE(header, 10);
	bmp.writeUInt32LE(40, 14);
	bmp.writeInt32LE(width, 18);
	bmp.writeInt32LE(height, 22);
	bmp.writeUInt16LE(1, 26);
	bmp.writeUInt16LE(24, 28);
	const behind = [background & 0xff, (background >> 8) & 0xff, background >> 16];
	for (let y = 0; y < height; y++) {
		// Rows go bottom up, channels blue first.
		let out = header + (height - 1 - y) * stride;
		for (let at = y * width * 4, end = at + width * 4; at < end; at += 4) {
			const alpha = pixels[at + 3]!;
			for (let channel = 0; channel < 3; channel++) {
				bmp[out++] = Math.round((pixels[at + 2 - channel]! * alpha + behind[channel]! * (255 - alpha)) / 255);
			}
		}
	}
	return bmp;
}

/** The size to read an image at: about two pixels across a cell, one down. */
function previewSize(widthPx: number, heightPx: number): { readonly width: number; readonly height: number } {
	const width = Math.min(MAX_SIDE, widthPx);
	const height = Math.round((width * heightPx) / widthPx / 2);
	return { width, height: Math.max(1, Math.min(MAX_SIDE, heightPx, height)) };
}

/** The mean color of the image under each of `columns`×`rows` cells, row by row; {@link NO_COLOR} where it is `background`. */
export function cellColors(
	{ width, height, pixels }: RgbaPixels,
	columns: number,
	rows: number,
	background: number | undefined,
): Int32Array {
	const colors = new Int32Array(columns * rows);
	const behind = background === undefined ? [] : [background >> 16, (background >> 8) & 0xff, background & 0xff];
	for (let row = 0; row < rows; row++) {
		const top = Math.floor((row * height) / rows);
		const bottom = Math.max(top + 1, Math.floor(((row + 1) * height) / rows));
		for (let column = 0; column < columns; column++) {
			const left = Math.floor((column * width) / columns);
			const right = Math.max(left + 1, Math.floor(((column + 1) * width) / columns));
			let r = 0;
			let g = 0;
			let b = 0;
			for (let y = top; y < bottom; y++) {
				for (let x = left; x < right; x++) {
					const at = (y * width + x) * 4;
					r += pixels[at]!;
					g += pixels[at + 1]!;
					b += pixels[at + 2]!;
				}
			}
			const count = (bottom - top) * (right - left);
			const color = [r, g, b].map(sum => Math.round(sum / count)) as [number, number, number];
			const showsThrough =
				behind.length > 0 && color.every((level, channel) => Math.abs(level - behind[channel]!) <= BLENDING_ERROR);
			colors[row * columns + column] = showsThrough ? NO_COLOR : (color[0] << 16) | (color[1] << 8) | color[2];
		}
	}
	return colors;
}
