import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings, SettingsFrozenError } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgEnabledModels, cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { applyNativeRootAgent, assertNativeRootIdentity, rejectNativeRootOverrides, resolveNativeRootModels } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverAgents, pinGovernedAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cfgTaskMaxConcurrency } from "@oh-my-pi/pi-coding-agent/task/settings";
import { BUILTIN_SLASH_COMMANDS_INTERNAL, executeBuiltinSlashCommand, executeViewedBuiltinSlashCommand, isGovernedBuiltinBlocked } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { cfgEditMagicModel } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgSharpshooterModel } from "@oh-my-pi/pi-coding-agent/sharpshooter/settings";
import { cfgSpotlightModel } from "@oh-my-pi/pi-coding-agent/spotlight/settings";
import { cfgMnemopiLlmModel, cfgMnemopiEmbeddingModel } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import { cfgTemperature, cfgTopP, cfgTopK, cfgMinP, cfgPresencePenalty, cfgRepetitionPenalty } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgComputerEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { cfgProvidersAutoThinkingMaxEffort } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { cfgHindsightApiUrl } from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { resolveSharpshooterModel } from "@oh-my-pi/pi-coding-agent/sharpshooter/extract";
import { resolveMemoryModel } from "@oh-my-pi/pi-coding-agent/memories";

