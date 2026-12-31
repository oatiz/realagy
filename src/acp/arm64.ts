export function decodeBlTarget(pc: number, instruction: number): number | undefined {
	if (((instruction & 0xfc000000) >>> 0) !== 0x94000000) return undefined;
	let immediate = instruction & 0x03ffffff;
	if (immediate & 0x02000000) immediate -= 0x04000000;
	return pc + immediate * 4;
}

/** Go checks a large frame with B.LS at +12. Its slow path calls morestack,
 * restores the arguments, and jumps to the function entry before alignment padding. */
export function goStackSplitOffset(
	body: Buffer, entry: number, morestack: number, save: Buffer, restore: Buffer,
): number | undefined {
	if (body.length < 16 || body.length % 16 !== 0) return undefined;
	const branch = body.readUInt32LE(12);
	if ((branch & 0xff00001f) !== 0x54000009) return undefined;
	const start = 12 + ((branch << 8) >> 13) * 4;
	const call = start + save.length;
	const back = call + 4 + restore.length;
	const end = back + 4;
	if (start < 16 || end > body.length || body.length - end >= 16) return undefined;
	if (!body.subarray(start, call).equals(save) || !body.subarray(call + 4, back).equals(restore)) return undefined;
	if (decodeBlTarget(entry + call, body.readUInt32LE(call)) !== morestack) return undefined;
	const jump = body.readUInt32LE(back);
	if ((jump & 0xfc000000) !== 0x14000000 || back + ((jump << 6) >> 6) * 4 !== 0) return undefined;
	for (let at = end; at < body.length; at += 4) if (body.readUInt32LE(at) !== 0) return undefined;
	return start;
}
