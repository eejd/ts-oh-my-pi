import type { MCPManagerApi } from "../mcp";
import type { ToolSession } from "./registry";
import type { ExactToolOrigin } from "./exact-tool-scope";

// This handle is only for exact child admission. Tool-facing MCP controls must
// use ToolSession.mcpManager, which is deliberately absent in exact sessions.
const managers = new WeakMap<ToolSession, MCPManagerApi>();
const roleOrigins = new WeakMap<MCPManagerApi, ReadonlyMap<string, Record<string, ExactToolOrigin>>>();

export function setExactChildMcpManager(session: ToolSession, manager: MCPManagerApi): void {
	managers.set(session, manager);
}

export function getExactChildMcpManager(session: ToolSession): MCPManagerApi | undefined {
	return managers.get(session);
}

/** Pin every reachable role's MCP origins before the governed root starts. */
export function pinExactRoleMcpOrigins(manager: MCPManagerApi, origins: ReadonlyMap<string, Record<string, ExactToolOrigin>>): void {
	roleOrigins.set(manager, origins);
}

export function getExactRoleMcpOrigins(manager: MCPManagerApi, role: string): Readonly<Record<string, ExactToolOrigin>> | undefined {
	return roleOrigins.get(manager)?.get(role);
}
