interface FunctionFixture {
	name: string;
	entryOff: number;
	size: number;
	body?: Buffer;
}

/** Small Mach-O with a real Go symbol table and one executable section at 0x200. */
export function machoArm64Binary(functions: FunctionFixture[]): Buffer {
	const text = 0x200, textSize = 0x200;
	const base = text + textSize + 0x100, names = base + 0x80, pcln = base + 0x200;
	const nfunc = 1001; // Minimum count accepted by the Go table reader.
	const records = pcln + (nfunc + 1) * 8;
	const buf = Buffer.alloc(records + functions.length * 8);
	buf.writeUInt32LE(0xfeedfacf, 0);
	buf.writeUInt32LE(0x0100000c, 4);
	buf.writeUInt32LE(1, 16);
	buf.writeUInt32LE(152, 20);
	buf.writeUInt32LE(0x19, 32);
	buf.writeUInt32LE(152, 36);
	buf.write("__TEXT", 40);
	buf.writeUInt32LE(1, 96);
	buf.write("__text", 104);
	buf.write("__TEXT", 120);
	buf.writeBigUInt64LE(0x100001000n, 136);
	buf.writeBigUInt64LE(BigInt(textSize), 144);
	buf.writeUInt32LE(text, 152);
	buf.set([0xf1, 0xff, 0xff, 0xff, 0, 0, 4, 8], base);
	buf.writeBigUInt64LE(BigInt(nfunc), base + 8);
	buf.writeBigUInt64LE(BigInt(names - base), base + 32);
	buf.writeBigUInt64LE(BigInt(pcln - base), base + 64);
	buf.fill(0xff, pcln, records);
	let cursor = names + 1;
	functions.forEach(({ name, entryOff, size, body }, i) => {
		const record = records + i * 8, slot = pcln + i * 16;
		buf.writeUInt32LE(entryOff, slot);
		buf.writeUInt32LE(record - pcln, slot + 4);
		buf.writeUInt32LE(entryOff + size, slot + 8);
		buf.writeUInt32LE(entryOff, record);
		buf.writeInt32LE(cursor - names, record + 4);
		cursor += buf.write(`${name}\0`, cursor, "ascii");
		body?.copy(buf, text + entryOff);
	});
	return buf;
}
