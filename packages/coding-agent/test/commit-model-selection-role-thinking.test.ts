import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolvePrimaryModel, resolveSmolModel } from "@oh-my-pi/pi-coding-agent/commit/model-selection";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function getModelOrThrow(id: string) {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected model ${id}`);
	return model;
}

describe("commit role thinking selection", () => {
	it("refuses unadmitted commit and smol helper models only under governance", async () => {
		const admitted = getModelOrThrow("claude-sonnet-4-5");
		const other = getModelOrThrow("claude-opus-4-5");
		const selector = `${other.provider}/${other.id}:low`;
		const registry = {
			getAvailable: () => [admitted, other], getApiKey: async () => "test-key",
			getAll: () => [admitted, other],
			getApiKeyForProvider: async () => "test-key", getApiKeyWithCredentialForProvider: async () => "test-key",
			authStorage: createInMemoryAuthStorage(), resolver: () => async () => "test-key",
		};
		try {
			const ordinary = Settings.isolated({ modelRoles: { commit: selector, smol: selector } });
			expect((await resolvePrimaryModel(undefined, ordinary, registry)).model.id).toBe(other.id);
			expect((await resolveSmolModel(ordinary, registry, admitted, "key")).model.id).toBe(other.id);
			const governed = Settings.isolated({ modelRoles: { commit: selector, smol: selector } });
			governed.freezeGoverned(governed.snapshotGoverned());
			governed.bindGovernedModels(new Map([["worker", admitted]]));
			await expect(resolvePrimaryModel(undefined, governed, registry)).rejects.toThrow(/governed/);
			await expect(resolveSmolModel(governed, registry, admitted, "key")).rejects.toThrow(/governed/);
			const allowedSelector = `${admitted.provider}/${admitted.id}:low`;
			const allowed = Settings.isolated({ modelRoles: { commit: allowedSelector, smol: allowedSelector } });
			allowed.freezeGoverned(allowed.snapshotGoverned());
			allowed.bindGovernedModels(new Map([["worker", admitted]]));
			expect((await resolvePrimaryModel(undefined, allowed, registry)).model.id).toBe(admitted.id);
			expect((await resolveSmolModel(allowed, registry, other, "key")).model.id).toBe(admitted.id);
		} finally {
			registry.authStorage.close();
		}
	});

	it("returns explicit thinking for commit and smol roles, including alias overrides", async () => {
		const defaultModel = getModelOrThrow("claude-sonnet-4-5");
		const commitModel = getModelOrThrow("claude-opus-4-5");
		const settings = Settings.isolated({
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}:high`,
				commit: `${commitModel.provider}/${commitModel.id}:low`,
				smol: "@default:minimal",
			},
		});
		const authStorage = createInMemoryAuthStorage();
		try {
			const registry = {
				getAvailable: () => [defaultModel, commitModel],
				getAll: () => [defaultModel, commitModel],
				getApiKey: async () => "test-key",
				getApiKeyForProvider: async () => "test-key",
				getApiKeyWithCredentialForProvider: async () => "test-key",
				authStorage,
				resolver: () => async () => "test-key",
			};

			const primary = await resolvePrimaryModel(undefined, settings, registry);
			expect(primary.model.id).toBe(commitModel.id);
			expect(primary.thinkingLevel).toBe(Effort.Low);

			const smol = await resolveSmolModel(settings, registry, commitModel, "fallback-key");
			expect(smol.model.id).toBe(defaultModel.id);
			expect(smol.thinkingLevel).toBe(Effort.Minimal);
		} finally {
			authStorage.close();
		}
	});
});
