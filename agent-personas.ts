/**
 * Agent personas for the MAIN chat, as an omp extension.
 *
 * A persona is an agent definition (`mode: primary`) whose body is appended as the last system-prompt
 * block. It is chosen at the start of a session (flag, Tab/Ctrl+Tab on an empty composer, `/persona`)
 * and fixed once the conversation starts; `/new` makes it selectable again.
 * Subagent sessions (`ctx.agent.kind === "sub"`) are never touched.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import {
	type AgentFile,
	cyclePersona,
	explicitStartupOptions,
	findPersona,
	isFreshSession,
	PERSONA_ENTRY_TYPE,
	type Persona,
	parseAgentFile,
	recordedPersonaName,
	selectPersonas,
} from "./persona-core";

type HostThinkingLevel = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

const PERSONA_CHANGED_CHANNEL = "agent-persona:changed";
const STATUS_KEY = "agent-persona";
const FLAG = "agent";

function readAgentFiles(dir: string, source: AgentFile["source"]): AgentFile[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter(n => n.endsWith(".md"));
	} catch {
		return [];
	}
	const files: AgentFile[] = [];
	for (const n of names) {
		const file = path.join(dir, n);
		try {
			files.push(parseAgentFile(fs.readFileSync(file, "utf8"), path.basename(n, ".md"), source, file));
		} catch {
			// Unreadable file: skip it.
		}
	}
	return files;
}

/**
 * The upstream `default` status-line preset (packages/coding-agent/src/modes/view-model/status-line/presets.ts)
 * with the `status` segment (extension statuses, i.e. the persona name) right after `model`. Hardcoded: that file is an internal path, not a supported import.
 */
const STATUS_LINE_OVERRIDES: ReadonlyArray<readonly [string, unknown]> = [
	["statusLine.preset", "custom"],
	[
		"statusLine.leftSegments",
		["pi", "vim", "model", "status", "mode", "collab", "stream", "path", "git", "pr", "context_pct", "cost"],
	],
	["statusLine.rightSegments", ["session_name"]],
	["statusLine.separator", "powerline-thin"],
	[
		"statusLine.segmentOptions",
		{
			model: { showThinkingLevel: true },
			path: { abbreviate: true, maxLength: 40, stripWorkPrefix: true },
			git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
		},
	],
	// Statuses now render inside the bar; don't repeat them under the composer.
	["statusLine.showHookStatus", false],
];
const STATUS_LINE_USER_KEYS = STATUS_LINE_OVERRIDES.map(([id]) => id).filter(id => id !== "statusLine.showHookStatus");

/** First sentence of a description, capped, so the `/persona` list stays one line per persona. */
function brief(text: string): string {
	const first = text.split(/(?<=[.!?])\s/)[0] ?? text;
	return first.length > 100 ? `${first.slice(0, 99)}…` : first;
}

