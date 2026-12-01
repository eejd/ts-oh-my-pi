/**
 * Trusted finalized-message evidence: a loop-dispatched `tool_call` extension
 * event carries the complete finalized assistant message (the whole tool batch)
 * forwarded from the agent loop; direct/non-loop execution carries none.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ToolCallEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

function makeTool(name: string): AgentTool {
	return {
		name,
		label: name,
		approval: "read",
		description: name,
		parameters: type({ "value?": "string" }),
		execute: async () => ({ content: [{ type: "text" as const, text: `${name} ok` }] }),
	};
}

describe("tool_call event assistantMessage evidence", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-tool-call-evidence-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	async function buildSession(tools: AgentTool[], captured: ToolCallEvent[], batch: AssistantMessage["content"]) {
		const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("tool_call", async event => {
					captured.push(structuredClone(event));
					return undefined;
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"evidence-recorder",
		);
		const modelRegistry = new ModelRegistry(authStorage);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const wrapped = tools.map(tool => new ExtensionToolWrapper(tool, extensionRunner));
		let turn = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: wrapped, messages: [] },
			convertToLlm,
			streamFn: () => {
				const toolTurn = turn++ === 0;
				const message: AssistantMessage = {
					role: "assistant",
					content: toolTurn ? batch : [{ type: "text", text: "done" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zeroUsage,
					stopReason: toolTurn ? "toolUse" : "stop",
					timestamp: Date.now(),
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: toolTurn ? "toolUse" : "stop", message });
				});
				return stream;
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner,
			toolRegistry: new Map(wrapped.map(tool => [tool.name, tool])),
		});
		return { wrapped };
	}

	it("forwards the complete finalized batch to every loop-dispatched event", async () => {
		const captured: ToolCallEvent[] = [];
		const batch: AssistantMessage["content"] = [
			{ type: "toolCall", id: "tc-a", name: "alpha", arguments: { value: "1" } },
			{ type: "toolCall", id: "tc-b", name: "beta", arguments: { value: "2" } },
		];
		await buildSession([makeTool("alpha"), makeTool("beta")], captured, batch);
		await session!.prompt("go");
		await session!.waitForIdle();

		expect(captured.map(event => event.toolCallId).sort()).toEqual(["tc-a", "tc-b"]);
		for (const event of captured) {
			const message = event.assistantMessage;
			expect(message?.role).toBe("assistant");
			const callIds = (message?.content ?? []).flatMap(block => (block.type === "toolCall" ? [block.id] : []));
			expect(callIds).toEqual(["tc-a", "tc-b"]);
		}
	});

	it("emits no batch evidence for direct non-loop execution", async () => {
		const captured: ToolCallEvent[] = [];
		const { wrapped } = await buildSession([makeTool("alpha")], captured, []);
		await wrapped[0]!.execute("direct-1", { value: "x" });

		expect(captured).toHaveLength(1);
		expect(captured[0]!.toolCallId).toBe("direct-1");
		expect(captured[0]!.assistantMessage).toBeUndefined();
	});
});
