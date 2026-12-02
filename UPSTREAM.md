# Upstream disposition of changes carried on `local`

`local` is the integration branch this fork's consumers build (`eejd/macports-ports-local`, port
`oh-my-pi-local`, tag `v<base>-localNN`). `main` mirrors `can1357/oh-my-pi` fast-forward only.
Each change below is carried because upstream has no equivalent; none has been submitted upstream.
When upstream adopts one, the next upstream release merge brings it in and the carried change is
retired. Authority for behavior: `llm/oh-my-pi-local/runtime/README.md` in the overlay.

Base: upstream `v19.4.1` (`4d358eb90b1805528527240c7819dfe32edd3263`). Release tag:
`v19.4.1-local01` (`167cbbbeade6209834124494a6897a38bf431205`).

| Change | Commit | Concern | Upstream status | Why retained |
| --- | --- | --- | --- | --- |
| Finalized assistant message on `tool_call` | `3ba52ebe3f` (#1) | Trusted loop dispatch forwards the complete finalized assistant message to the `tool_call` extension event; direct/nested execution carries none. Branch `topic/finalized-tool-call-evidence`. | Not upstream; not yet proposed. Upstream `AgentSession.#beforeToolCall` drops `assistantMessage` at `emitToolCall`. | A governed human gate must bind a decision to the exact finalized batch. Upstreamable candidate. |
| Exact role tool scope (`toolScope: exact`) | `7dd9e2699a` (#2) | Registry ceiling across built-ins, owner extension tools, origin-verified MCP tools, native/deferred lookup, children and persisted revival. Branch `feature/exact-agent-tool-scope`. | Not upstream; upstream infers wildcard spawns and `restrictToolNames` does not give an exact ceiling. | Read-only reviewer and role isolation are enforced by tool reach, not prompt text. |
| Governed native agent root (`--agent`) | `167cbbbead` (#4) | Root and reachable exact roles bound before inference; role/session/model/settings locks; per-call model/effort refusal. Depends on exact tool scope; not an upstream PR source. | Not upstream; fork-specific governance. | Stays ours. |

Source: `eejd/macports-ports-local` runtime patch series (`llm/oh-my-pi/runtime/`, retired in
macports-ports-local#1899), re-implemented against the 19.x source layout.