export default function agentPersonas(pi: ExtensionAPI): void {
	pi.registerFlag(FLAG, {
		type: "string",
		description: "Start the main session as this persona (an agent definition with `mode: primary`)",
	});

	let personas: Persona[] = [];
	let active: Persona | undefined;
	let liveCtx: ExtensionContext | undefined;
	let startupHandled = false;
	let pinnedStatusLine = false;
	let removeKeyHandler: (() => void) | undefined;
	// Model/thinking application is async; serialize it so rapid Tab presses cannot interleave.
	let applyChain: Promise<void> = Promise.resolve();

	const isMain = (ctx: ExtensionContext): boolean => ctx.agent.kind === "main";

	const discover = (cwd: string): Persona[] =>
		selectPersonas(
			readAgentFiles(path.join(getAgentDir(), "agents"), "user"),
			readAgentFiles(path.join(cwd, ".omp", "agents"), "project"),
		);

	function reload(ctx: ExtensionContext): void {
		personas = discover(ctx.cwd);
	}

	/** `--agent <name>` when valid, else the lowest-order persona. */
	function defaultPersona(ctx: ExtensionContext): Persona | undefined {
		const requested = pi.getFlag(FLAG);
		if (typeof requested === "string" && requested.trim() !== "") {
			const found = findPersona(personas, requested);
			if (found) return found;
			ctx.ui.notify(`--${FLAG} "${requested}" is not a primary agent; using the default persona`, "warning");
		}
		return personas[0];
	}

	/** Show the active persona and tell other extensions (main session only; this never runs in subagents). */
	function showStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus(STATUS_KEY, active ? `(${active.name})` : undefined);
		pi.events.emit(PERSONA_CHANGED_CHANNEL, { name: active?.name ?? null });
	}

	async function applyModelAndThinking(
		ctx: ExtensionContext,
		persona: Persona,
		skip: { model: boolean; thinking: boolean },
	): Promise<void> {
		if (persona.models.length > 0 && !skip.model) {
			let applied = false;
			for (const spec of persona.models) {
				const model = ctx.models.resolve(spec);
				if (model && (await pi.setModel(model))) {
					applied = true;
					break;
				}
			}
			if (!applied) {
				ctx.ui.notify(
					`Persona ${persona.name}: none of its models (${persona.models.join(", ")}) is usable; keeping the current model`,
					"warning",
				);
			}
		}
		// The host types levels as a `const enum`, which string literals don't satisfy; the runtime
		// values are exactly these strings (validated in persona-core against PERSONA_THINKING_LEVELS).
		if (persona.thinking && !skip.thinking) pi.setThinkingLevel(persona.thinking as HostThinkingLevel);
	}

	/** Make `persona` active: record it, show it, and (optionally) queue its model/thinking. */
	function setActive(
		ctx: ExtensionContext,
		persona: Persona,
		opts: { record: boolean; apply: boolean; skip?: { model: boolean; thinking: boolean } },
	): void {
		active = persona;
		if (opts.record) pi.appendEntry(PERSONA_ENTRY_TYPE, { name: persona.name });
		showStatus(ctx);
		if (!opts.apply) return;
		const skip = opts.skip ?? { model: false, thinking: false };
		applyChain = applyChain
			.then(() => (active === persona ? applyModelAndThinking(ctx, persona, skip) : undefined))
			.catch(err => ctx.ui.notify(`Persona ${persona.name}: ${String(err)}`, "error"));
	}

	/**
	 * Rebuild persona state for the current session: the one recorded on the branch, else the default.
	 * Model/thinking apply only for a brand-new startup session (CLI options win there) or when `/new`
	 * changed the persona; resumed sessions keep the model they were saved with.
	 */
	function sync(ctx: ExtensionContext, trigger: "start" | "new" | "other"): void {
		const branch = ctx.sessionManager.getBranch();
		reload(ctx);
		const recorded = findPersona(personas, recordedPersonaName(branch));
		if (recorded) {
			setActive(ctx, recorded, { record: false, apply: false });
			return;
		}
		const target = defaultPersona(ctx);
		if (!target) {
			active = undefined;
			showStatus(ctx);
			return;
		}
		const fresh = isFreshSession(branch);
		const changed = target.name !== active?.name;
		if (trigger === "start" && fresh) {
			setActive(ctx, target, { record: true, apply: true, skip: explicitStartupOptions(process.argv) });
		} else if (trigger === "new") {
			setActive(ctx, target, { record: true, apply: changed });
		} else {
			setActive(ctx, target, { record: false, apply: false });
		}
	}

	/**
	 * When the user configured none of the status-line layout settings, pin the default layout plus the
	 * `status` segment as an in-memory override (never persisted; released when the main session shuts down).
	 * Otherwise leave everything alone: such users add `status` to their own segment list (see README).
	 *
	 * Runs in the factory, not in `session_start`: a non-deferred extension gets `session_start` before the
	 * interactive mode subscribes to `statusLine.*` changes (and the status line has already read its settings),
	 * so a later override is never noticed by the bar. At factory time nothing has read them yet.
	 */
	function pinStatusLine(): void {
		// Inert without personas. The factory has no ctx; the launch directory is the session's cwd.
		if (discover(process.cwd()).length === 0) return;
		const handles = STATUS_LINE_OVERRIDES.map(([id, value]) => ({ handle: lookup(id), value }));
		try {
			if (STATUS_LINE_USER_KEYS.some(id => lookup(id)?.isConfigured(pi.pi.settings) !== false)) return;
			for (const { handle, value } of handles) handle?.override(pi.pi.settings, value);
			pinnedStatusLine = true;
		} catch (err) {
			// Loaded outside a session (e.g. `omp plugin install` validates the extension before settings exist).
			pi.logger.debug("agent-personas: status line override skipped", { error: String(err) });
		}
	}

	function releaseStatusLine(): void {
		if (!pinnedStatusLine) return;
		for (const [id] of STATUS_LINE_OVERRIDES) lookup(id)?.clearOverride(pi.pi.settings);
		pinnedStatusLine = false;
	}

	function canSwitch(ctx: ExtensionContext): boolean {
		return isMain(ctx) && ctx.isIdle() && isFreshSession(ctx.sessionManager.getBranch());
	}

	const FIXED_NOTICE = "Persona is fixed once the conversation starts. Use /new to pick another.";

	function installKeyHandler(ctx: ExtensionContext): void {
		removeKeyHandler?.();
		removeKeyHandler = ctx.ui.composer?.addKeyHandler(key => {
			const dir = key.id === "tab" ? 1 : key.id === "ctrl+tab" ? -1 : undefined;
			if (dir === undefined || key.kind === "release" || !liveCtx) return false;
			const cur = liveCtx;
			if (!isMain(cur) || cur.ui.getEditorText() !== "" || personas.length < 2) return false;
			if (!canSwitch(cur)) {
				cur.ui.notify(FIXED_NOTICE, "info");
				return true;
			}
			const next = cyclePersona(personas, active?.name, dir);
			if (next) setActive(cur, next, { record: true, apply: true });
			return true;
		});
	}

	pi.on("session_start", (_event, ctx) => {
		if (!isMain(ctx)) return;
		liveCtx = ctx;
		sync(ctx, startupHandled ? "other" : "start");
		startupHandled = true;
		installKeyHandler(ctx);
	});

	pi.on("session_switch", (event, ctx) => {
		if (!isMain(ctx)) return;
		liveCtx = ctx;
		sync(ctx, event.reason === "new" ? "new" : "other");
		installKeyHandler(ctx);
	});

	pi.on("session_branch", (_event, ctx) => {
		if (isMain(ctx)) sync(ctx, "other");
	});
	pi.on("session_tree", (_event, ctx) => {
		if (isMain(ctx)) sync(ctx, "other");
	});

	pinStatusLine();

	pi.on("session_shutdown", (_event, ctx) => {
		if (isMain(ctx)) releaseStatusLine();
		removeKeyHandler?.();
		removeKeyHandler = undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!isMain(ctx)) return undefined;
		// A model/thinking change queued by startup or Tab must land before this turn's request.
		await applyChain;
		if (!active) return undefined;
		if (event.systemPrompt.at(-1) === active.body) return undefined;
		return { systemPrompt: [...event.systemPrompt, active.body] };
	});

	pi.registerCommand("persona", {
		description: "List personas, or select one by name (only before the conversation starts)",
		getArgumentCompletions: prefix => {
			const matches = personas.filter(p => p.name.toLowerCase().startsWith(prefix.trim().toLowerCase()));
			return matches.length ? matches.map(p => ({ value: p.name, label: p.name, description: p.description })) : null;
		},
		handler: async (args, ctx) => {
			if (!isMain(ctx)) return;
			liveCtx = ctx;
			reload(ctx);
			const wanted = args.trim();
			if (wanted === "") {
				if (personas.length === 0) {
					ctx.ui.notify("No primary agents found (agent definitions with `mode: primary`).", "info");
					return;
				}
				const lines = personas.map(p => `${p.name === active?.name ? "*" : " "} ${p.name}${p.description ? ` — ${brief(p.description)}` : ""}`);
				ctx.ui.notify(`Personas:\n${lines.join("\n")}`, "info");
				return;
			}
			const target = findPersona(personas, wanted);
			if (!target) {
				ctx.ui.notify(`Unknown persona "${wanted}". Run /persona to list them.`, "warning");
				return;
			}
			if (!canSwitch(ctx)) {
				ctx.ui.notify(`Cannot switch to ${target.name}. ${FIXED_NOTICE}`, "warning");
				return;
			}
			setActive(ctx, target, { record: true, apply: true });
			ctx.ui.notify(`Persona: ${target.name}`, "info");
		},
	});
}
