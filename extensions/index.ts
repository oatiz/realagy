// Minimal realagy provider: shared AgyBroker + BrokerClientDriver over official ACP,
// with pi-native tools. There is intentionally no stream-json engine, delegation tool,
// or global MCP registration. Parent Pi embeds AgyBroker (lazy single agy per session
// group, zero backends at startup); managed Herald workers attach over IPC as clients
// and never spawn local agy or pi-bridge instances.

import crypto from "node:crypto";
import { createProvider, getCurrentSystemMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { BorderedLoader, type ExtensionAPI, type ExtensionCommandContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { backgroundMessageText, defaultBrainDir } from "../src/acp/background.js";
import { ContextReport } from "../src/acp/context-monitor.js";
import type { FallbackFailure, PatchFailureStage, PatchReport, PatchSnapshot } from "../src/acp/patch-report.js";
import { formatPatchDetails, formatPatchNotice, startedBuild } from "../src/acp/patch-summary.js";
import { SessionRetention } from "../src/acp/session-retention.js";
import { ensureAgyReady, MANUAL_SETUP, resolveAgyBinary } from "../src/acp/setup.js";
import { defaultConversationsDir } from "../src/acp/step-usage.js";
import { AGY_BACKGROUND_MESSAGE, renderBackgroundCard, type BackgroundCardDetails } from "../src/background-card.js";
import { bridgedPiTools, declaresToolArgument, dispatchablePiTool, type BridgeToolInfo } from "../src/bridge-catalog.js";
import { AgyBroker } from "../src/broker/broker.js";
import { BrokerClientDriver } from "../src/broker/client-driver.js";
import { resolveBrokerRole } from "../src/broker/discovery.js";
import { BrokerError, PI_CALL_TOOL_NAME, type BrokerTransport } from "../src/broker/protocol.js";
import { IpcBrokerTransport } from "../src/broker/transport.js";
import { loadModelCache, saveModelCache } from "../src/model-cache.js";
import { toPiModel, type AgyModelEntry } from "../src/models.js";
import { AgyWorkPanel } from "../src/native-tools.js";
import { PARALLEL_TOOL_NAME, parallelErrorResult, parseParallelCalls } from "../src/parallel.js";
import { createStreamSimple, failParkedCalls, POLL_TOOL_NAME, ToolRoundTrips, type AcpSessions } from "../src/provider.js";
import { fetchCliUsage, UsageMeter } from "../src/quota.js";
import {
	editRealagyConfigMenu,
	formatConfigSummary,
	loadRealagyConfig,
	realagyConfigPath,
	RealagySettingsComponent,
	saveRealagyConfig,
	type RealagyConfig,
} from "../src/settings.js";
import { treeRestoreExtras, type LoadoutEntry } from "../src/tool-loadout.js";
import { classifySessionTools, extraToolsBlock, toolPolicyPrompt } from "../src/tool-policy.js";
import {
	restoreWarmSessions,
	WARM_SESSION_ENTRY,
	type SessionEntryLike,
	type WarmSession,
} from "../src/transcript.js";
import { traceUsage } from "../src/usage-trace.js";

/** Widget key of the live panel of running agy work. */
const AGY_WORK_WIDGET = "agy-work";

const SIGN_IN = [
	"Sign in with the Antigravity CLI in a terminal (realagy never handles credentials):",
	"  agy                # interactive sign-in on first run",
	"  agy acp --login    # or sign in without starting a chat",
	"Then run /realagy setup again.",
].join("\n");

const COLD_CACHE_HINT =
	"Antigravity CLI detected, but no models are cached yet. Run /realagy refresh or /realagy setup when ready.";

/** True when startup env/CLI arguments explicitly target an Antigravity model/provider. */
export function wantsAntigravityOnStartup(
	env: NodeJS.ProcessEnv = process.env,
	argv: readonly string[] = process.argv,
): boolean {
	if (env.PI_HERALD_LAUNCH_MODEL?.trim().startsWith("antigravity/")) return true;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		if (arg === "--provider" && argv[i + 1] === "antigravity") return true;
		if (arg === "--provider=antigravity") return true;
		if (arg === "--model" && argv[i + 1]?.startsWith("antigravity/")) return true;
		if (arg?.startsWith("--model=antigravity/")) return true;
	}
	return false;
}

/** Fail-closed transport for managed workers whose parent broker metadata is invalid (INV-3 / FI-12). */
function createFailClosedTransport(reason: string): BrokerTransport {
	const rejectUnavailable = () => Promise.reject(new BrokerError("BROKER_UNAVAILABLE", reason));
	return {
		connect: rejectUnavailable,
		request: rejectUnavailable,
		notify: () => {},
		onEvent: () => () => {},
		onDisconnect: () => () => {},
		close: () => Promise.resolve(),
	};
}

export default async function (pi: ExtensionAPI): Promise<void> {
	const entries: AgyModelEntry[] = [...(loadModelCache() ?? [])];
	const configPath = realagyConfigPath();
	let config = loadRealagyConfig(configPath);
	pi.registerMessageRenderer(AGY_BACKGROUND_MESSAGE, renderBackgroundCard);
	// Re-resolved by /realagy setup or /realagy usage; a missing binary fails
	// the spawn with a pointer to /realagy setup.
	let bin = resolveAgyBinary() ?? "agy";
	let stopped = false;
	let coldHintShown = false;
	let catalogAppliedCount = 0;
	const shutdownController = new AbortController();
	const initialClientSessionId = `pi-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
	let piSessionId = initialClientSessionId;

	// Active tools pi leaves out of the model's declarations (a tool's
	// prepareLoadout, such as codemode's `only` mode), as of the latest request.
	let hiddenTools: ReadonlySet<string> = new Set();
	const noteDeclaredTools = (context: TranscriptContext): void => {
		// Only a pi transcript that declares tools carries a loadout. pi's
		// compaction and branch summaries declare none (and contexts without
		// pi's system message carry none); updating from them would overwrite
		// the live loadout. codemode's only mode always keeps itself declared,
		// so a real loadout never declares zero tools.
		const declared = new Set(getCurrentTools(context.messages).map((tool) => tool.name));
		if (!getCurrentSystemMessage(context.messages) || declared.size === 0) return;
		hiddenTools = new Set(pi.getActiveTools().filter((name) => !declared.has(name)));
	};
	const catalogOptions = () => ({ catalog: config.toolCatalog, hidden: hiddenTools });
	// The catalog mode (config `toolCatalog`) pre-declares the tools an
	// extension may activate, so such an activation keeps the ACP session;
	// only active ones run.
	const piTools = () => bridgedPiTools(pi.getAllTools(), pi.getActiveTools(), catalogOptions());
	// `parallel` is realagy's batching tool unless pi bridges its own tool of that name.
	const batchTool = () => !piTools().some((tool) => tool.name === PARALLEL_TOOL_NAME);

	// UI of this runtime, for the live agy panel. pi replaces the runtime on
	// /new, /resume, /fork, and /reload after session_shutdown, so `stopped`
	// guards every use.
	let ui: ExtensionUIContext | undefined;
	const workPanel = new AgyWorkPanel({
		show: (widget) => {
			if (!stopped) ui?.setWidget(AGY_WORK_WIDGET, widget);
		},
		hide: () => {
			if (!stopped) ui?.setWidget(AGY_WORK_WIDGET, undefined);
		},
	});

	let startup: PatchSnapshot | undefined;
	let lastProblem: string | undefined;
	const showStartup = () => {
		if (stopped || !ui || !startup?.outcome) return;
		const { report, outcome } = startup;
		if (outcome.kind === "installed") {
			if (lastProblem) ui.notify(formatPatchNotice(startup), "info");
			lastProblem = undefined;
			return;
		}
		const key = JSON.stringify([report.sourceSha256, report.failedStep, report.failedCheck, outcome]);
		if (lastProblem === key) return;
		lastProblem = key;
		ui.notify(formatPatchNotice(startup), outcome.kind === "fallback" ? "warning" : "error");
	};
	const traceLog = (event: string, data?: unknown) => {
		traceUsage(event, { detail: data });
		if (stopped || !data || typeof data !== "object") return;
		if (event === "agy-patch-report") {
			startup = { report: data as PatchReport };
			return;
		}
		if (!startup || (event !== "agy-started" && event !== "agy-fallback" && event !== "agy-fallback-failed")) return;
		const { sourceSha256, version, stage, stableSourceSha256, failure } = data as {
			sourceSha256: string; version?: string; stage: PatchFailureStage; stableSourceSha256?: string; failure: FallbackFailure;
		};
		if (startup.report.sourceSha256 !== sourceSha256) return;
		if (event === "agy-started") startup.outcome = { kind: "installed", version };
		else if (event === "agy-fallback") startup.outcome = { kind: "fallback", stage, version, stableSourceSha256 };
		else startup.outcome = { kind: "failed", stage, failure, version, stableSourceSha256 };
		showStartup();
	};
	// Each Pi client (Parent and each Worker separately) owns its own
	// SessionRetention instance so Worker sessions are not falsely marked shared=1 (C-8).
	const sessionRetention = new SessionRetention({
		conversationsDir: defaultConversationsDir(),
		log: traceLog,
	});

	const role = resolveBrokerRole();
	const contextReport = new ContextReport();
	let broker: AgyBroker | null = null;
	let transport: BrokerTransport;

	if (role.kind === "parent") {
		broker = new AgyBroker({
			bin: () => bin,
			fullMcpOutput: () => config.fullMcpOutput,
			noAutoCompaction: () => config.noAutoCompaction,
			agentProfile: () => config.agentProfile,
			idleShutdownMin: () => config.idleShutdownMin,
			getInitialTools: () => piTools(),
			onContextSample: (sample) => contextReport.add(sample),
			initialModels: entries,
			conversationsDir: () => defaultConversationsDir(),
			catalogSessionRetention: new SessionRetention({
				conversationsDir: defaultConversationsDir(),
				log: traceLog,
			}),
			onCatalogDiscovered: (discovered) => {
				if (!stopped && discovered.length > 0) {
					catalogAppliedCount += 1;
					entries.splice(0, entries.length, ...discovered);
					saveModelCache(discovered);
					registerModels();
				}
			},
			log: traceLog,
		});
		transport = broker.createInProcessTransport({
			piSessionId: initialClientSessionId,
			role: "parent",
		});
	} else if (role.kind === "client") {
		transport = new IpcBrokerTransport({
			descriptorPath: role.descriptorPath,
			expectedOwnerPid: role.expectedOwnerPid,
			piSessionId: initialClientSessionId,
			role: "worker",
		});
	} else {
		transport = createFailClosedTransport(role.reason);
	}

	let roundTrips!: ToolRoundTrips;
	const driver = new BrokerClientDriver({
		transport,
		piSessionId: () => piSessionId,
		conversationsDir: () => defaultConversationsDir(),
		sessionRetention,
		brainDir: () => defaultBrainDir(),
		onNativeTool: (event) => workPanel.update(event),
		// Finished background work wakes pi's agent: an idle agent starts a
		// turn now, a busy one gets the message after its current work.
		onBackgroundMessages: (items) => {
			if (stopped) return;
			pi.sendMessage<BackgroundCardDetails>(
				{ customType: AGY_BACKGROUND_MESSAGE, content: backgroundMessageText(items), display: true, details: { items } },
				{ deliverAs: "followUp", triggerTurn: true },
			);
		},
		systemPrompt: (frozenTools) => {
			const split = classifySessionTools(piTools(), frozenTools);
			return toolPolicyPrompt(split.direct, {
				profile: config.agentProfile,
				instructions: config.instructions,
				helpers: [
					...(batchTool() ? [PARALLEL_TOOL_NAME] : []),
					POLL_TOOL_NAME,
					...(split.extra.length > 0 ? [PI_CALL_TOOL_NAME] : []),
				],
				extraTools: split.extra,
			});
		},
		onToolCall: (callId, name, args, signal) => {
			const allTools = pi.getAllTools();
			const active = pi.getActiveTools();
			const opts = catalogOptions();
			const dispatchable = (tool: string) => dispatchablePiTool(allTools, active, tool, opts);
			if (name === PARALLEL_TOOL_NAME && batchTool()) {
				const parsed = parseParallelCalls(args, [POLL_TOOL_NAME, PI_CALL_TOOL_NAME]);
				if (!parsed.ok) return Promise.resolve(parallelErrorResult(parsed.error));
				const inactive = parsed.calls.find((call) => !dispatchable(call.name));
				if (inactive) {
					const usable = piTools().filter((tool) => dispatchable(tool.name)).map((tool) => tool.name);
					return Promise.resolve({
						content: [{ type: "text" as const, text: `Pi tool ${inactive.name} is not active in pi right now. Active pi tools: ${usable.join(", ") || "none"}.` }],
						isError: true,
					});
				}
				return roundTrips.onToolCall(callId, name, args, signal);
			}
			if (name !== POLL_TOOL_NAME && !dispatchable(name)) {
				const usable = piTools().filter((tool) => dispatchable(tool.name)).map((tool) => tool.name);
				return Promise.resolve({
					content: [{ type: "text" as const, text: `Pi tool ${name} is not active in pi right now. Active pi tools: ${usable.join(", ") || "none"}.` }],
					isError: true,
				});
			}
			return roundTrips.onToolCall(callId, name, args, signal);
		},
		log: traceLog,
	});
	roundTrips = new ToolRoundTrips(driver, {
		preserveToolSummary: (name) => declaresToolArgument(pi.getAllTools().find((tool) => tool.name === name)?.parameters, "toolSummary"),
		batchTool,
	});
	driver.onTurnEnd = (outcome) => failParkedCalls(roundTrips, outcome);
	driver.onCatalogUpdated((discovered) => {
		// Parent persists and registers via broker.onCatalogDiscovered; workers
		// adopt pushed catalogs in memory without writing models.json redundantly.
		if (role.kind === "parent") return;
		if (!stopped && discovered.length > 0) {
			catalogAppliedCount += 1;
			entries.splice(0, entries.length, ...discovered);
			registerModels();
		}
	});

	let pendingWarmEntry: { entry: WarmSession; canRetire: boolean } | undefined;
	const sessions: AcpSessions = {
		onWarm: (warm, canRetire) => {
			pendingWarmEntry = { entry: warm, canRetire };
		},
	};
	const meter = new UsageMeter();
	const extraToolsPrompt = (context: TranscriptContext): string | undefined => {
		const frozen = driver.frozenTools;
		if (frozen.length === 0) return undefined;
		const declared = getCurrentTools(context.messages);
		if (declared.length === 0) return undefined;
		const allByName = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
		const enriched: BridgeToolInfo[] = declared.map((tool) => {
			const full = allByName.get(tool.name);
			return full
				? {
						...full,
						description: full.description ?? tool.description,
						parameters: full.parameters ?? (tool.parameters as object | undefined),
					}
				: {
						name: tool.name,
						description: tool.description,
						parameters: tool.parameters as object | undefined,
					};
		});
		const { extra } = classifySessionTools(enriched, frozen);
		return extraToolsBlock(extra) || undefined;
	};
	const streamSimple = createStreamSimple({
		entries,
		driver,
		roundTrips,
		sessions,
		meter,
		contextMode: () => config.noAutoCompaction ? "pi" : "native",
		inactivityMin: () => config.inactivityMin,
		piSessionId: () => piSessionId,
		extraToolsPrompt,
	});
	const streamDeclared: typeof streamSimple = (model, context, options) => {
		noteDeclaredTools(context);
		return streamSimple(model, context, options);
	};
	const registerModels = () => {
		// Sign-in belongs to the agy CLI. Ambient-only auth (no `login`) means pi
		// never prompts for or stores a key; the provider counts as configured
		// when running as a broker client or whenever an agy binary is present.
		pi.registerProvider(createProvider({
			id: "antigravity",
			name: "realagy",
			baseUrl: "agy-bridge://antigravity",
			auth: {
				apiKey: {
					name: "Antigravity CLI sign-in (see /realagy setup)",
					resolve: async () => (role.kind === "client" || Boolean(resolveAgyBinary()) ? { auth: {}, source: "agy CLI" } : undefined),
				},
			},
			models: entries.map((entry) => toPiModel(entry, config)),
			api: { stream: streamDeclared, streamSimple: streamDeclared },
		}));
	};
	registerModels();

	let refresh: Promise<void> | null = null;
	/** Discover models via the Broker (Parent checks agy locally first; Client uses IPC only). */
	const discover = async (
		opts?: { forceRefresh?: boolean; preload?: boolean },
	): Promise<{ ok: true; models: number } | { ok: false; missing: boolean; error: string; startupFailure?: "shown" | "repeat" }> => {
		if (role.kind === "parent") {
			const status = ensureAgyReady();
			if (!status.ok) return { ok: false, missing: true, error: status.error };
			bin = status.bin;
		}
		const beforeApply = catalogAppliedCount;
		const beforeStartup = startup, beforeProblem = lastProblem;
		try {
			const discovered = opts?.preload && broker
				? await broker.preloadCatalog()
				: await driver.listModels({ forceRefresh: opts?.forceRefresh });
			if (!stopped && discovered.length > 0 && catalogAppliedCount === beforeApply) {
				catalogAppliedCount += 1;
				entries.splice(0, entries.length, ...discovered);
				if (role.kind === "parent") saveModelCache(discovered);
				registerModels();
			}
			return { ok: true, models: discovered.length };
		} catch (error) {
			if (startup !== beforeStartup && startup?.outcome?.kind === "failed") {
				return { ok: false, missing: false, error: formatPatchNotice(startup), startupFailure: beforeProblem === lastProblem ? "repeat" : "shown" };
			}
			return { ok: false, missing: false, error: error instanceof Error ? error.message : String(error) };
		}
	};

	// Register explicitly requested Antigravity models before Pi validates --model.
	if ((role.kind === "parent" || role.kind === "client") && entries.length === 0 && wantsAntigravityOnStartup()) {
		const initial = await discover({ forceRefresh: false, preload: true });
		if (!initial.ok) traceLog("catalog-preload-failed", { missing: initial.missing });
	}
	// Publish IPC only after the catalog-only generation has released its tools.
	if (broker) await broker.startIpc();

	const refreshCatalog = async (ctx: { hasUI: boolean; ui: ExtensionUIContext }): Promise<void> => {
		const result = await discover({ forceRefresh: false });
		if (stopped || !ctx.hasUI) return;
		if (result.ok) {
			if (result.models === 0 && entries.length === 0) ctx.ui.notify("Antigravity returned no models. Run /realagy refresh to try again.", "warning");
			return;
		}
		if (result.startupFailure) return;
		ctx.ui.notify(result.missing
			? `Antigravity: ${result.error}. Run /realagy setup for install steps.`
			: `Antigravity model discovery failed: ${result.error}. Check the CLI, network, and patch compatibility; run /realagy setup for details.`, "warning");
	};

	pi.on("session_start", (event, ctx) => {
		if (ctx.hasUI) ui = ctx.ui;
		showStartup();
		piSessionId = ctx.sessionManager.getSessionId();
		pendingWarmEntry = undefined;
		sessions.parked = undefined;
		const branch = ctx.sessionManager.getBranch() as readonly SessionEntryLike[];
		const warm = event.reason === "fork" ? undefined : restoreWarmSessions(branch, piSessionId).warm;
		const protectedBranch = !warm || sessionRetention.acquire(warm.sessionId);
		sessions.warm = protectedBranch ? warm : undefined;
		if (protectedBranch) sessionRetention.sweep();
		// Lazy zero-backend policy (INV-2 / DEC-2): never unconditionally spawn agy
		// on session_start. Only discover when the cache is empty AND Antigravity is
		// explicitly selected on startup.
		if (entries.length === 0) {
			if (ctx.model?.provider === "antigravity" || wantsAntigravityOnStartup()) {
				if (!refresh && ctx.hasUI) ctx.ui.setStatus("realagy-model-discovery", "Antigravity: discovering models…");
				refresh ??= refreshCatalog(ctx).catch((error: unknown) => {
					if (!stopped && ctx.hasUI) ctx.ui.notify(`Antigravity setup failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
				}).finally(() => {
					refresh = null;
					if (!stopped && ctx.hasUI) ctx.ui.setStatus("realagy-model-discovery", undefined);
				});
			} else if (ctx.hasUI && !coldHintShown && role.kind === "parent" && resolveAgyBinary()) {
				coldHintShown = true;
				ctx.ui.notify(COLD_CACHE_HINT, "info");
			}
		}
	});
	// Active tools before a /tree navigation, to undo the situational tools
	// pi's restore activates (src/tool-loadout.ts).
	let toolsBeforeTree: ReadonlySet<string> | undefined;
	pi.on("session_before_tree", () => {
		toolsBeforeTree = new Set(pi.getActiveTools());
	});
	const invalidateBranch = () => {
		pendingWarmEntry = undefined;
		if (sessions.warm) {
			const oldId = sessions.warm.sessionId;
			(sessions.retirementCandidates ??= new Set()).add(oldId);
			void driver.releaseSession(oldId).catch(() => undefined);
		}
		sessions.warm = undefined;
		sessions.parked = undefined;
	};
	pi.on("session_tree", (_event, ctx) => {
		invalidateBranch();
		const before = toolsBeforeTree;
		toolsBeforeTree = undefined;
		if (!before) return;
		const active = pi.getActiveTools();
		const branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly LoadoutEntry[];
		const extras = new Set(treeRestoreExtras(branch, before, active));
		if (extras.size > 0) pi.setActiveTools(active.filter((name) => !extras.has(name)));
	});
	pi.on("session_compact", invalidateBranch);
	pi.on("turn_end", (event) => {
		if (!pendingWarmEntry) return;
		const { entry, canRetire } = pendingWarmEntry;
		pendingWarmEntry = undefined;
		if (event?.message?.role === "assistant" && event.message.stopReason === "error") return;
		try {
			pi.appendEntry(WARM_SESSION_ENTRY, { ...entry, piSessionId });
			if (!canRetire || entry.nativeStep === undefined) return;
			for (const id of sessions.retirementCandidates ?? []) {
				if (id === entry.sessionId) continue;
				driver.retireSession(id);
				sessions.retirementCandidates?.delete(id);
			}
		} catch { /* ephemeral or read-only session */ }
	});
	pi.on("session_shutdown", async () => {
		// The event's context is still valid here: clear the panel before
		// this runtime lets go of the UI.
		workPanel.close();
		if (!stopped) ui?.setWidget(AGY_WORK_WIDGET, undefined);
		stopped = true;
		ui = undefined;
		shutdownController.abort();
		pendingWarmEntry = undefined;
		sessions.parked = undefined;
		sessions.warm = undefined;
		roundTrips.failAll("pi session shut down", { includeEscalated: true });
		await driver.close().catch(() => undefined);
		if (broker) await broker.close("session_shutdown").catch(() => undefined);
	});

	const runWithLoader = async <T>(
		ctx: ExtensionCommandContext,
		message: string,
		task: (signal: AbortSignal) => Promise<T>,
	): Promise<{ aborted: true } | { aborted: false; value: T }> => {
		const controller = new AbortController();
		const abort = () => controller.abort();
		if (shutdownController.signal.aborted) controller.abort();
		else shutdownController.signal.addEventListener("abort", abort, { once: true });
		try {
			if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
				return await ctx.ui.custom<{ aborted: true } | { aborted: false; value: T }>((tui, theme, _kb, done) => {
					const loader = new BorderedLoader(tui, theme, message);
					const cancel = () => {
						controller.abort();
						done({ aborted: true });
					};
					loader.onAbort = cancel;
					if (controller.signal.aborted) cancel();
					else {
						void task(controller.signal).then(
							(value) => done(controller.signal.aborted ? { aborted: true } : { aborted: false, value }),
							() => done({ aborted: true }),
						);
					}
					return loader;
				});
			}
			const value = await task(controller.signal);
			return controller.signal.aborted ? { aborted: true } : { aborted: false, value };
		} finally {
			shutdownController.signal.removeEventListener("abort", abort);
		}
	};

	const applySavedConfig = (next: RealagyConfig, ctx: ExtensionCommandContext): boolean => {
		try {
			config = saveRealagyConfig(next, configPath);
			registerModels();
			return true;
		} catch (error) {
			ctx.ui.notify(`Could not save ${configPath}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return false;
		}
	};

	pi.registerCommand("realagy", {
		description: "Antigravity: /realagy settings, /realagy setup, /realagy refresh, /realagy usage, /realagy context, or /realagy patches",
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "settings", label: "settings", description: "Configure compaction bypass, agent profile, Pi token limits, and context release" },
				{ value: "setup", label: "setup", description: "Check agy and show how to install it or sign in" },
				{ value: "refresh", label: "refresh", description: "Refresh the Antigravity model catalog" },
				{ value: "usage", label: "usage", description: "Cache hits and plan quota" },
				{ value: "context", label: "context", description: "Local context observations by agy version, no model request" },
				{ value: "patches", label: "patches", description: "Show the last local CLI patch check without starting agy" },
			];
			const matches = items.filter((item) => item.value.startsWith(prefix.trim()));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			let sub = args.trim();
			if (!sub && ctx.hasUI && typeof ctx.ui.select === "function") {
				const selected = await ctx.ui.select("Antigravity", ["Settings", "Usage", "Context", "Patches", "Setup"]);
				if (stopped || selected === undefined) return;
				sub = selected.toLowerCase();
			}
			if (sub === "context") {
				ctx.ui.notify(role.kind === "parent" ? contextReport.format() : "Run /realagy context in the parent Pi to see shared backend observations.", "info");
				return;
			}
			if (sub === "patches") {
				if (role.kind !== "parent") {
					ctx.ui.notify("Run /realagy patches in the parent Pi to see the shared backend report.", "info");
				} else {
					ctx.ui.notify(formatPatchDetails(startup), "info");
				}
				return;
			}
			if (sub === "settings") {
				const before = { ...config };
				if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
					await ctx.ui.custom<void>(
						(tui, theme, _kb, done) =>
							new RealagySettingsComponent({
								tui,
								theme,
								config,
								modelIds: entries.map((entry) => entry.id),
								configPath,
								onChange: (next) => {
									applySavedConfig(next, ctx);
								},
								onClose: () => done(undefined),
							}),
						{ blocked: { kind: "question", message: "Antigravity settings" } },
					);
				} else if (ctx.hasUI && typeof ctx.ui.select === "function" && typeof ctx.ui.input === "function") {
					const draft = await editRealagyConfigMenu(ctx.ui, config, entries.map((entry) => entry.id));
					if (stopped || !draft) return;
					if (!applySavedConfig(draft, ctx)) return;
				} else {
					ctx.ui.notify(formatConfigSummary(config, configPath), "info");
					return;
				}
				if (stopped) return;
				const modelLimitsChanged = (["contextWindowOverrides", "maxOutputTokensOverrides"] as const).some((key) => {
					const beforeOverrides = before[key] ?? {};
					const afterOverrides = config[key] ?? {};
					return Object.keys(beforeOverrides).length !== Object.keys(afterOverrides).length ||
						Object.entries(afterOverrides).some(([modelId, limit]) => beforeOverrides[modelId] !== limit);
				});
				const restartAgy =
					config.noAutoCompaction !== before.noAutoCompaction ||
					config.fullMcpOutput !== before.fullMcpOutput ||
					config.agentProfile !== before.agentProfile ||
					config.idleShutdownMin !== before.idleShutdownMin;
				const changed =
					restartAgy ||
					config.contextWindow !== before.contextWindow ||
					config.maxOutputTokens !== before.maxOutputTokens ||
					modelLimitsChanged;
				if (!changed) return;
				let restartNotice: string | undefined;
				if (restartAgy) {
					if (broker) {
						broker.notifyConfigChanged();
						restartNotice = broker.getStatus().pendingRestart
							? "Active sessions are running; updated process settings will take effect once they finish."
							: "Agy will use the updated process settings on its next turn.";
					} else {
						restartNotice = "Agy will use the updated process settings on its next turn.";
					}
				}
				if (stopped) return;
				ctx.ui.notify(
					[
						formatConfigSummary(config, configPath),
						...(restartNotice ? [restartNotice] : []),
					].join("\n"),
					"info",
				);
				return;
			}
			if (sub === "setup") {
				const loaded = await runWithLoader(ctx, "Checking Antigravity CLI…", () => discover({ forceRefresh: true }));
				if (stopped || loaded.aborted) return;
				const result = loaded.value;
				if (result.ok) {
					if (result.models === 0) {
						ctx.ui.notify("Antigravity returned no models. Run /realagy refresh to try again.", "warning");
						return;
					}
					ctx.ui.notify(
						role.kind === "parent"
							? `Antigravity is ready: ${startedBuild(startup) ?? bin} is signed in and offers ${result.models} models. Pick one with /model.`
							: `Antigravity is ready via parent broker and offers ${result.models} models. Pick one with /model.`,
						"info",
					);
				} else if (result.startupFailure) {
					if (result.startupFailure === "repeat") ctx.ui.notify(result.error, "error");
				} else if (result.missing) {
					ctx.ui.notify(`Antigravity: ${result.error}.\n\n${MANUAL_SETUP}\n\nThen run /realagy setup again.`, "warning");
				} else if (role.kind === "parent") {
					ctx.ui.notify(`Antigravity: ${bin} is installed but not usable: ${result.error}\n\nCheck the CLI, network, and patch compatibility. If authentication is required:\n${SIGN_IN}`, "warning");
				} else {
					ctx.ui.notify(`Antigravity broker unavailable: ${result.error}`, "warning");
				}
				return;
			}
			if (sub === "refresh") {
				const loaded = await runWithLoader(ctx, "Refreshing Antigravity models…", () => discover({ forceRefresh: true }));
				if (stopped || loaded.aborted) return;
				const result = loaded.value;
				if (!result.ok && result.startupFailure) {
					if (result.startupFailure === "repeat") ctx.ui.notify(result.error, "error");
				} else if (!result.ok) ctx.ui.notify(`Antigravity model refresh failed: ${result.error}. Previous models retained.`, "warning");
				else if (result.models === 0) ctx.ui.notify("Antigravity returned no models. Previous models retained.", "warning");
				else ctx.ui.notify(`Antigravity model catalog refreshed: ${result.models} models. Pick one with /model.`, "info");
				return;
			}
			if (sub !== "usage") {
				ctx.ui.notify("Usage: /realagy settings | /realagy setup | /realagy refresh | /realagy usage | /realagy context | /realagy patches", "info");
				return;
			}
			const livePid = await driver.getLiveAgyPid().catch(() => null);
			if (stopped) return;
			if (livePid === null) {
				if (role.kind !== "parent") {
					ctx.ui.notify("Quota requires an active Antigravity session on the parent Pi.", "info");
					return;
				}
				const status = ensureAgyReady();
				if (!status.ok) {
					ctx.ui.notify(`Antigravity: ${status.error}. Run /realagy setup for install steps.`, "warning");
					return;
				}
				bin = status.bin;
			}
			let quotaError = "";
			const loaded = await runWithLoader(ctx, "Loading Antigravity plan quota…", async (signal) => {
				try {
					meter.setQuota(await fetchCliUsage(bin, {
						signal,
						pid: livePid ?? undefined,
						allowCliFallback: role.kind === "parent",
					}));
				} catch (error) {
					if (!signal.aborted) {
						quotaError = `\n\nQuota unavailable: ${error instanceof Error ? error.message : String(error)}`;
					}
				}
			});
			if (stopped) return;
			ctx.ui.notify(loaded.aborted ? meter.report() : `${meter.report()}${quotaError}`, "info");
		},
	});
}
