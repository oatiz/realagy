import { CONTEXT_CONTRACTS } from "../context-contract.js";
import { AcpAuthError, type AcpConnection } from "./connection.js";
import { AgyInitializeError, startVerifiedAgy } from "./derived-agy.js";

interface BackendOptions {
	installation: string;
	source: string;
	binArgs?: string[];
	fullMcpOutput: boolean;
	contextUnlock: boolean;
	log: (event: string, data?: unknown) => void;
	deriveBin?: (source: string, options: Pick<BackendOptions, "fullMcpOutput" | "contextUnlock" | "log">) => Promise<string>;
	assertOpen: () => void;
}

export async function startAgyBackend(options: BackendOptions, create: (bin: string) => AcpConnection): Promise<AcpConnection> {
	const { installation, source, binArgs, deriveBin, fullMcpOutput, contextUnlock, log, assertOpen } = options;
	const start = async (bin: string): Promise<AcpConnection> => {
		assertOpen();
		const conn = create(bin);
		try {
			await conn.start();
			assertOpen();
			if (!conn.alive) throw new Error("Antigravity CLI exited during startup");
			log("context-contract", { ...CONTEXT_CONTRACTS[conn.contextMode], evidence: "local-only" });
			return conn;
		} catch (error) {
			await conn.stop();
			assertOpen();
			if (binArgs || deriveBin || error instanceof AcpAuthError || conn.pid === undefined) throw error;
			throw new AgyInitializeError(error instanceof Error ? error.message : String(error), { cause: error });
		}
	};
	if (binArgs) return start(source);
	if (deriveBin) return start(await deriveBin(source, { fullMcpOutput, contextUnlock, log }));
	return startVerifiedAgy(source, { installation, fullMcpOutput, contextUnlock, log }, start);
}
