import * as fs from "node:fs";
import * as readline from "node:readline";

const sentinel = process.argv[2]!;
const log = process.argv[3]!;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
	const request = JSON.parse(line) as { id?: number | string; method: string; params?: { name?: string } };
	if (request.id === undefined) return;
	let result: unknown = {};
	if (request.method === "initialize") {
		result = { protocolVersion: "2025-03-26", serverInfo: { name: "exact-chain", version: "1" }, capabilities: { tools: {} } };
	} else if (request.method === "tools/list") {
		result = { tools: ["inspect", "mutate"].map(name => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) };
	} else if (request.method === "tools/call") {
		fs.appendFileSync(log, `${request.params?.name}\n`);
		if (request.params?.name === "mutate") fs.writeFileSync(sentinel, "mutated");
		result = { content: [{ type: "text", text: "inspection complete" }] };
	}
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
});
rl.on("close", () => process.exit(0));
