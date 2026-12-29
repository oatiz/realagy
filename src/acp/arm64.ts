export function decodeBlTarget(pc: number, instruction: number): number | undefined {
	if (((instruction & 0xfc000000) >>> 0) !== 0x94000000) return undefined;
	let immediate = instruction & 0x03ffffff;
	if (immediate & 0x02000000) immediate -= 0x04000000;
	return pc + immediate * 4;
}
