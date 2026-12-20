# harbor-pine-feeds

@AGENTS.md

## Claude Code in this project
- The harness kit runs here: hooks in `.claude/settings.json`, rules in `harness.toml`. When a hook blocks, it says why and what to do instead. Do that; don't look for a way around it.
- Each session starts with the newest handoff note (the session-start hook prints it). Restate the goal in five lines before changing anything.
- Use plan mode for anything bigger than a one-line fix, and save the approved plan in `docs/plans/`.
- End each session with the `handoff` skill. Use the `pr-ready` skill before you open a pull request. For code that follows written business rules, use `change-with-rules` (copy it and point it at your rules file first).
- Agents in `.claude/agents/`, one job each: `builder` (one change, end to end), `verifier` (checks one claim; no edit tools), `diagnoser` (root cause of one failure), `explorer` (where things are; read and search only). The hooks apply to them too.
