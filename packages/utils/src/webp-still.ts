/**
 * The first frame of an animated WebP as a still WebP. `Bun.Image` reads no
 * animation, but each frame (`ANMF`) holds the very chunks a still file is made of.
 */

const HEADER_BYTES = 12;
/** Fields of an `ANMF` chunk ahead of its frame's chunks. */
const FRAME_FIELDS_BYTES = 16;
const ANIMATION_FLAG = 0x02;
const ALPHA_FLAG = 0x10;

/** The chunk of `bytes` at `offset`: its type, payload range and the next chunk's offset; undefined when cut off. */
function chunkAt(bytes: Buffer, offset: number) {
	if (offset + 8 > bytes.length) return undefined;
	const start = offset + 8;
	const size = bytes.readUInt32LE(offset + 4);
	if (start + size > bytes.length) return undefined;
	return {
		type: bytes.toString("latin1", offset, offset + 4),
		start,
		end: start + size,
		next: start + size + (size & 1),
	};
}

/** The first frame of `input` when it is an animated WebP; undefined for anything else, or a damaged one. */
export function stillFromAnimatedWebp(input: Uint8Array): Uint8Array | undefined {
	const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
	if (bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP") return undefined;
	const extended = chunkAt(bytes, HEADER_BYTES);
	if (extended?.type !== "VP8X" || !(bytes[extended.start]! & ANIMATION_FLAG)) return undefined;
	for (let chunk = chunkAt(bytes, extended.next); chunk; chunk = chunkAt(bytes, chunk.next)) {
		if (chunk.type !== "ANMF") continue;
		const body = bytes.subarray(chunk.start + FRAME_FIELDS_BYTES, chunk.end);
		const alpha = body.toString("latin1", 0, 4) === "ALPH";
		// The frame's own size, three bytes each, stored less one: the canvas of the still.
		const header = Buffer.alloc(HEADER_BYTES + 18);
		header.write("RIFF", 0, "latin1");
		header.writeUInt32LE(header.length - 8 + body.length, 4);
		header.write("WEBPVP8X", 8, "latin1");
		header.writeUInt32LE(10, 16);
		header[20] = alpha ? ALPHA_FLAG : bytes[extended.start]! & ALPHA_FLAG;
		bytes.copy(header, 24, chunk.start + 6, chunk.start + 12);
		return Buffer.concat([header, body]);
	}
	return undefined;
}
