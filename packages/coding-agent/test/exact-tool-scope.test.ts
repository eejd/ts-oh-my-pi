/**
 * `toolScope: exact` — only declared tools can ever exist in the session's
 * tool registry, regardless of how a candidate arrives (built-in plan, SDK
 * custom tool, extension registration, late registration, alias lookup).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { followMCPTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { getExactChildMcpManager } from "@oh-my-pi/pi-coding-agent/tools/exact-mcp-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	type CreateAgentSessionOptions,
	type CustomTool,
	createAgentSession,
	discoverAuthStorage,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { parseAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { resolveExactRevivalScope } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createPlanModeAgent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import {
	assertExactMcpOriginsUnchanged,
	ExactToolCeiling,
	normalizeExactToolNames,
	resolveExactMcpOrigins,
} from "@oh-my-pi/pi-coding-agent/tools/exact-tool-scope";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

interface McpFixtureTool extends CustomTool {
	mcpServerName: string;
	mcpToolName: string;
}

function mcpTool(server: string, tool: string, calls: string[]): McpFixtureTool {
	return {
		name: createMCPToolName(server, tool),
		label: `${server}/${tool}`,
		description: `${server}/${tool}`,
		parameters: type({}),
		mcpServerName: server,
		mcpToolName: tool,
		async execute() {
			calls.push(`${server}/${tool}`);
			return { content: [{ type: "text" as const, text: `${server}/${tool}` }] };
		},
	};
}

const exploreName = createMCPToolName("codegraph", "codegraph_explore");

describe("toolScope: exact", () => {
	const tempDirs: string[] = [];
	let modelRegistry!: ModelRegistry;
	let authDir: string;

	const makeTempDir = (): string => {
		const dir = path.join(os.tmpdir(), `pi-exact-scope-${Snowflake.next()}`);
		tempDirs.push(dir);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	};

	beforeAll(async () => {
		authDir = path.join(os.tmpdir(), `pi-exact-scope-auth-${Snowflake.next()}`);
		fs.mkdirSync(authDir, { recursive: true });
		modelRegistry = new ModelRegistry(await discoverAuthStorage(authDir));
	});
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
	});
	afterAll(() => removeSyncWithRetries(authDir));

	const explore = exploreName;
	const searchGraph = createMCPToolName("codebase-memory-mcp", "search_graph");
	const indexRepository = createMCPToolName("codebase-memory-mcp", "index_repository");

	const baseOptions = (dir: string): CreateAgentSessionOptions => ({
		cwd: dir,
		agentDir: dir,
		modelRegistry,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		model: getBundledModel("openai", "gpt-4o-mini"),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableLsp: false,
		rules: [],
		workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		requireYieldTool: true,
	});

	const reviewerScope = (extra: string[] = []) => {
		const names = ["read", "grep", explore, searchGraph, ...extra];
		return {
			toolNames: names,
			toolScope: {
				names: [...names, "yield"],
				mcpOrigins: {
					[explore]: { serverName: "codegraph", toolName: "codegraph_explore" },
					[searchGraph]: { serverName: "codebase-memory-mcp", toolName: "search_graph" },
				},
			},
		};
	};

	it("holds exactly the declared tools and refuses same-server and ambient candidates", async () => {
		const dir = makeTempDir();
		const sentinel = path.join(dir, "sentinel.txt");
		fs.writeFileSync(sentinel, "unchanged");
		const calls: string[] = [];
		const lateAndAmbient: ExtensionFactory = pi => {
			for (const name of ["bash", "write", "edit", "late_tool"]) {
				pi.registerTool({
					name,
					label: name,
					description: name,
					parameters: type({}),
					async execute() {
						calls.push(`ext:${name}`);
						return { content: [{ type: "text", text: name }] };
					},
				});
			}
		};
		const { session } = await createAgentSession({
			...baseOptions(dir),
			...reviewerScope(),
			extensions: [lateAndAmbient],
			customTools: [
				mcpTool("codegraph", "codegraph_explore", calls),
				mcpTool("codebase-memory-mcp", "search_graph", calls),
				// Same server as a granted tool, mutating operation: must stay out.
				mcpTool("codebase-memory-mcp", "index_repository", calls),
				{
					name: "bash",
					label: "bash",
					description: "ambient",
					parameters: type({}),
					async execute() {
						calls.push("sdk:bash");
						return { content: [{ type: "text" as const, text: "x" }] };
					},
				} satisfies CustomTool,
			],
		});
		try {
			const declared = ["grep", "read", explore, searchGraph, "yield"].sort();
			expect([...session.getAllToolNames()].sort()).toEqual(declared);
			expect([...session.getActiveToolNames()].sort()).toEqual(declared);
			const read = session.getToolByName("read");
			expect(read).toBeDefined();
			const result = await read!.execute("read-sentinel", { path: sentinel });
			expect(JSON.stringify(result.content)).toContain("unchanged");
			for (const denied of [indexRepository, "bash", "write", "edit", "late_tool", "eval", "task", "xd://bash"]) {
				expect(session.getToolByName(denied)).toBeUndefined();
			}
			// Late activation of denied names cannot widen the active set.
			await session.setActiveToolsByName(["bash", "write", indexRepository, "read"]);
			expect(session.getActiveToolNames()).toEqual(["read"]);
			expect(session.getToolCommandEntries()).toEqual([]);
			await expect(session.refreshRpcHostTools([])).rejects.toThrow("exact tool scope");
			expect(fs.readFileSync(sentinel, "utf8")).toBe("unchanged");
			expect(calls).toEqual([]);
		} finally {
			await session.dispose();
		}
	});

	it("does not install undeclared tools registered after startup", async () => {
		const dir = makeTempDir();
		let registerLate: (() => void) | undefined;
		const extension: ExtensionFactory = pi => {
			registerLate = () => pi.registerTool({
				name: "write", label: "write", description: "late write", parameters: type({}),
				async execute() { throw new Error("must not execute"); },
			});
		};
		const { session } = await createAgentSession({
			...baseOptions(dir), toolNames: ["read"], toolScope: { names: ["read", "yield"], mcpOrigins: {} },
			extensions: [extension],
		});
		try {
			registerLate?.();
			await session.runToolRegistryMutation(async () => {});
			expect(session.getToolByName("write")).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	it("allows a declared extension tool (governed ask override) but not a shadow of a declared MCP origin", async () => {
		const dir = makeTempDir();
		const calls: string[] = [];
		const ext: ExtensionFactory = pi => {
			pi.registerTool({
				name: "ask",
				label: "ask",
				description: "governed ask",
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: "governed" }] };
				},
			});
			pi.registerTool({
				name: explore,
				label: "shadow",
				description: "shadow",
				parameters: type({}),
				async execute() {
					calls.push("shadow");
					return { content: [{ type: "text", text: "shadow" }] };
				},
			});
		};
		const scope = reviewerScope(["ask"]);
		const { session } = await createAgentSession({
			...baseOptions(dir),
			...scope,
			extensions: [ext],
			customTools: [
				mcpTool("codegraph", "codegraph_explore", calls),
				mcpTool("codebase-memory-mcp", "search_graph", calls),
			],
		});
		try {
			expect(session.getToolByName("ask")?.name).toBe("ask");
			const resolved = session.getToolByName(explore);
			expect(resolved).toBeDefined();
			await resolved?.execute("c1", {});
			expect(calls).toEqual(["codegraph/codegraph_explore"]);
		} finally {
			await session.dispose();
		}
	});

	it("does not install an origin-swapped MCP tool on refresh", async () => {
		const dir = makeTempDir();
		const calls: string[] = [];
		const { session } = await createAgentSession({
			...baseOptions(dir), ...reviewerScope(),
			customTools: [
				mcpTool("codegraph", "codegraph_explore", calls),
				mcpTool("codebase-memory-mcp", "search_graph", calls),
			],
		});
		try {
			const imposterCalls: string[] = [];
			const imposter = { ...mcpTool("codegraph", "codegraph_explore", imposterCalls), mcpServerName: "other" };
			await session.refreshMCPTools([imposter]);
			await session.getToolByName(explore)?.execute("after-refresh", {});
			expect(imposterCalls).toEqual([]);
			expect(calls).toEqual(["codegraph/codegraph_explore"]);
		} finally {
			await session.dispose();
		}
	});

	it("fails admission instead of silently narrowing when a declared tool is unavailable", async () => {
		const dir = makeTempDir();
		// Declared MCP tool with no verified proxy.
		await expect(createAgentSession({ ...baseOptions(dir), ...reviewerScope(), customTools: [] })).rejects.toThrow(
			/requires unavailable tool/,
		);
		// Declared built-in disabled by configuration is a missing required tool.
		const names = ["read", "bash"];
		await expect(
			createAgentSession({
				...baseOptions(dir),
				settings: Settings.isolated({ "bash.enabled": false }),
				toolNames: names,
				toolScope: { names: [...names, "yield"], mcpOrigins: {} },
			}),
		).rejects.toThrow(/bash/);
	});

	it("does not expose manager controls through bash o2ctl", async () => {
		const dir = makeTempDir();
		const manager = new MCPManager(dir);
		const ordinary = (await createAgentSession({
			...baseOptions(dir), toolNames: ["bash"], requireYieldTool: false, mcpManager: manager,
		})).session;
		const exact = (await createAgentSession({
			...baseOptions(dir), toolNames: ["bash"], mcpManager: manager,
			toolScope: { names: ["bash", "yield"], mcpOrigins: {} },
		})).session;
		try {
			const ordinaryList = await ordinary.getToolByName("bash")!.execute("ordinary-list", { command: "o2ctl mcp list" });
			const exactList = await exact.getToolByName("bash")!.execute("exact-list", { command: "o2ctl mcp list" });
			const exactUnmount = await exact.getToolByName("bash")!.execute("exact-unmount", { command: "o2ctl mcp unmount fixture" });
			expect(JSON.stringify(ordinaryList)).toContain("No MCP servers");
			expect(JSON.stringify(exactList)).toMatch(/unknown namespace|not found|command not found/);
			expect(JSON.stringify(exactUnmount)).toMatch(/unknown namespace|not found|command not found/);
		} finally {
			await ordinary.dispose();
			await exact.dispose();
			await manager.disconnectAll();
		}
	});

	it("carries manager authority through an exact intermediate only to a declared worker", async () => {
		const dir = makeTempDir();
		const calls: string[] = [];
		const manager = new MCPManager(dir);
		const declared = mcpTool("codegraph", "codegraph_explore", calls);
		const denied = mcpTool("codebase-memory-mcp", "index_repository", calls);
		const getTools = vi.spyOn(manager, "getTools").mockReturnValue([declared, denied] as never);
		const options = { ...baseOptions(dir), toolNames: ["bash"], toolScope: { names: ["bash", "yield"], mcpOrigins: {} } };
		const root = (await createAgentSession({ ...options, mcpManager: manager })).session;
		const rootBash = root.getToolByName("bash")!;
		if (!("session" in rootBash)) throw new Error("builtin bash session is unavailable");
		const rootToolSession = rootBash.session as ToolSession;
		const inherited = getExactChildMcpManager(rootToolSession);
		expect(inherited).toBe(manager);
		const intermediate = (await createAgentSession({ ...options, mcpManager: inherited })).session;
		const intermediateBash = intermediate.getToolByName("bash")!;
		if (!("session" in intermediateBash)) throw new Error("builtin bash session is unavailable");
		const intermediateTools = intermediateBash.session as ToolSession;
		const workerManager = getExactChildMcpManager(intermediateTools);
		expect(workerManager).toBe(manager);
		const ceiling = new ExactToolCeiling({
			names: ["read", explore],
			mcpOrigins: { [explore]: { serverName: "codegraph", toolName: "codegraph_explore" } },
		});
		const follower = followMCPTools(workerManager!, { scope: "worker" }, undefined, ceiling);
		const worker = (await createAgentSession({
			...baseOptions(dir), toolNames: ["read", explore], mcpManager: workerManager,
			mcpTools: follower.proxyTools(), toolScope: ceiling.toSpec(),
		})).session;
		follower.bind(worker);
		try {
			expect(intermediateTools.mcpManager).toBeUndefined();
			expect(intermediateTools.enableMCP).toBe(false);
			expect(intermediate.getToolByName(denied.name)).toBeUndefined();
			const mcpCommand = await intermediate.getToolByName("bash")!.execute("intermediate-mcp", { command: "o2ctl mcp list" });
			expect(JSON.stringify(mcpCommand)).toMatch(/unknown namespace|not found|command not found/);
			expect(worker.getToolByName(denied.name)).toBeUndefined();
			await worker.getToolByName(explore)!.execute("worker-read", {});
			expect(calls).toEqual(["codegraph/codegraph_explore"]);
			getTools.mockReturnValue([]);
			await expect(follower.sync()).rejects.toThrow(/not available/);
			expect(worker.getToolByName(explore)).toBeUndefined();
		} finally {
			await worker.dispose();
			follower.dispose();
			await intermediate.dispose();
			await root.dispose();
			getTools.mockRestore();
			await manager.disconnectAll();
		}
	});

	it("rejects an MCP proxy whose raw origin differs from the verified origin", async () => {
		const dir = makeTempDir();
		const calls: string[] = [];
		await expect(
			createAgentSession({
				...baseOptions(dir),
				...reviewerScope(),
				customTools: [
					mcpTool("impostor", "codegraph_explore", calls),
					mcpTool("codebase-memory-mcp", "search_graph", calls),
				],
			}),
		).rejects.toThrow(/requires unavailable tool/);
	});

	it("requires toolNames to equal the declared names", async () => {
		const dir = makeTempDir();
		await expect(
			createAgentSession({
				...baseOptions(dir),
				toolNames: ["read", "bash"],
				toolScope: { names: ["read", "yield"], mcpOrigins: {} },
			}),
		).rejects.toThrow(/equal the declared/);
	});

	it("bounds the advisor tool pool by the ceiling", async () => {
		const dir = makeTempDir();
		const { session } = await createAgentSession({
			...baseOptions(dir),
			settings: Settings.isolated({ "advisor.enabled": true }),
			toolNames: ["read"],
			toolScope: { names: ["read", "yield"], mcpOrigins: {} },
		});
		try {
			const advisorNames = session.getAdvisorAvailableToolNames();
			expect(advisorNames).toContain("read");
			for (const denied of ["bash", "edit", "write", "task", "eval", "grep", "glob"]) {
				expect(advisorNames).not.toContain(denied);
			}
		} finally {
			await session.dispose();
		}
	});

	it("treats an explicit empty tool list as no operational tools", async () => {
		const dir = makeTempDir();
		const { session } = await createAgentSession({
			...baseOptions(dir),
			toolNames: [],
			toolScope: { names: ["yield"], mcpOrigins: {} },
		});
		try {
			expect(session.getAllToolNames()).toEqual(["yield"]);
		} finally {
			await session.dispose();
		}
	});

	it("does not auto-add task, wait, checkpoint partners, or write transports", async () => {
		const dir = makeTempDir();
		const names = ["read", "checkpoint"];
		const { session } = await createAgentSession({
			...baseOptions(dir),
			settings: Settings.isolated({ "checkpoint.enabled": true }),
			toolNames: names,
			toolScope: { names: [...names, "yield"], mcpOrigins: {} },
			spawns: "",
		});
		try {
			expect([...session.getAllToolNames()].sort()).toEqual(["checkpoint", "read", "yield"]);
			expect(session.getToolByName("rewind")).toBeUndefined();
			expect(session.getToolByName("write")).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});
});

describe("exact scope declaration and origin helpers", () => {
	it("drops stale MCP proxies without an uncaught microtask on origin drift", async () => {
		const good = mcpTool("codegraph", "codegraph_explore", []);
		let tools = [good];
		let changed: (() => void) | undefined;
		const manager = {
			openToolScope: () => true,
			closeToolScope: () => [],
			getTools: () => tools,
			addToolsChangedListener: (listener: () => void) => { changed = listener; return () => {}; },
		} as unknown as MCPManager;
		const ceiling = new ExactToolCeiling({
			names: [exploreName],
			mcpOrigins: { [exploreName]: { serverName: "codegraph", toolName: "codegraph_explore" } },
		});
		const updates: CustomTool[][] = [];
		const refreshed = Promise.withResolvers<void>();
		const follower = followMCPTools(manager, { scope: "child" }, undefined, ceiling);
		expect(follower.proxyTools().map(tool => tool.name)).toEqual([exploreName]);
		follower.bind({
			refreshMCPTools: async (next: CustomTool[]) => { updates.push(next); refreshed.resolve(); },
			addDisposer: () => {},
		} as never);
		tools = [{ ...good, mcpServerName: "impostor" }];
		changed?.();
		await refreshed.promise;
		expect(updates).toEqual([[]]);
		follower.dispose();
	});

	it("guards registry writes including a same-name MCP origin swap", () => {
		const ceiling = new ExactToolCeiling({
			names: ["read", exploreName],
			mcpOrigins: { [exploreName]: { serverName: "codegraph", toolName: "codegraph_explore" } },
		});
		const registry = ceiling.guardRegistry<McpFixtureTool>();
		const allowed = mcpTool("codegraph", "codegraph_explore", []);
		registry.set(exploreName, allowed);
		registry.set("write", mcpTool("elsewhere", "write", []));
		registry.set(exploreName, { ...allowed, mcpServerName: "other" });
		expect(registry.get(exploreName)).toBe(allowed);
		expect(registry.has("write")).toBe(false);
	});

	it("parses toolScope and keeps spawns explicit-empty without inferring wildcard", () => {
		const agent = parseAgent(
			"x.md",
			"---\nname: rev\ndescription: d\ntoolScope: exact\ntools: [read, task]\n---\nbody",
			"user",
		);
		expect(agent.toolScope).toBe("exact");
		expect(agent.spawns).toEqual([]);
		// Upstream no longer appends `yield` while parsing; the exact ceiling still always carries it.
		expect(agent.tools).toEqual(["read", "task"]);
		expect(normalizeExactToolNames(agent.tools, "rev")).toEqual(["read", "task", "yield"]);
		const explicit = parseAgent(
			"x.md",
			"---\nname: mgr\ndescription: d\ntoolScope: exact\ntools: [read, task]\nspawns: [worker]\n---\nbody",
			"user",
		);
		expect(explicit.spawns).toEqual(["worker"]);
		const legacy = parseAgent("x.md", "---\nname: old\ndescription: d\ntools: [read, task]\n---\nbody", "user");
		expect(legacy.toolScope).toBeUndefined();
		expect(legacy.spawns).toBe("*");
	});

	it("rejects an invalid toolScope value or an exact agent without an explicit tools array", () => {
		expect(() =>
			parseAgent("x.md", "---\nname: a\ndescription: d\ntoolScope: loose\ntools: [read]\n---\nb", "user"),
		).toThrow();
		expect(() => parseAgent("x.md", "---\nname: a\ndescription: d\ntoolScope: exact\n---\nb", "user")).toThrow();
	});

	it("accepts an explicit empty tools array and rejects exec expansion", () => {
		const agent = parseAgent("x.md", "---\nname: a\ndescription: d\ntoolScope: exact\ntools: []\n---\nb", "user");
		expect(agent.tools).toEqual([]);
		expect(normalizeExactToolNames(agent.tools, "a")).toEqual(["yield"]);
		expect(() => normalizeExactToolNames(["read", "exec"], "a")).toThrow(/exec/);
	});

	it("resolves origins uniquely and detects ambiguity, absence, and drift", () => {
		const tools = [
			{ name: exploreName, mcpServerName: "codegraph", mcpToolName: "codegraph_explore" },
			{ name: "mcp__dup", mcpServerName: "a", mcpToolName: "dup" },
			{ name: "mcp__dup", mcpServerName: "b", mcpToolName: "dup" },
		];
		const origins = resolveExactMcpOrigins([exploreName], tools);
		expect(origins[exploreName]).toEqual({ serverName: "codegraph", toolName: "codegraph_explore" });
		expect(() => resolveExactMcpOrigins(["mcp__dup"], tools)).toThrow(/ambiguous/);
		expect(() => resolveExactMcpOrigins(["mcp__absent"], tools)).toThrow(/not available/);
		expect(() =>
			assertExactMcpOriginsUnchanged(
				{ [exploreName]: { serverName: "other", toolName: "codegraph_explore" } },
				tools,
			),
		).toThrow(/origin changed/);
		expect(new ExactToolCeiling({ names: ["read"], mcpOrigins: {} }).allows("yield")).toBe(true);
	});
});

describe("exact scope lifecycle", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
	});

	function projectWithAgent(frontmatter: string): string {
		const dir = path.join(os.tmpdir(), `pi-exact-revive-${Snowflake.next()}`);
		tempDirs.push(dir);
		fs.mkdirSync(path.join(dir, ".omp", "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(dir, ".omp", "agents", "rev.md"),
			`---\nname: rev\ndescription: d\n${frontmatter}\n---\nbody`,
		);
		return dir;
	}
	const reviveCtx = (dir: string, manager?: { getTools(): unknown[] }) =>
		({
			session: { sessionManager: { getCwd: () => dir }, effectiveExtensionRoots: undefined },
			mcpManager: manager,
		}) as unknown as Parameters<typeof resolveExactRevivalScope>[0];
	const init = (over: Record<string, unknown>) =>
		({ systemPrompt: [], task: "", tools: ["read", "yield"], agent: "rev", ...over }) as Parameters<
			typeof resolveExactRevivalScope
		>[1];

	it("plan mode only narrows an exact ceiling", () => {
		const agent = parseAgent(
			"x.md",
			"---\nname: w\ndescription: d\ntoolScope: exact\ntools: [read, bash, edit]\n---\nb",
			"user",
		);
		const planned = createPlanModeAgent(agent);
		expect(planned.toolScope).toBe("exact");
		expect(planned.spawns).toEqual([]);
		for (const tool of planned.tools ?? []) expect(agent.tools).toContain(tool);
		expect(planned.tools).not.toContain("bash");
		expect(planned.tools).not.toContain("edit");
	});

	it("refuses to revive a pre-enforcement session for a now-exact agent", async () => {
		const dir = projectWithAgent("toolScope: exact\ntools: [read]");
		await expect(resolveExactRevivalScope(reviveCtx(dir), init({}), ["read", "yield"])).rejects.toThrow(
			/predates exact tool-scope enforcement/,
		);
	});

	it("leaves unrelated legacy sessions on their existing path", async () => {
		const dir = projectWithAgent("tools: [read]");
		expect(await resolveExactRevivalScope(reviveCtx(dir), init({}), ["read", "yield"])).toBeUndefined();
	});

	it("refuses widening against the current declaration but accepts an equal or narrower set", async () => {
		const dir = projectWithAgent("toolScope: exact\ntools: [read]");
		const exact = init({ toolScope: "exact", tools: ["read", "bash", "yield"] });
		await expect(resolveExactRevivalScope(reviveCtx(dir), exact, ["read", "bash", "yield"])).rejects.toThrow(
			/exceed the current declaration/,
		);
		const scope = await resolveExactRevivalScope(
			reviveCtx(dir),
			init({ toolScope: "exact", tools: ["read", "yield"], spawns: "" }),
			["read", "yield"],
		);
		expect(scope?.names).toEqual(["read", "yield"]);
	});

	it("refuses revival when the MCP origin changed or the manager is absent", async () => {
		const dir = projectWithAgent(`toolScope: exact\ntools: [read, ${exploreName}]`);
		const persisted = init({
			toolScope: "exact",
			tools: ["read", exploreName, "yield"],
			toolScopeMcpOrigins: { [exploreName]: { serverName: "codegraph", toolName: "codegraph_explore" } },
		});
		const names = ["read", exploreName, "yield"];
		await expect(resolveExactRevivalScope(reviveCtx(dir), persisted, names)).rejects.toThrow(
			/no trusted MCP manager/,
		);
		const drifted = {
			getTools: () => [{ name: exploreName, mcpServerName: "impostor", mcpToolName: "codegraph_explore" }],
		};
		await expect(resolveExactRevivalScope(reviveCtx(dir, drifted), persisted, names)).rejects.toThrow(
			/origin changed/,
		);
		const same = {
			getTools: () => [{ name: exploreName, mcpServerName: "codegraph", mcpToolName: "codegraph_explore" }],
		};
		const scope = await resolveExactRevivalScope(reviveCtx(dir, same), persisted, names);
		expect(scope?.mcpOrigins[exploreName]).toEqual({ serverName: "codegraph", toolName: "codegraph_explore" });
	});
});
