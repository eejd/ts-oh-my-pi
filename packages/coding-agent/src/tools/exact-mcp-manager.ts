import type { MCPManagerApi } from "../mcp";
import type { ToolSession } from "./registry";

// This handle is only for exact child admission. Tool-facing MCP controls must
// use ToolSession.mcpManager, which is deliberately absent in exact sessions.
const managers = new WeakMap<ToolSession, MCPManagerApi>();

export function setExactChildMcpManager(session: ToolSession, manager: MCPManagerApi): void {
	managers.set(session, manager);
}

export function getExactChildMcpManager(session: ToolSession): MCPManagerApi | undefined {
	return managers.get(session);
}