describe("governed native roots", () => {
	it("refuses an unadmitted memory helper while ordinary selection works", async () => {
		const admitted = getBundledModel("openai", "gpt-4o-mini")!;
		const other = getBundledModel("openai", "gpt-5.2")!;
		const registry = { getAll: () => [admitted, other] } as ModelRegistry;
		const make = (settings: Settings) => ({ settings, model: admitted }) as never;
		const ordinary = Settings.isolated({ modelRoles: { memory: `${other.provider}/${other.id}:high` } });
		expect((await resolveMemoryModel({ modelRegistry: registry, session: make(ordinary), fallbackRole: "memory" }))?.id).toBe(other.id);
		const governed = Settings.isolated({ modelRoles: { memory: `${other.provider}/${other.id}:high` } });
		governed.freezeGoverned(governed.snapshotGoverned());
		governed.bindGovernedModels(new Map([["worker", admitted]]));
		await expect(resolveMemoryModel({ modelRegistry: registry, session: make(governed), fallbackRole: "memory" })).rejects.toThrow(/governed/);
		const allowed = Settings.isolated({ modelRoles: { memory: `${admitted.provider}/${admitted.id}:high` } });
		allowed.freezeGoverned(allowed.snapshotGoverned());
		allowed.bindGovernedModels(new Map([["worker", admitted]]));
		expect((await resolveMemoryModel({ modelRegistry: registry, session: make(allowed), fallbackRole: "memory" }))?.id).toBe(admitted.id);
	});

	it("refuses an unadmitted sharpshooter model while ordinary selection works", async () => {
		const admitted = getBundledModel("openai", "gpt-4o-mini")!;
		const other = getBundledModel("openai", "gpt-5.2")!;
		const selector = `${other.provider}/${other.id}:high`;
		const registry = { getAll: () => [admitted, other], getAvailable: () => [admitted, other] } as ModelRegistry;
		const ordinary = Settings.isolated({ "sharpshooter.model": selector });
		expect((await resolveSharpshooterModel(ordinary, registry))?.id).toBe(other.id);
		const governed = Settings.isolated({ "sharpshooter.model": selector });
		governed.freezeGoverned(governed.snapshotGoverned());
		governed.bindGovernedModels(new Map([["worker", admitted]]));
		await expect(resolveSharpshooterModel(governed, registry)).rejects.toThrow(/governed/);
		const allowed = Settings.isolated({ "sharpshooter.model": `${admitted.provider}/${admitted.id}:high` });
		allowed.freezeGoverned(allowed.snapshotGoverned());
		allowed.bindGovernedModels(new Map([["worker", admitted]]));
		expect((await resolveSharpshooterModel(allowed, registry))?.id).toBe(admitted.id);
		const ambiguous = Settings.isolated({ "sharpshooter.model": admitted.id });
		ambiguous.freezeGoverned(ambiguous.snapshotGoverned());
		ambiguous.bindGovernedModels(new Map([["worker", admitted]]));
		const duplicate = { ...admitted, provider: "other-provider" };
		const ambiguousRegistry = { getAll: () => [admitted, duplicate], getAvailable: () => [admitted, duplicate] } as ModelRegistry;
		await expect(resolveSharpshooterModel(ambiguous, ambiguousRegistry)).rejects.toThrow(/ambiguous/);
	});

	it("does not start spotlight or memory during governed root construction", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-helpers-"));
		const auth = await discoverAuthStorage(dir);
		const registry = new ModelRegistry(auth);
		const warm = vi.spyOn(SpotlightClient.prototype, "warm").mockImplementation(() => {});
		const memoryStarted = Promise.withResolvers<void>();
		const memory = vi.spyOn(localBackend, "start").mockImplementation(() => { memoryStarted.resolve(); });
		const sessions = [];
		try {
			for (const locked of [false, true]) {
				const settings = Settings.isolated({ "spotlight.experiment.enabled": true, "memory.backend": "local" });
				const { session } = await createAgentSession({
					cwd: dir, agentDir: dir, modelRegistry: registry,
					model: getBundledModel("openai", "gpt-4o-mini"), sessionManager: SessionManager.inMemory(),
					settings, disableExtensionDiscovery: true, skills: [], contextFiles: [], promptTemplates: [],
					slashCommands: [], enableLsp: false, rules: [], lockSessionState: locked,
					...(locked ? { toolNames: ["read"], requireYieldTool: true, toolScope: { names: ["read", "yield"], mcpOrigins: {} } } : {}),
					workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
				});
				sessions.push(session);
				if (!locked) await memoryStarted.promise;
				expect(warm).toHaveBeenCalledTimes(1);
				expect(memory).toHaveBeenCalledTimes(1);
			}
		} finally {
			for (const session of sessions) await session.dispose();
			vi.restoreAllMocks();
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("freezes memory configuration while ordinary settings change", () => {
		const ordinary = Settings.isolated();
		cfgMemoryBackend.set(ordinary, "local");
		cfgHindsightApiUrl.set(ordinary, "http://example.test");
		expect(cfgMemoryBackend.get(ordinary)).toBe("local");
		expect(cfgHindsightApiUrl.get(ordinary)).toBe("http://example.test");
		const frozen = Settings.isolated();
		frozen.freezeGoverned(frozen.snapshotGoverned());
		expect(() => cfgMemoryBackend.set(frozen, "local")).toThrow(SettingsFrozenError);
		expect(() => cfgHindsightApiUrl.set(frozen, "http://example.test")).toThrow(SettingsFrozenError);
	});

	it("requires the actual root model to match its admitted provider and id", () => {
		const admitted = { provider: "first", id: "shared" };
		expect(() => assertNativeRootIdentity({ ...admitted }, admitted)).not.toThrow();
		expect(() => assertNativeRootIdentity({ provider: "second", id: "shared" }, admitted)).toThrow(/admitted/);
		expect(() => assertNativeRootIdentity(undefined, admitted)).toThrow(/admitted/);
	});

	it.each(["fast", "ultrafast", "slow", "computer", "extended-context"])(
		"refuses /%s for a focused governed child while ordinary control changes",
		async command => {
			for (const locked of [false, true]) {
				const settings = Settings.isolated();
				if (locked) settings.freezeGoverned(settings.snapshotGoverned());
				const change = vi.fn(() => true);
				const viewed = {
					settings, sessionManager: { getCwd: () => "/tmp" }, model: { provider: "openai" },
					isFastModeEnabled: () => false, isUltrafastModeEnabled: () => false, isSlowModeEnabled: () => false,
					setFastMode: change, setUltrafastMode: change, setSlowMode: change,
					getEvalPreludes: () => [{ name: "computer" }],
				};
				const errors: string[] = [];
				const runtime = { draftDetached: true, ctx: {
					viewSession: viewed, showError: (message: string) => errors.push(message), showStatus: () => {},
				} };
				expect(await executeViewedBuiltinSlashCommand(`/${command} on`, runtime as never)).toBe(true);
				if (locked) {
					expect(errors).toHaveLength(1);
					expect(change).not.toHaveBeenCalled();
					expect(cfgComputerEnabled.get(settings)).toBe(false);
					expect(cfgExtendedContext.get(settings)).toBe(false);
				} else if (command === "computer") expect(cfgComputerEnabled.get(settings)).toBe(true);
				else if (command === "extended-context") expect(cfgExtendedContext.get(settings)).toBe(true);
				else expect(change).toHaveBeenCalledWith(true);
			}
		},
	);

	it("freezes child computer, extended context, and auto effort settings", () => {
		const ordinary = Settings.isolated();
		const root = Settings.isolated();
		root.freezeGoverned(root.snapshotGoverned());
		const child = root.overlay();
		for (const settings of [ordinary, child]) {
			const set = () => {
				cfgComputerEnabled.set(settings, true);
				cfgExtendedContext.set(settings, true);
				cfgProvidersAutoThinkingMaxEffort.set(settings, "max");
			};
			if (settings === ordinary) {
				set();
				expect(cfgComputerEnabled.get(settings)).toBe(true);
				expect(cfgExtendedContext.get(settings)).toBe(true);
				expect(cfgProvidersAutoThinkingMaxEffort.get(settings)).toBe("max");
			} else {
				expect(() => cfgComputerEnabled.set(settings, true)).toThrow(SettingsFrozenError);
				expect(() => cfgExtendedContext.set(settings, true)).toThrow(SettingsFrozenError);
				expect(() => cfgProvidersAutoThinkingMaxEffort.set(settings, "max")).toThrow(SettingsFrozenError);
			}
		}
	});

	it("classifies every builtin command for governed execution", () => {
		const blocked = "add-dir advisor agents branch cleanse computer delete effort extended-context extensions fast fork goal guided-goal handoff join live loop marketplace mcp model modelpreset move new omfg plan plan-review plugins prewalk ratchet reload-plugins remove-dir restart resume sampling security setup skills slow switch tan tree ultrafast vibe wt".split(" ");
		// Observation, display, and in-place context controls do not replace role/model/tool authority.
		const observation = "browser changelog clear context copy debug dirs dump fresh hotkeys jobs open pause record settings shake stats tools trace usage".split(" ");
		// These accept attended operator actions or prompt text, but do not grant the model additional tools.
		const operator = "btw collab commit compact exit export force forget-approvals git hub leave local login logout memory pin queue quit rename retry schedule secrets session share skillful ssh todo unpin".split(" ");
		const classified = [...blocked, ...observation, ...operator];
		expect(new Set(classified).size).toBe(classified.length);
		expect(classified.toSorted()).toEqual(BUILTIN_SLASH_COMMANDS_INTERNAL.map(command => command.name).toSorted());
		for (const name of blocked) expect(isGovernedBuiltinBlocked(name, "")).toBe(true);
		for (const name of [...observation, ...operator]) expect(isGovernedBuiltinBlocked(name, "")).toBe(false);
		expect(isGovernedBuiltinBlocked("session", "delete")).toBe(true);
		expect(isGovernedBuiltinBlocked("compact", "handoff")).toBe(true);
	});

	it("requires an explicit provider for duplicate model ids and pins a qualified role", () => {
		const model = getBundledModel("openai", "gpt-4o-mini")!;
		const duplicate = { ...model, provider: "other-provider" };
		const registry = { getAll: () => [model, duplicate] } as Pick<ModelRegistry, "getAll">;
		const role = { name: "worker", description: "", systemPrompt: "", source: "bundled", model: [model.id + ":high"] } as const;
		expect(() => resolveNativeRootModels([role as never], Settings.isolated(), registry)).toThrow(/ambiguous/);
		const qualified = { ...role, model: [`${model.provider}/${model.id}:high`] };
		expect(resolveNativeRootModels([qualified as never], Settings.isolated(), registry).get("worker"))
			.toEqual({ provider: model.provider, id: model.id, thinkingLevel: Effort.High });
	});

	it.each(["ratchet", "omfg", "add-dir", "remove-dir", "computer", "skills"])(
		"blocks governed authority-changing command %s",
		command => expect(isGovernedBuiltinBlocked(command, "install example")).toBe(true),
	);
	it.each([
		[cfgEditMagicModel, "p/model"], [cfgSharpshooterModel, "p/model"],
		[cfgSpotlightModel, "p/model"], [cfgMnemopiLlmModel, "p/model"],
		[cfgMnemopiEmbeddingModel, "p/model"], [cfgTemperature, 0.5], [cfgTopP, 0.5],
		[cfgTopK, 20], [cfgMinP, 0.1], [cfgPresencePenalty, 0.5], [cfgRepetitionPenalty, 1.1],
	] as unknown as Array<[typeof cfgTemperature, number]>)("freezes governed inference setting $id while ordinary settings change", (setting, value) => {
		const ordinary = Settings.isolated();
		const governed = Settings.isolated();
		governed.freezeGoverned(governed.snapshotGoverned());
		(setting as typeof cfgTemperature).set(ordinary, value as number);
		expect((setting as typeof cfgTemperature).get(ordinary)).toBe(value);
		expect(() => (setting as typeof cfgTemperature).set(governed, value as number)).toThrow(SettingsFrozenError);
	});

	it("rejects competing CLI authority while an ordinary launch keeps it", () => {
		for (const option of [
			["--model", "x"], ["--provider", "x"], ["--models", "x"], ["--smol", "x"], ["--slow", "x"],
			["--plan", "x"], ["--prewalk"], ["--no-prewalk"], ["--prewalk-into", "x"], ["--plan-yolo"],
			["--plan-yolo-into", "x"], ["--advisor"], ["--thinking", "high"], ["--service-tier", "priority"],
			["--preset", "x"], ["--approval-mode", "yolo"], ["--auto-approve"], ["--yolo"],
			["--provider-session-id", "x"], ["--prompt-cache-key", "x"], ["--config", "x"], ["--api-key", "x"],
			["--profile", "x"], ["--alias", "x"],
			["--system-prompt", "x"], ["--system-prompt-template", "x"], ["--append-system-prompt", "x"],
			["--tools", "read"], ["--no-tools"], ["--continue"], ["--resume"], ["--restore"], ["--session"],
			["--fork", "x"], ["--from-claude"], ["--from-codex"], ["--session-dir", "x"], ["--goal", "x"],
		]) {
			expect(() => rejectNativeRootOverrides(parseArgs(["--agent", "manager", ...option]))).toThrow();
		}
		expect(() => rejectNativeRootOverrides(parseArgs(["--model", "x"]))).not.toThrow();
		for (const option of [["--external-thinking"], ["--hook", "x"], ["--plugin-dir", "x"], ["-e", "x"], ["--extension", "x"]]) {
			expect(() => rejectNativeRootOverrides(parseArgs(option))).not.toThrow();
		}
		// The managed profile explicitly loads its approved extension at launch.
		expect(() => rejectNativeRootOverrides(parseArgs(["--agent", "manager", "-e", "x"]))).not.toThrow();
		expect(() => rejectNativeRootOverrides(parseArgs(["--agent", "manager", "--extension", "x"]))).not.toThrow();
		expect(() => rejectNativeRootOverrides(parseArgs(["--agent", "manager", "--no-session"]))).not.toThrow();
		expect(() => rejectNativeRootOverrides(parseArgs(["--agent", ""]))).toThrow();
	});
	it.each([
		{ args: ["--external-thinking"] },
		{ args: ["--hook", "x"] },
		{ args: ["--plugin-dir", "x"] },
	])("rejects governed CLI input $args while ordinary launch accepts it", ({ args }) => {
		expect(() => rejectNativeRootOverrides(parseArgs([...args]))).not.toThrow();
		expect(() => rejectNativeRootOverrides(parseArgs(["--agent", "manager", ...args]))).toThrow();
	});

	it("refuses session, model and new mode commands before dispatch", async () => {
		const errors: string[] = [];
		let cleanses = 0, live = 0, handoffs = 0;
		const ctx = {
			session: { sessionStateLocked: true },
			showError: (message: string) => errors.push(message),
			handleCleanseCommand: () => { cleanses++; },
			handleLiveCommand: () => { live++; },
			handleCompactCommand: () => { handoffs++; },
		};
		const commands = [
			"/new", "/delete", "/handoff", "/resume", "/branch", "/fork", "/tree", "/move",
			"/restart", "/join", "/tan", "/wt", "/worktree", "/session delete", "/compact handoff",
			"/model", "/switch", "/plan", "/prewalk", "/modelpreset", "/effort", "/plan-review",
			"/vibe", "/goal", "/guided-goal", "/loop", "/agents", "/advisor", "/fast", "/ultrafast",
			"/setup", "/slow", "/security", "/reload-plugins", "/marketplace", "/plugins", "/mcp",
			"/extensions", "/cleanse", "/live",
		];
		for (const command of commands) {
			expect(await executeBuiltinSlashCommand(command, { ctx: ctx as never, draftDetached: true })).toBe(true);
		}
		expect(cleanses).toBe(0);
		expect(live).toBe(0);
		expect(handoffs).toBe(0);
		ctx.session.sessionStateLocked = false;
		expect(await executeBuiltinSlashCommand("/cleanse", { ctx: ctx as never, draftDetached: true })).toBe(true);
		expect(cleanses).toBe(1);
		expect(await executeBuiltinSlashCommand("/live", { ctx: ctx as never, draftDetached: true })).toBe(true);
		expect(live).toBe(1);
		expect(await executeBuiltinSlashCommand("/compact handoff", { ctx: ctx as never, draftDetached: true })).toBe(true);
		expect(handoffs).toBe(1);
		expect(errors).toHaveLength(commands.length);
	});

	it("blocks text-mode plugin reload before dispatch while an ordinary session reloads", async () => {
		let reloads = 0;
		const messages: string[] = [];
		const runtime = {
			session: { sessionStateLocked: true },
			output: (message: string) => messages.push(message),
			reloadPlugins: async () => { reloads++; },
		};
		expect(await executeAcpBuiltinSlashCommand("/reload-plugins", runtime as never)).toEqual({ consumed: true, failed: true });
		expect(reloads).toBe(0);
		expect(messages[0]).toContain("unavailable in a governed native root");
		runtime.session.sessionStateLocked = false;
		expect(await executeAcpBuiltinSlashCommand("/reload-plugins", runtime as never)).toEqual({ consumed: true });
		expect(reloads).toBe(1);
	});

	it("TUI setting controller leaves governed effort alone while ordinary effort changes", () => {
		let ordinaryEffort = "low";
		let lockedEffort = "low";
		const makeController = (locked: boolean) => new SelectorController({
			session: {
				sessionStateLocked: locked,
				configuredThinkingLevel: () => locked ? lockedEffort : ordinaryEffort,
				setThinkingLevel: (level: string) => { if (locked) lockedEffort = level; else ordinaryEffort = level; },
			},
		} as never);
		makeController(false).handleSettingChange("defaultThinkingLevel", "high");
		makeController(true).handleSettingChange("defaultThinkingLevel", "high");
		expect(ordinaryEffort).toBe("high");
		expect(lockedEffort).toBe("low");
	});

	it("freezes settings, while an ordinary session really changes them", () => {
		const ordinary = Settings.isolated();
		cfgTaskMaxConcurrency.set(ordinary, 3);
		expect(cfgTaskMaxConcurrency.get(ordinary)).toBe(3);
		ordinary.overrideModelRolesWhole({ default: "openai/gpt-4o-mini" });
		expect(ordinary.getModelRole("default")).toBe("openai/gpt-4o-mini");
		const governed = Settings.isolated();
		const snapshot = governed.snapshotGoverned();
		governed.freezeGoverned(snapshot);
		expect(() => cfgTaskMaxConcurrency.set(governed, 3)).toThrow(SettingsFrozenError);
		expect(() => governed.overrideModelRolesWhole({ default: "openai/gpt-4o-mini" })).toThrow(SettingsFrozenError);
		expect(cfgTaskMaxConcurrency.get(governed)).toBe(32);
	});

	it("refuses a frozen settings mirror clone before forwarding it", async () => {
		const source = Settings.isolated();
		let clones = 0;
		const mirrorSource = {
			write: () => source.mirrorState(),
			refresh: async () => source.mirrorState(),
			cloneForCwd: async () => { clones++; return Settings.isolated(); },
		};
		const ordinary = Settings.mirror(mirrorSource, source.mirrorState());
		await ordinary.cloneForCwd("/tmp");
		expect(clones).toBe(1);
		const governed = Settings.mirror(mirrorSource, source.mirrorState());
		governed.freezeGoverned(governed.snapshotGoverned());
		await expect(governed.cloneForCwd("/tmp")).rejects.toBeInstanceOf(SettingsFrozenError);
		expect(clones).toBe(1);
	});

	it("refuses frozen mirror writes before forwarding and keeps ordinary writes working", () => {
		const source = Settings.isolated();
		let writes = 0;
		const mirrorSource = {
			write: () => { writes++; return source.mirrorState(); },
			refresh: async () => source.mirrorState(),
			cloneForCwd: async () => Settings.isolated(),
		};
		const ordinary = Settings.mirror(mirrorSource, source.mirrorState());
		cfgTaskMaxConcurrency.set(ordinary, 3);
		expect(writes).toBe(1);
		const governed = Settings.mirror(mirrorSource, source.mirrorState());
		governed.freezeGoverned(governed.snapshotGoverned());
		for (const attempt of [
			() => cfgTaskMaxConcurrency.set(governed, 3),
			() => governed.unsetGlobalValue(cfgTaskMaxConcurrency),
			() => governed.clearOverrideValue(cfgTaskMaxConcurrency),
			() => governed.pinDefaultValue(cfgTaskMaxConcurrency),
			() => governed.writeMember(cfgEnabledModels, "openai/gpt-4o", { member: true }),
			() => governed.writeEntry(cfgModelRoles, "default", "openai/gpt-4o"),
			() => governed.setModelRole("default", "openai/gpt-4o"),
			() => governed.setProjectModelRole("default", "openai/gpt-4o"),
			() => governed.clearProjectModelRole("default"),
			() => governed.overrideModelRoles({ default: "openai/gpt-4o" }),
			() => governed.overrideModelRolesWhole({ default: "openai/gpt-4o" }),
		]) expect(attempt).toThrow(SettingsFrozenError);
		expect(writes).toBe(1);
	});

	it("ignores disk settings drift while an ordinary settings instance reloads it", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-settings-"));
		const agentDir = path.join(dir, "agent");
		fs.mkdirSync(agentDir);
		const config = path.join(agentDir, "config.yml");
		fs.writeFileSync(config, "modelRoles:\n  default: openai/gpt-4o-mini\ntask:\n  maxConcurrency: 2\n");
		try {
			const ordinary = await Settings.loadIsolated({ cwd: dir, agentDir });
			const governed = await Settings.loadIsolated({ cwd: dir, agentDir });
			governed.freezeGoverned(governed.snapshotGoverned());
			fs.writeFileSync(config, "modelRoles:\n  default: openai/gpt-5.2\ntask:\n  maxConcurrency: 5\n");
			await ordinary.reloadFromDisk();
			await governed.reloadFromDisk();
			expect(ordinary.getModelRole("default")).toBe("openai/gpt-5.2");
			expect(cfgTaskMaxConcurrency.get(ordinary)).toBe(5);
			expect(governed.getModelRole("default")).toBe("openai/gpt-4o-mini");
			expect(cfgTaskMaxConcurrency.get(governed)).toBe(2);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects role wildcard and missing children before session creation", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-root-"));
		try {
			const agents = path.join(dir, ".omp", "agents");
			fs.mkdirSync(agents, { recursive: true });
			const role = (spawns: string) => `---\nname: native-manager\ndescription: test\ntoolScope: exact\ntools: [read, task]\nspawns: ${spawns}\nmodel: openai/gpt-4o-mini:high\n---\nPrompt`;
			const file = path.join(agents, "native-manager.md");
			const options = { cwd: dir } as Parameters<typeof applyNativeRootAgent>[1];
			const settings = Settings.isolated({
				"prewalk.enabled": true,
				"prewalk.into": "@smol",
				modelRoles: { smol: "openai/gpt-4o-mini:low" },
			});
			fs.writeFileSync(file, role('"*"'));
			await expect(applyNativeRootAgent(parseArgs(["--agent", "native-manager"]), options, settings)).rejects.toThrow(/wildcard/);
			fs.writeFileSync(file, role("[missing-child]"));
			await expect(applyNativeRootAgent(parseArgs(["--agent", "native-manager"]), options, settings)).rejects.toThrow(/not a discovered agent/);
			fs.writeFileSync(file, role("[native-worker]"));
			fs.writeFileSync(path.join(agents, "native-worker.md"),
				"---\nname: native-worker\ndescription: test\ntoolScope: exact\ntools: [read]\nmodel: openai/gpt-4o-mini:high\n---\nworker");
			const workerFile = path.join(agents, "native-worker.md");
			fs.writeFileSync(workerFile,
				"---\nname: native-worker\ndescription: test\ntoolScope: exact\ntools: [read]\nmodel: openai/gpt-4o-mini\n---\nworker");
			await expect(applyNativeRootAgent(parseArgs(["--agent", "native-manager"]), options, settings)).rejects.toThrow(/explicit thinking suffix/);
			fs.writeFileSync(workerFile,
				"---\nname: native-worker\ndescription: test\ntoolScope: exact\ntools: [read]\nmodel: openai/gpt-4o-mini:high\nthinking: low\n---\nworker");
			await expect(applyNativeRootAgent(parseArgs(["--agent", "native-manager"]), options, settings)).rejects.toThrow(/thinking/);
			fs.writeFileSync(workerFile,
				"---\nname: native-worker\ndescription: test\ntoolScope: exact\ntools: [read]\nmodel: openai/gpt-4o-mini:high\n---\nworker");
			// A generic startup resolution made before role admission must not survive.
			options.prewalk = {} as NonNullable<typeof options.prewalk>;
			options.deferredPrewalk = { target: "@smol", patterns: ["openai/stale:high"] };
			const admitted = await applyNativeRootAgent(parseArgs(["--agent", "native-manager"]), options, settings);
			expect(admitted?.agents.map(agent => agent.name).sort()).toEqual(["native-manager", "native-worker"]);
			expect(options.lockSessionState).toBe(true);
			expect(options.toolScope?.names).toContain("read");
			expect(options.prewalk).toBeUndefined();
			expect(options.deferredPrewalk).toEqual({ target: "@smol", patterns: ["openai/gpt-4o-mini:low"] });
			settings.setModelRole("smol", "openai/changed:high");
			expect(() => settings.freezeGoverned(admitted!.settingsSnapshot)).toThrow(/changed while the native root was launching/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps pinned role definitions despite on-disk changes", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pinned-role-"));
		const agents = path.join(dir, ".omp", "agents");
		fs.mkdirSync(agents, { recursive: true });
		const file = path.join(agents, "native-worker.md");
		fs.writeFileSync(file, "---\nname: native-worker\ndescription: test\ntoolScope: exact\ntools: [read]\n---\noriginal");
		const original = (await discoverAgents(dir)).agents.find(agent => agent.name === "native-worker")!;
		const unpin = pinGovernedAgents([original]);
		try {
			fs.writeFileSync(file, "---\nname: native-worker\ndescription: changed\ntools: [write]\n---\nchanged");
			const pinned = (await discoverAgents(dir)).agents.find(agent => agent.name === "native-worker")!;
			expect(pinned.toolScope).toBe("exact");
			expect(pinned.tools).toEqual(["read"]);
			expect(pinned.systemPrompt).toBe("original");
		} finally {
			unpin();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("locks public session transitions and effort; ordinary session changes effort", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-session-"));
		const model = getBundledModel("openai", "gpt-4o-mini");
		const auth = await discoverAuthStorage(dir);
		auth.keys.setRuntime("openai", "test-key");
		const registry = new ModelRegistry(auth);
		const otherModel = getBundledModel("openai", "gpt-5.2")!;
		const base = {
			cwd: dir, agentDir: dir, modelRegistry: registry, model, sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(), disableExtensionDiscovery: true, skills: [], contextFiles: [],
			promptTemplates: [], slashCommands: [], enableLsp: false, rules: [],
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		};
		const ordinary = (await createAgentSession(base)).session;
		const locked = (await createAgentSession({ ...base, sessionManager: SessionManager.inMemory(), settings: Settings.isolated(), lockSessionState: true })).session;
		const childSettings = Settings.isolated();
		const child = (await createAgentSession({ ...base, sessionManager: SessionManager.inMemory(), settings: childSettings })).session;
		childSettings.freezeGoverned(childSettings.snapshotGoverned());
		try {
			ordinary.setThinkingLevel("auto");
			await expect(child.applyAgentModelChange({ effort: "auto" })).rejects.toThrow(/locked/);
			expect(() => child.setThinkingLevel("auto")).toThrow(/locked/);
			expect(() => child.setServiceTierFamily("openai", "priority")).toThrow(/locked/);
			expect(ordinary.configuredThinkingLevel()).toBe("auto");
			await ordinary.setModelTemporary(otherModel);
			expect(ordinary.model?.id).toBe(otherModel.id);
			ordinary.setServiceTierFamily("openai", "priority");
			expect(ordinary.serviceTierByFamily).toMatchObject({ openai: "priority" });
			ordinary.setScopedModels([{ model: otherModel }]);
			expect(ordinary.scopedModels.map(entry => entry.model.id)).toEqual([otherModel.id]);
			const ordinaryId = ordinary.sessionId;
			await ordinary.newSession();
			expect(ordinary.sessionId).not.toBe(ordinaryId);
			const lockedId = locked.sessionId;
			const lockedModel = locked.model;
			const lockedEffort = locked.configuredThinkingLevel();
			const lockedTier = locked.serviceTierByFamily;
			expect(() => locked.setThinkingLevel("auto")).toThrow(/locked/);
			expect(() => locked.cycleModel()).toThrow(/locked/);
			expect(() => locked.setScopedModels([{ model: otherModel }])).toThrow(/locked/);
			expect(locked.scopedModels).toHaveLength(0);
			expect(() => locked.setFastMode(true)).toThrow(/locked/);
			expect(() => locked.toggleFastMode()).toThrow(/locked/);
			expect(() => locked.setUltrafastMode(true)).toThrow(/locked/);
			expect(() => locked.setSlowMode(true)).toThrow(/locked/);
			expect(() => locked.cycleThinkingLevel()).toThrow(/locked/);
			expect(() => locked.cycleRoleModels(["default"])).toThrow(/locked/);
			expect(() => locked.applyRoleModel({} as never)).toThrow(/locked/);
			await expect(locked.newSession()).rejects.toThrow(/locked/);
			expect(() => locked.setServiceTierFamily("openai", "priority")).toThrow(/locked/);
			await expect(locked.setModelTemporary(model!)).rejects.toThrow(/locked/);
			await expect(locked.setModel(otherModel)).rejects.toThrow(/locked/);
			await expect(locked.applyAgentModelChange({ effort: "auto" })).rejects.toThrow(/locked/);
			await expect(locked.fork()).rejects.toThrow(/locked/);
			await expect(locked.moveSession(dir)).rejects.toThrow(/locked/);
			await expect(locked.switchSession("/nonexistent")).rejects.toThrow(/locked/);
			await expect(locked.branch("missing")).rejects.toThrow(/locked/);
			await expect(locked.navigateTree("missing")).rejects.toThrow(/locked/);
			await expect(locked.branchFromBtw("question", {} as never, "missing", lockedId)).rejects.toThrow(/locked/);
			expect(locked.sessionId).toBe(lockedId);
			expect(locked.model).toBe(lockedModel);
			expect(locked.configuredThinkingLevel()).toBe(lockedEffort);
			expect(locked.serviceTierByFamily).toEqual(lockedTier);
		} finally {
			await ordinary.dispose();
			await locked.dispose();
			await child.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
