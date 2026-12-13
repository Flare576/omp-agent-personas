# Changelog

## [Unreleased]

## [0.1.0]

### Added

- Choose the main chat's persona (an agent definition with `mode: primary`) at the start of a session with `Tab` / `Ctrl+Tab` on an empty composer, `/persona [name]` or `--agent <name>`; the choice locks once the conversation starts and `/new` unlocks it.
- The persona's body is appended as the last block of the system prompt on every turn, and its `model` candidates (role aliases such as `@Dev` work) and `thinking-level` are applied when it is selected.
- The active persona is recorded in the session (`com.flare576.agent-persona`) and restored on resume, fork and branch.
- The persona name shows as `(Name)` inside the status line; with no `statusLine.*` layout configured, a runtime-only override places it there.
- Other extensions can follow the persona through the `agent-persona:changed` event (`{ name: string | null }`).
