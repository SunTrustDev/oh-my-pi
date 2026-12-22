function readUint32BE(buffer: Uint8Array, offset: number): number {
	return ((buffer[offset] << 24) | (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3]) >>> 0;
}

/** 8-bit RGBA pixels, row-major. */
export interface RgbaPixels {
	width: number;
	height: number;
	pixels: Uint8Array;
}

/**
 * `image`'s pixels as RGBA (opaque when it decodes to RGB). `Bun.Image` has no raw output,
 * so this reads its uncompressed PNG, whose rows it leaves unfiltered; `undefined` for any
 * other layout.
 */
export async function readRgba(image: Bun.Image): Promise<RgbaPixels | undefined> {
	const png = (await image.png({ compressionLevel: 0 }).bytes()) as Uint8Array<ArrayBuffer>;
	const width = readUint32BE(png, 16);
	const height = readUint32BE(png, 20);
	const channels = png[25] === 6 ? 4 : png[25] === 2 ? 3 : 0;
	if (!channels || png[24] !== 8 || png[28] !== 0) return undefined;
	// Bun emits many small IDAT chunks. The PNG is private to this readback; gather
	// their zlib stream in its own buffer, always writing behind the next chunk.
	let length = 0;
	for (let offset = 33; offset + 12 <= png.length;) {
		const size = readUint32BE(png, offset);
		if (readUint32BE(png, offset + 4) === 0x49444154) {
			png.copyWithin(length, offset + 8, offset + 8 + size);
			length += size;
		}
		offset += 12 + size;
	}
	const stride = width * channels;
	// This is our native encoder's zlib stream, not untrusted input. Skip its
	// two-byte header and four-byte Adler-32 footer for one-shot raw inflate.
	const raw = Bun.inflateSync(png.subarray(2, length - 4), { library: "libdeflate" });
	if (raw.length !== (stride + 1) * height) return undefined;
	if (channels === 4) {
		for (let y = 0; y < height; y++) {
			const row = y * (stride + 1);
			if (raw[row] !== 0) return undefined;
			raw.copyWithin(y * stride, row + 1, row + 1 + stride);
		}
		return { width, height, pixels: raw.subarray(0, height * stride) };
	}
	const pixels = new Uint8Array(width * 4 * height);
	let out = 0;
	for (let row = 0; row < raw.length; row += stride + 1) {
		if (raw[row] !== 0) return undefined;
		for (let i = row + 1, end = i + stride; i < end; i += 3) {
			pixels[out++] = raw[i];
			pixels[out++] = raw[i + 1];
			pixels[out++] = raw[i + 2];
			pixels[out++] = 255;
		}
	}
	return { width, height, pixels };
}
