# Guidance layering for the main agent and subagents

**Status: current, under evaluation (2026-12-25).** The convention and its evidence are in [eejd/hive-ecosystem#1084](https://github.com/eejd/hive-ecosystem/pull/1084). This page records what OMP does today and one planned change to this fork. Facts are for 19.4.3.

## What each session receives

| Input | Main agent | Task subagent |
|---|---|---|
| `AGENTS.md`, user and project | yes | no; dropped by file name |
| `RULES.md`, user and nearest project | yes | yes, inherited from the parent |
| Role definition | no, unless started with `--agent` | yes |
| `task.context` and `task` | writes them | yes |

- A rule file with frontmatter `agents: [main]` applies to the main agent only.
- Only the nearest non-empty `.omp/` directory supplies the project `RULES.md`. If it has none, OMP does not look farther up.
- A subagent does not look up rules again for a nested path it works on.

## Why `AGENTS.md` is dropped

- [can1357/oh-my-pi#233](https://github.com/can1357/oh-my-pi/issues/233) asked for a per-role opt-out because of noise and conflicts.
- [`d8d9a89d58`](https://github.com/can1357/oh-my-pi/commit/d8d9a89d58934e3de1b919c28da7518d703dafa0) always drops it instead, so the task prompt does not have to be right for two cases. Parents also tend to repeat the information.
- [can1357/oh-my-pi#15731](https://github.com/can1357/oh-my-pi/issues/15731) records the cost: personal policy such as "never merge repo X" silently misses subagents. It was closed as intended, with the advice to use `RULES.md`.

## Planned change, not started

Branch `feat/rules-cascade`, cut from the upstream release tag that `local` is based on, never from `local`:

- load every `.omp/RULES.md` from the outermost project directory to the nearest, general to specific, instead of only the nearest;
- keep the user file first;
- merge into `local` with `--no-ff`; intended for upstream submission.

Open design question: rules for nested paths below the session directory.
