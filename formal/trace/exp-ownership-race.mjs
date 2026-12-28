#!/usr/bin/env node
// Experiment B runnable prototype:
// Reproduces the 4-state OwnedSessionState race (design.md Section 6 + proto2-shared-lib.mjs:555-607)
// across `await session/resume` and `await session/load`, and contrasts it with the 5-state ("reserving") fix.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class SimulatedBroker {
	constructor({ useReserving }) {
		this.useReserving = useReserving;
		this.sessions = new Map(); // sid -> { clientId, state, generation }
		this.loadingSessions = new Set();
		this.activePromptsOnSid = new Map(); // sid -> count
		this.maxConcurrentOnSameSid = 0;
		this.ownershipClobbers = 0;
		this.prematureLoadUnsuppress = 0;
		this.gen = 1;
	}

	async handleTurnStart(clientId, requestedSid, mode /* "resume" | "load" */) {
		let sid = null;
		let sessionMode = "new";
		const existing = this.sessions.get(requestedSid);

		if (this.useReserving) {
			// 5-state fix: check and SYNCHRONOUSLY reserve BEFORE any await!
			const canClaim = !existing || (existing.clientId === clientId && existing.state === "idle");
			if (canClaim) {
				this.sessions.set(requestedSid, { clientId, state: "reserving", generation: this.gen });
				try {
					if (mode === "load") {
						this.loadingSessions.add(requestedSid);
						try {
							await sleep(25); // await conn.request("session/load", ...)
						} finally {
							this.loadingSessions.delete(requestedSid);
						}
						sessionMode = "loaded";
					} else {
						await sleep(25); // await conn.request("session/resume", ...)
						sessionMode = "resumed";
					}
					sid = requestedSid;
				} catch {
					this.sessions.delete(requestedSid);
					sid = null;
				}
			}
		} else {
			// 4-state as-designed (proto2-shared-lib.mjs:555-607): ownership registered ONLY AFTER await!
			const ownerOk = !existing || (existing.clientId === clientId && existing.state !== "tainted");
			if (ownerOk) {
				if (mode === "load") {
					this.loadingSessions.add(requestedSid);
					try {
						await sleep(25); // await conn.request("session/load", ...)
						// If a second client also ran load and finished first, loadingSessions no longer has requestedSid!
						if (!this.loadingSessions.has(requestedSid)) {
							this.prematureLoadUnsuppress++;
						}
					} finally {
						this.loadingSessions.delete(requestedSid);
					}
					sessionMode = "loaded";
				} else {
					await sleep(25); // await conn.request("session/resume", ...)
					sessionMode = "resumed";
				}
				sid = requestedSid;
			}
		}

		if (!sid) {
			await sleep(5);
			sid = `fresh-${clientId}`;
			sessionMode = "fallback";
		}

		const prev = this.sessions.get(sid);
		if (prev && prev.clientId !== clientId && prev.state === "running") {
			this.ownershipClobbers++;
		}
		this.sessions.set(sid, { clientId, state: "running", generation: this.gen });

		// Simulate concurrent session/prompt on sid
		const conc = (this.activePromptsOnSid.get(sid) ?? 0) + 1;
		this.activePromptsOnSid.set(sid, conc);
		this.maxConcurrentOnSameSid = Math.max(this.maxConcurrentOnSameSid, conc);
		await sleep(30);
		this.activePromptsOnSid.set(sid, this.activePromptsOnSid.get(sid) - 1);

		const cur = this.sessions.get(sid);
		if (cur && cur.clientId === clientId) cur.state = "idle";
		return { clientId, sid, sessionMode };
	}
}

async function runCase(label, useReserving, mode) {
	const broker = new SimulatedBroker({ useReserving });
	const [r1, r2] = await Promise.all([
		broker.handleTurnStart("parent", "persisted-s1", mode),
		// Second client (/fork contention) arrives 5ms later while first is suspended in await
		(async () => {
			await sleep(5);
			return broker.handleTurnStart("worker1", "persisted-s1", mode);
		})(),
	]);
	return {
		label,
		useReserving,
		mode,
		r1,
		r2,
		sharedSameSid: r1.sid === r2.sid,
		maxConcurrentOnSameSid: broker.maxConcurrentOnSameSid,
		ownershipClobbers: broker.ownershipClobbers,
		prematureLoadUnsuppress: broker.prematureLoadUnsuppress,
	};
}

const results = [
	await runCase("4-state as-designed (session/resume /fork race)", false, "resume"),
	await runCase("5-state reserving fix (session/resume /fork race)", true, "resume"),
	await runCase("4-state as-designed (session/load /fork race)", false, "load"),
	await runCase("5-state reserving fix (session/load /fork race)", true, "load"),
];

console.log(JSON.stringify(results, null, 2));

// Assert expected empirical outcome: 4-state fails, 5-state passes
const brokenResume = results[0];
const fixedResume = results[1];
const brokenLoad = results[2];
const fixedLoad = results[3];

if (!brokenResume.sharedSameSid || brokenResume.ownershipClobbers === 0) {
	console.error("Expected 4-state resume race to clobber ownership");
	process.exit(1);
}
if (fixedResume.sharedSameSid || fixedResume.ownershipClobbers !== 0 || fixedResume.maxConcurrentOnSameSid !== 1) {
	console.error("Expected 5-state resume fix to prevent clobbering");
	process.exit(1);
}
if (!brokenLoad.sharedSameSid || brokenLoad.prematureLoadUnsuppress === 0) {
	console.error("Expected 4-state load race to corrupt #loadingSessions");
	process.exit(1);
}
if (fixedLoad.sharedSameSid || fixedLoad.prematureLoadUnsuppress !== 0 || fixedLoad.maxConcurrentOnSameSid !== 1) {
	console.error("Expected 5-state load fix to prevent corruption");
	process.exit(1);
}
