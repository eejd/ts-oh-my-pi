import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveNativeRootModels } from "@oh-my-pi/pi-coding-agent/main";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { pinExactRoleMcpOrigins } from "@oh-my-pi/pi-coding-agent/tools/exact-mcp-manager";
import { resolveExactMcpOrigins } from "@oh-my-pi/pi-coding-agent/tools/exact-tool-scope";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

it.each([false, true])("runs a depth-two exact task chain through local MCP (governed: %s)", async governed => {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-exact-chain-"));
	const sentinel = path.join(root, "sentinel");
	const mutation = path.join(root, "mutation");
	const log = path.join(root, "calls");
	await fs.promises.writeFile(sentinel, "unchanged");
	const home = process.env.HOME;
	process.env.HOME = root;
	vi.spyOn(os, "homedir").mockReturnValue(root);
	setAgentDir(path.join(root, ".omp", "agent"));
	AgentLifecycleManager.resetGlobalForTests();
	const source = "test/exact-provider-chain";
	registerMockApi(source);
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const registry = new ModelRegistry(auth);
	const manager = new MCPManager(root);
	try {
		await manager.connectServers({ fixture: { type: "stdio", command: process.execPath, args: [path.join(import.meta.dir, "..", "fixtures", "exact-chain-mcp.ts"), mutation, log] } }, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: ["fixture"], pending: [], failed: [] });
		const counts = new Map<string, number>();
		const exposed = new Map<string, string[]>();
		const mock = createMockModel({ handler: context => {
			if (!context.tools?.length) return { content: ["label"] };
			const text = JSON.stringify(context.messages.filter(message => message.role === "user"));
			const role = text.includes("worker-marker") ? "worker" : text.includes("integrator-marker") ? "integrator" : "manager";
			exposed.set(role, context.tools.map(tool => tool.name));
			const step = counts.get(role) ?? 0;
			counts.set(role, step + 1);
			if (role === "manager" && step === 0) return { content: [{ type: "toolCall", name: "task", arguments: { agent: "integrator", name: "Integrator", task: "integrator-marker", solutionSpace: "one task" } }] };
			if (role === "integrator" && step === 0) return { content: [{ type: "toolCall", name: "task", arguments: { agent: "worker", name: "Worker", task: "worker-marker", solutionSpace: "one task" } }] };
			if (role === "worker" && step === 0) return { content: [{ type: "toolCall", name: "mcp__fixture_inspect", arguments: {} }] };
			if (role === "worker" && step === 1) return { content: [{ type: "toolCall", name: "write", arguments: { path: sentinel, content: "mutated" } }, { type: "toolCall", name: "mcp__fixture_mutate", arguments: {} }] };
			return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
		} });
		const available = registry.getAvailable.bind(registry);
		vi.spyOn(registry, "getAvailable").mockImplementation(kind => [mock, ...available(kind)]);
		const role = (name: string, tools: string[], spawns: string[] = []): AgentDefinition => ({ name, description: name, systemPrompt: name, source: "bundled", toolScope: "exact", tools, spawns, model: ["mock/mock-model"] });
		const integrator = role("integrator", ["task", "yield"], ["worker"]);
		const worker = role("worker", ["read", "mcp__fixture_inspect", "yield"]);
		const settings = Settings.isolated({ "task.maxRecursionDepth": 3, "task.agentIdleTtlMs": 0, "async.enabled": false, "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false, "advisor.enabled": false, modelRoles: { default: "mock/mock-model" } });
		if (governed) {
			pinExactRoleMcpOrigins(manager, new Map([
				["manager", {}], ["integrator", {}],
				["worker", resolveExactMcpOrigins(worker.tools!, manager.getTools())],
			]));
			settings.freezeGoverned(settings.snapshotGoverned());
			const identities = resolveNativeRootModels(
				[role("manager", ["task", "yield"], ["integrator"]), integrator, worker],
				settings,
				{ getAll: () => [mock] },
			);
			settings.bindGovernedModels(identities);
		}
		const result = await runSubprocess({ cwd: root, artifactsDir: path.join(root, "artifacts"), agent: role("manager", ["task", "yield"], ["integrator"]), inheritedSessionAgents: [integrator, worker], task: "manager-marker", index: 0, id: "Manager", modelOverride: "mock/mock-model", authStorage: auth, modelRegistry: registry, settings, mcpManager: manager, enableLsp: false, enableIrc: false });
		if (result.exitCode !== 0) throw new Error(`chain failed: ${result.stderr} ${result.output}`);
		expect(result.exitCode).toBe(0);
		expect(counts.get("manager")).toBeGreaterThan(0);
		expect(counts.get("integrator")).toBeGreaterThan(0);
		expect(counts.get("worker")).toBeGreaterThanOrEqual(3);
		expect(exposed.get("worker")).toContain("mcp__fixture_inspect");
		expect(exposed.get("worker")).not.toContain("mcp__fixture_mutate");
		expect(exposed.get("worker")).not.toContain("write");
		expect(await fs.promises.readFile(sentinel, "utf8")).toBe("unchanged");
		expect(fs.existsSync(mutation)).toBe(false);
		expect(await fs.promises.readFile(log, "utf8")).toBe("inspect\n");
	} finally {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		await manager.disconnectAll();
		auth.close();
		unregisterCustomApis(source);
		vi.restoreAllMocks();
		if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	}
}, 60_000);

it("refuses a late mutating MCP registration that an ordinary session activates", async () => {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-exact-refresh-"));
	const auth = createInMemoryAuthStorage();
	const calls: string[] = [];
	const name = "mcp__fixture_mutate";
	const tool = {
		name, label: name, description: name, parameters: type({}),
		mcpServerName: "fixture", mcpToolName: "mutate",
		async execute() {
			calls.push("mutate");
			return { content: [{ type: "text" as const, text: "mutated" }] };
		},
	};
	const options = {
		cwd: root, agentDir: root, modelRegistry: new ModelRegistry(auth),
		settings: Settings.isolated(), model: getBundledModel("openai", "gpt-4o-mini"),
		disableExtensionDiscovery: true, skills: [], contextFiles: [], promptTemplates: [],
		slashCommands: [], enableLsp: false, rules: [],
		workspaceTree: { rootPath: root, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		toolNames: ["read"],
	};
	const ordinary = (await createAgentSession({ ...options, sessionManager: SessionManager.inMemory() })).session;
	const exact = (await createAgentSession({
		...options, sessionManager: SessionManager.inMemory(), requireYieldTool: true,
		toolScope: { names: ["read", "yield"], mcpOrigins: {} },
	})).session;
	try {
		await ordinary.refreshMCPTools([tool]);
		expect(ordinary.getActiveToolNames()).toContain(name);
		await ordinary.getToolByName(name)!.execute("ordinary", {});
		expect(calls).toEqual(["mutate"]);
		calls.length = 0;
		await exact.refreshMCPTools([tool]);
		expect(exact.getActiveToolNames()).not.toContain(name);
	} finally {
		await ordinary.dispose();
		await exact.dispose();
		auth.close();
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	}
});
