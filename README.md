# omp-agent-personas

An [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`) extension that lets you pick an agent **persona** for the main chat. A persona is an agent definition (a markdown file with `mode: primary`); its instructions are added to the end of the system prompt, and its model and thinking level are applied when you select it.

## Why

You pick a persona at the **start** of a session, not in the middle of one. Changing who the assistant is halfway through a conversation is almost always a mistake (the history was written for someone else), so once the first message is sent the persona is locked. `/new` starts a fresh conversation and unlocks the choice again.

## Requirements

- omp **v19.6.0** (the version this was built and tested on; newer versions are untested).
- [Bun](https://bun.sh) only for running the tests.

## Defining personas

Personas are agent definition files: markdown with YAML frontmatter. Any agent file with `mode: primary` becomes a persona.

```markdown
---
name: Reviewer
description: "Reads code skeptically and says what is missing."
mode: primary
order: 2
model: "@slow,@default"
thinking-level: high
---
You are Reviewer. Read the change before commenting, prefer evidence to opinion,
and say plainly when something is fine.
```

| Field | Meaning |
| --- | --- |
| `mode: primary` | Required. Makes the agent selectable as a persona (other values, such as `subagent`, are ignored by this extension). |
| `name` | Shown in the status line and used by `--agent` and `/persona`. Defaults to the file name. |
| `description` | Shown by `/persona`. |
| `order` | Number. Personas are cycled in ascending `order`, then by name; ones without `order` come last. The lowest is the default persona. |
| `model` | Comma-separated candidates, tried in order; the first that resolves and can be set wins. Role aliases such as `@Dev` work. If none works you get a warning and the current model is kept. |
| `thinking-level` (or `thinking`) | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` or `persistent`. |

The body of the file is the persona's instructions. The `tools:` field is ignored here (it is for subagents); the extension never restricts tools.

Files are read from the user agent directory (`~/.omp/agent/agents/`) and from `<project>/.omp/agents/` in the directory you launch omp from. If both define the same `name`, the project file wins. Files are re-read at startup and on `/new`.

## Using it

- **`Tab`** / **`Ctrl+Tab`**: next / previous persona, only while the composer is empty and the session is fresh (no message sent yet). With text in the composer `Tab` keeps its normal job (autocomplete). `Ctrl+Tab` only arrives in terminals that support the kitty keyboard protocol (it worked in the kitty-protocol terminal used for testing); elsewhere it is indistinguishable from `Tab`.
- **`/persona`** lists personas and marks the active one; **`/persona <name>`** selects one (same fresh-session rule).
- **`--agent <name>`** starts the session as that persona. An unknown or non-primary name shows a warning and falls back to the default. This is also the default that `/new` resets to.
- **After the first message** (or while a response is streaming) `Tab` on an empty composer shows a short notice instead of switching, and `/persona <name>` is refused. Use `/new` to pick again.
- With zero personas the extension does nothing. With exactly one it just applies it and `Tab` is left alone.
- Resuming, forking or branching a session restores the persona that session used; a session created without this extension falls back to the default persona.

Subagents started with the `task` tool are deliberately untouched: they keep using their own agent definition.

## What shows where

The active persona appears as `(Name)` inside the status line, for example `π > ⬢ model > (Reviewer) > 🗑 path`.

- **Default status line:** if you have not configured any of `statusLine.preset`, `leftSegments`, `rightSegments`, `separator` or `segmentOptions`, the extension pins an in-memory override while it loads (in memory only; never written to your config) that is omp's default layout plus the `status` segment after the model, and hides statuses under the composer so they are not shown twice. It works with the `box` and default composer shapes.
- **Your own status line:** if you configured any of those settings, nothing is changed and the name is shown under the composer. To put it in the bar, add the `status` segment to your list in `~/.omp/agent/config.yml`:

  ```yaml
  statusLine:
    preset: custom
    leftSegments: [pi, vim, model, status, mode, path, git, pr, context_pct, cost]  # your list, plus `status`
    showHookStatus: false
  ```
- The `status` segment shows **every** extension's `setStatus` text, so other extensions' statuses also move into the bar (joined with ` · `).

## Install

Pick one.

1. **Plugin manager** (omp installs it under `~/.omp/plugins`):

   ```sh
   omp plugin install https://github.com/Flare576/omp-agent-personas
   ```

   Remove it with `omp plugin uninstall omp-agent-personas` (or `omp plugin disable omp-agent-personas`). A local clone also works: `omp plugin install /path/to/omp-agent-personas` links it in place.
2. **Manual:** put the whole repository directory at `~/.omp/agent/extensions/omp-agent-personas/`. omp reads `package.json` and loads `agent-personas.ts` once. Copy the directory, not just one file: `agent-personas.ts` imports `persona-core.ts`, and a loose `persona-core.ts` placed directly in `extensions/` makes omp print a "Failed to load extension ... does not export a valid factory function" warning (the extension still works).
3. **Try it:** `omp -e /path/to/omp-agent-personas/agent-personas.ts`

Restart omp after installing.

## Optional: Ei and other extensions

Other extensions can follow the persona without any coupling:

- **Event:** `pi.events.on("agent-persona:changed", data => ...)` with `data: { name: string | null }`, emitted on every change (startup, `Tab`, `/persona`, `/new`, resume, branch) and `null` when there is no persona. It is emitted only by the main session. The bus can be shared with subagent sessions, so consumers should ignore it when `ctx.agent.kind === "sub"`.
- **Session entry:** the latest custom entry `{ customType: "com.flare576.agent-persona", data: { name } }` on `ctx.sessionManager.getBranch()` is the persona of that branch. Use it as a fallback if your extension may load after the event fired. The `com.flare576.` prefix is a reverse-domain namespace chosen to avoid clashing with other extensions' entry types.

## Known limitations

- `Tab` / `Ctrl+Tab` are hard-coded; they cannot be remapped through omp's keybindings.
- Subagents are untouched by design.
- Messages are not stamped with the persona that produced them, and collab sessions do not mirror the persona.
- It relies on two things that are documented but internal-ish: the `@oh-my-pi/pi-coding-agent/config/registry` import (for the status-line override) and a copy of upstream's default status-line preset (`STATUS_LINE_OVERRIDES` in `agent-personas.ts`). If a future omp changes the default preset, the pinned layout will lag until updated.
- The status-line pin is decided at load time from the launch directory; adding or removing persona files takes effect on restart for that part.
- Only the launch directory's `.omp/agents` is read, not parent directories.

## Troubleshooting

- **`Tab` does nothing:** you need at least two personas and an empty composer with no message sent yet; run `/persona` to see what was found. Check that the files have `mode: primary` and a non-empty body.
- **No name in the status line:** you probably have your own `statusLine` settings; see "What shows where".
- **Warning about the persona's model:** none of its `model` candidates resolved. Check the names or role aliases; the current model is kept.
- **Warning `Failed to load extension .../persona-core.ts`:** a loose `persona-core.ts` sits in an `extensions/` directory; use the directory install above.

## Development

```sh
bun test
```

The pure logic (parsing, ordering, the fresh-session rule, cycling) lives in `persona-core.ts` and is tested without omp installed.

## License

MIT, see [LICENSE](LICENSE).
