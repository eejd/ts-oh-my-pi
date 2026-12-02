import { logger } from "@oh-my-pi/pi-utils";
import { isMCPToolName, normalizeToolNames } from "./builtin-names";

export const EXACT_TOOL_SCOPE = "exact" as const;
export type ToolScope = typeof EXACT_TOOL_SCOPE;
/** The structured-task return tool is a protocol exception, not an operational grant. */
export const PROTOCOL_TOOL_NAMES: readonly string[] = ["yield"];

export interface ExactToolOrigin {
	serverName: string;
	toolName: string;
}

export interface ExactToolScopeSpec {
	names: string[];
	mcpOrigins: Record<string, ExactToolOrigin>;
}

export class ExactToolScopeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ExactToolScopeError";
	}
}

interface McpToolLike {
	readonly name: string;
	readonly mcpServerName?: unknown;
	readonly mcpToolName?: unknown;
}

function originOf(tool: McpToolLike): ExactToolOrigin | undefined {
	if (typeof tool.mcpServerName !== "string" || typeof tool.mcpToolName !== "string") return undefined;
	return { serverName: tool.mcpServerName, toolName: tool.mcpToolName };
}

export function normalizeExactToolNames(declared: readonly string[] | undefined, agentName: string): string[] {
	if (!Array.isArray(declared)) {
		throw new ExactToolScopeError(`Agent "${agentName}" declares toolScope: exact but has no explicit tools list.`);
	}
	const names = normalizeToolNames(declared);
	if (names.includes("exec")) {
		throw new ExactToolScopeError(
			`Agent "${agentName}" declares toolScope: exact; the "exec" shorthand is not permitted (list bash/eval explicitly).`,
		);
	}
	for (const protocol of PROTOCOL_TOOL_NAMES) if (!names.includes(protocol)) names.push(protocol);
	return names;
}

export function resolveExactMcpOrigins(
	names: readonly string[],
	managerTools: readonly McpToolLike[],
): Record<string, ExactToolOrigin> {
	const origins: Record<string, ExactToolOrigin> = {};
	for (const name of names) {
		if (!isMCPToolName(name)) continue;
		const candidates = new Map<string, ExactToolOrigin>();
		for (const tool of managerTools) {
			if (tool.name !== name) continue;
			const origin = originOf(tool);
			if (origin) candidates.set(`${origin.serverName}\u0000${origin.toolName}`, origin);
		}
		if (candidates.size === 0) {
			throw new ExactToolScopeError(`Required MCP tool "${name}" is not available from the trusted MCP manager.`);
		}
		if (candidates.size > 1) {
			throw new ExactToolScopeError(
				`Required MCP tool "${name}" is ambiguous: ${[...candidates.values()]
					.map(origin => `${origin.serverName}/${origin.toolName}`)
					.join(", ")}.`,
			);
		}
		origins[name] = [...candidates.values()][0] as ExactToolOrigin;
	}
	return origins;
}

export function assertExactMcpOriginsUnchanged(
	persisted: Readonly<Record<string, ExactToolOrigin>>,
	managerTools: readonly McpToolLike[],
): void {
	const current = resolveExactMcpOrigins(Object.keys(persisted), managerTools);
	for (const [name, origin] of Object.entries(persisted)) {
		const now = current[name];
		if (!now || now.serverName !== origin.serverName || now.toolName !== origin.toolName) {
			throw new ExactToolScopeError(
				`MCP tool "${name}" origin changed (${origin.serverName}/${origin.toolName} -> ${now?.serverName}/${now?.toolName}); restart the agent.`,
			);
		}
	}
}

export class ExactToolCeiling {
	readonly names: ReadonlySet<string>;
	readonly mcpOrigins: ReadonlyMap<string, ExactToolOrigin>;

	constructor(spec: ExactToolScopeSpec) {
		this.names = new Set([...spec.names, ...PROTOCOL_TOOL_NAMES]);
		this.mcpOrigins = new Map(Object.entries(spec.mcpOrigins));
		for (const name of this.mcpOrigins.keys()) {
			if (!this.names.has(name)) throw new ExactToolScopeError(`MCP origin recorded for undeclared tool "${name}".`);
		}
		for (const name of this.names) {
			if (isMCPToolName(name) && !this.mcpOrigins.has(name)) {
				throw new ExactToolScopeError(`Declared MCP tool "${name}" has no verified origin.`);
			}
		}
	}

	allows(name: string): boolean {
		return this.names.has(name);
	}

	toSpec(): ExactToolScopeSpec {
		return { names: [...this.names], mcpOrigins: Object.fromEntries(this.mcpOrigins) };
	}

	admits(tool: McpToolLike): boolean {
		if (!this.names.has(tool.name)) return false;
		const expected = this.mcpOrigins.get(tool.name);
		if (!expected) return true;
		const origin = originOf(tool);
		return origin?.serverName === expected.serverName && origin.toolName === expected.toolName;
	}

	admitsCustomTool(tool: McpToolLike): boolean {
		return this.mcpOrigins.has(tool.name) && this.admits(tool);
	}

	admitsExtensionTool(name: string): boolean {
		return this.names.has(name) && !this.mcpOrigins.has(name);
	}

	missing(registry: ReadonlyMap<string, unknown>): string[] {
		return [...this.names].filter(name => !registry.has(name));
	}

	assertSatisfied(registry: ReadonlyMap<string, unknown>): void {
		const missing = this.missing(registry);
		if (missing.length > 0) {
			throw new ExactToolScopeError(
				`Exact tool scope requires unavailable tool(s): ${missing.join(", ")}. The agent was not started.`,
			);
		}
	}

	guardRegistry<T>(): Map<string, T> {
		return new GuardedToolRegistry<T>(this);
	}
}

class GuardedToolRegistry<T> extends Map<string, T> {
	readonly #ceiling: ExactToolCeiling;
	constructor(ceiling: ExactToolCeiling) {
		super();
		this.#ceiling = ceiling;
	}
	override set(name: string, value: T): this {
		const origin = this.#ceiling.mcpOrigins.get(name);
		const candidate = value as { mcpServerName?: unknown; mcpToolName?: unknown };
		if (!this.#ceiling.allows(name) || (origin &&
			(candidate?.mcpServerName !== origin.serverName || candidate?.mcpToolName !== origin.toolName))) {
			logger.warn("Exact tool scope refused tool registration", { name });
			return this;
		}
		return super.set(name, value);
	}
}
