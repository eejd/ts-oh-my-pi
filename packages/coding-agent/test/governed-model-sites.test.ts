import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import inventory from "./fixtures/governed-model-sites.json";

// Track resolver uses as well as definitions: a new caller requires a deliberate
// governed classification, even in a file that already has an approved caller.
const calls = /\b(?:resolveModelRoleValue|resolveRoleSelection|resolveModelOverride|resolveAgentModelSelection|resolveRoleModelFull|resolveAdvisorRoleSelection|resolveRoleChain|resolveProviderModelReference|resolveExactModelIdentity|resolveConfiguredModelPatterns|roleCandidatePool|providerRoleCandidatePool|getAvailableForProviders|getAvailable|findModel|getModelRole)\s*\(/g;
const root = join(import.meta.dir, "../src");

function scan(dir: string, out = new Map<string, number>()): Map<string, number> {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const file = join(dir, entry.name);
		if (entry.isDirectory()) scan(file, out);
		else if (entry.isFile() && entry.name.endsWith(".ts")) {
			const count = [...readFileSync(file, "utf8").matchAll(calls)].length;
			if (count) out.set(relative(root, file), count);
		}
	}
	return out;
}

describe("governed model callsite inventory", () => {
	it("requires a classification and reviewed count for each source resolver site", () => {
		const actual = scan(root);
		const approved = inventory as unknown as Record<string, [number, string]>;
		for (const [file, count] of actual) {
			expect(approved[file], `unclassified model selection in ${file}`).toBeDefined();
			expect(approved[file]?.[1], `missing classification for ${file}`).toBeTruthy();
			expect(count, `model selection call count changed in ${file}`).toBe(approved[file]?.[0]);
		}
		for (const file of Object.keys(approved)) expect(actual.has(file), `obsolete classification ${file}`).toBe(true);
	});
});
