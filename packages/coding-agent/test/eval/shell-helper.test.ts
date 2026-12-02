import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { disposePyToolBridge } from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-shell-helper");

const CELLS = {
	js: [
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell/JS text under test
		"const quoted = await sh`sleep 0.2; printf '%s|' ${['a b', \"c'd\"]} ${'$HOME'}`;",
		"await sh('cd sub');",
		"const cwd = (await sh('pwd -P')).trim();",
		"let failure;",
		"try { await sh('echo boom; exit 3'); } catch (error) { failure = { name: error.name, code: error.exitCode, output: error.output }; }",
		"print('RESULT ' + JSON.stringify({ quoted, cwd, failure }));",
	].join("\n"),
	py: [
		"import json",
		"quoted = sh(\"sleep 0.2; printf '%s|' 'a b' $(echo nested)\")",
		'sh("cd sub")',
		'cwd = sh("pwd -P").strip()',
		"try:",
		'    sh("echo boom; exit 3")',
		"except ShellError as error:",
		'    failure = {"name": type(error).__name__, "code": error.exit_code, "output": error.output}',
		'print("RESULT " + json.dumps({"quoted": quoted, "cwd": cwd, "failure": failure}))',
	].join("\n"),
};

/** Runs the cell in a session whose `bash` tool would auto-background anything slower than 10 ms; `sh` must not. */
async function runCell(language: "js" | "py"): Promise<Record<string, unknown>> {
	await fs.mkdir(path.join(sandbox.dir(), "sub"));
	const session = sandbox.session({ "bash.autoBackground.enabled": true, "bash.autoBackground.thresholdMs": 10 });
	const result = await new EvalTool(session).execute("call", { language, code: CELLS[language], timeout: 60 });
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
	if (!line) throw new Error(`no RESULT line in eval output:\n${text}`);
	return JSON.parse(line.slice("RESULT ".length));
}

const QUOTED = { js: "a b|c'd|$HOME|", py: "a b|nested|" };

describe("eval sh helper", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: quotes arguments, starts each command in the session cwd, and throws ShellError without backgrounding`,
			async () => {
				expect(await runCell(language)).toEqual({
					quoted: QUOTED[language],
					cwd: await fs.realpath(sandbox.dir()),
					failure: { name: "ShellError", code: 3, output: "boom\n" },
				});
			},
		);
	}
});

describe("eval bridge exact governed scope", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: refuses undeclared write while an ordinary session can write`,
			async () => {
				const dir = sandbox.dir();
				const registry = new ModelRegistry(await discoverAuthStorage(dir));
				const sentinel = path.join(dir, "sentinel.txt");
				const settings = Settings.isolated({ "eval.autoProvision": false });
				settings.freezeGoverned(settings.snapshotGoverned());
				const base = {
					cwd: dir, agentDir: dir, modelRegistry: registry,
					sessionManager: SessionManager.inMemory(),
					model: getBundledModel("openai", "gpt-4o-mini"),
					disableExtensionDiscovery: true, enableMCP: false, enableLsp: false,
					skipPythonPreflight: true, skills: [], contextFiles: [], promptTemplates: [],
					slashCommands: [], rules: [],
					workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
				};
				const governed = await createAgentSession({
					...base, settings, lockSessionState: true,
					requireYieldTool: true,
					toolNames: ["eval", "read"],
					toolScope: { names: ["eval", "read", "yield"], mcpOrigins: {} },
				});
				const ordinary = await createAgentSession({
					...base, settings: Settings.isolated({ "eval.autoProvision": false }),
					sessionManager: SessionManager.inMemory(), toolNames: ["eval", "read", "write"],
				});
				try {
					const code = language === "js"
						? `await tool.write({ path: ${JSON.stringify(sentinel)}, content: "changed" });`
						: `await tool.write({"path": ${JSON.stringify(sentinel)}, "content": "changed"})`;
					await fs.writeFile(sentinel, "unchanged");
					const denied = await governed.session.getToolByName("eval")!.execute("governed", { language, code, timeout: 60 });
					expect(JSON.stringify(denied)).toMatch(/unknown|not available|not defined|not a function/i);
					expect(await fs.readFile(sentinel, "utf8")).toBe("unchanged");
					const allowed = await ordinary.session.getToolByName("eval")!.execute("ordinary", { language, code, timeout: 60 });
					expect(allowed.isError).not.toBe(true);
					expect(await fs.readFile(sentinel, "utf8")).toBe("changed");
				} finally {
					await governed.session.dispose();
					await ordinary.session.dispose();
					await disposeAllVmContexts();
					await disposeAllKernelSessions();
					await disposePyToolBridge();
				}
			},
		);
	}
});
