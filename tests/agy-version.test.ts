import assert from "node:assert/strict";
import { test } from "vitest";
import { inspectExecutable } from "../src/acp/binary-image.js";
import { machoArm64Binary } from "./fixtures/arm64-go.js";

function image(version: string) {
	const header = machoArm64Binary([]);
	const data = Buffer.concat([header, Buffer.alloc(16384)]);
	const command = 32 + header.readUInt32LE(20);
	data.writeUInt32LE(2, 16);
	data.writeUInt32LE(command + 232 - 32, 20);
	data.writeUInt32LE(0x19, command);
	data.writeUInt32LE(232, command + 4);
	data.write("__DATA", command + 8);
	data.writeBigUInt64LE(BigInt(header.length), command + 40);
	data.writeBigUInt64LE(16384n, command + 48);
	data.writeUInt32LE(2, command + 64);
	const info = command + 72, globals = info + 80;
	for (const [section, name, offset, length] of [
		[info, "__go_buildinfo", header.length, 512],
		[globals, "__noptrdata", header.length + 512, 15872],
	] as const) {
		data.write(name, section);
		data.write("__DATA", section + 16);
		data.writeBigUInt64LE(BigInt(length), section + 40);
		data.writeUInt32LE(offset, section + 48);
	}
	data.write("path\tgoogle3/third_party/jetski/cmd/cli/cli\n", header.length);
	data.write("M11.1.0\n\0", 0x200);
	data.write(version, header.length + 512);
	return { data, globals, infoStart: header.length };
}

test("recent macOS agy version hints ignore dependency strings and never change the input", () => {
	const { data } = image("false1.6.7\n\0");
	const before = Buffer.from(data);
	assert.equal(inspectExecutable(data).versionHint, "1.6.7");
	assert.deepEqual(data, before);
});

test("unsupported, missing, ambiguous or malformed version hints are omitted", () => {
	for (const marker of ["", "1.6.7\n\0" + "1.6.8\n\0", "1.6.7.1\n\0", "1.6.7\ntext", "001.6.7\n\0", " ".repeat(8192) + "1.6.7\n\0"]) {
		assert.equal(inspectExecutable(image(marker).data).versionHint, undefined);
	}
	const { data, globals, infoStart } = image("1.6.7\n\0");
	data.writeUInt32LE(0xffffffff, globals + 48);
	assert.equal(inspectExecutable(data).versionHint, undefined);
	data.writeUInt32LE(infoStart + 512, globals + 48);
	data.fill(0, infoStart, infoStart + 512);
	assert.equal(inspectExecutable(data).versionHint, undefined);
});
