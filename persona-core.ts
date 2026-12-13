/**
 * Pure persona logic: parsing, ordering, the "fresh session" predicate and cycling.
 * No host imports, so it is unit-testable with plain `bun test`.
 */

/** Thinking levels a persona may request (`inherit` is not one: it means "no opinion"). */
export const PERSONA_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"] as const;
export type PersonaThinking = (typeof PERSONA_THINKING_LEVELS)[number];

/** Namespaced `appendEntry` type that records the selected persona in the session. */
export const PERSONA_ENTRY_TYPE = "com.flare576.agent-persona";

export type PersonaSource = "user" | "project";

/** One parsed agent definition file. `mode` is kept raw so a project file can shadow a user one. */
export interface AgentFile {
	name: string;
	description: string;
	mode: string | undefined;
	/** Candidate model patterns in order of preference. */
	models: string[];
	thinking: PersonaThinking | undefined;
	order: number | undefined;
	body: string;
	source: PersonaSource;
	path: string;
}

/** A primary-mode agent file, i.e. something the user can pick. */
export type Persona = AgentFile & { mode: "primary" };

/** The slice of a session entry the extension reads. */
export interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string };
}

/** Parse `---\nyaml\n---\nbody`. Anything without a closing fence has no frontmatter. */
export function splitFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
	const text = content.replace(/\r\n?/g, "\n");
	if (!text.startsWith("---\n")) return { frontmatter: {}, body: text.trim() };
	const end = text.indexOf("\n---", 3);
	if (end === -1) return { frontmatter: {}, body: text.trim() };
	let frontmatter: Record<string, unknown> = {};
	try {
		const parsed: unknown = Bun.YAML.parse(text.slice(4, end));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			frontmatter = Object.fromEntries(Object.entries(parsed));
		}
	} catch {
		// Malformed YAML: treat as no frontmatter, so the file is simply not a primary persona.
	}
	return { frontmatter, body: text.slice(end + 4).trim() };
}

function parseModels(value: unknown): string[] {
	const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	return parts.filter((v): v is string => typeof v === "string").map(v => v.trim()).filter(v => v.length > 0);
}

function parseThinking(value: unknown): PersonaThinking | undefined {
	if (typeof value !== "string") return undefined;
	const level = value.trim().toLowerCase();
	return PERSONA_THINKING_LEVELS.find(known => known === level);
}

/** `order` must be a finite number (YAML number or numeric string); anything else sorts last. */
function parseOrder(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) ? n : undefined;
	}
	return undefined;
}

/** Parse one agent markdown file. `fallbackName` (the file stem) names it when frontmatter has no `name`. */
export function parseAgentFile(
	content: string,
	fallbackName: string,
	source: PersonaSource,
	path: string,
): AgentFile {
	const { frontmatter: fm, body } = splitFrontmatter(content);
	const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : fallbackName;
	const mode = typeof fm.mode === "string" ? fm.mode.trim() : undefined;
	return {
		name,
		description: typeof fm.description === "string" ? fm.description.trim() : "",
		mode,
		models: parseModels(fm.model),
		thinking: parseThinking(fm["thinking-level"] ?? fm.thinking),
		order: parseOrder(fm.order),
		body,
		source,
		path,
	};
}

/** Stable rotation order: `order` ascending (unset last), then name. */
export function sortPersonas<T extends { name: string; order: number | undefined }>(items: readonly T[]): T[] {
	return [...items].sort(
		(a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.name.localeCompare(b.name),
	);
}

/**
 * Merge user and project definitions (project wins on a case-insensitive name clash, even when the
 * project file is not primary), then keep the primaries in rotation order.
 */
export function selectPersonas(user: readonly AgentFile[], project: readonly AgentFile[]): Persona[] {
	const byName = new Map<string, AgentFile>();
	for (const file of [...user, ...project]) byName.set(file.name.toLowerCase(), file);
	const primaries: Persona[] = [];
	for (const file of byName.values()) {
		if (file.mode === "primary" && file.body !== "") primaries.push({ ...file, mode: "primary" });
	}
	return sortPersonas(primaries);
}

/** Case-insensitive lookup by name. */
export function findPersona(personas: readonly Persona[], name: string | undefined): Persona | undefined {
	if (name === undefined) return undefined;
	const wanted = name.trim().toLowerCase();
	return personas.find(p => p.name.toLowerCase() === wanted);
}

/** A session is fresh until a user or assistant message exists in the branch. */
export function isFreshSession(branch: readonly BranchEntry[]): boolean {
	return !branch.some(
		entry => entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant"),
	);
}

/** Next (`1`) or previous (`-1`) persona, wrapping. An unknown/absent current starts at the first/last. */
export function cyclePersona(personas: readonly Persona[], current: string | undefined, dir: 1 | -1): Persona | undefined {
	if (personas.length === 0) return undefined;
	const index = personas.findIndex(p => p.name.toLowerCase() === current?.toLowerCase());
	if (index === -1) return dir === 1 ? personas[0] : personas[personas.length - 1];
	return personas[(index + dir + personas.length) % personas.length];
}

/** The persona name recorded by the latest persona entry on the branch; `undefined` when none. */
export function recordedPersonaName(branch: readonly BranchEntry[]): string | undefined {
	let name: string | undefined;
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== PERSONA_ENTRY_TYPE) continue;
		const data = entry.data;
		if (typeof data === "object" && data !== null && "name" in data && typeof data.name === "string") {
			name = data.name;
		}
	}
	return name;
}

/**
 * Whether the launch argv explicitly chose a model / thinking level, which then beats the persona's at startup.
 * `--model sonnet:high` carries a thinking suffix, so it counts for both.
 */
export function explicitStartupOptions(argv: readonly string[]): { model: boolean; thinking: boolean } {
	let model = false;
	let thinking = false;
	argv.forEach((arg, i) => {
		const [flag, inline] = arg.startsWith("--") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
		if (flag === "--model" || flag === "--provider" || flag === "--preset") model = true;
		if (flag === "--thinking" || flag === "--preset") thinking = true;
		if (flag === "--model" && /:(off|minimal|low|medium|high|xhigh|max|persistent)$/i.test(inline ?? argv[i + 1] ?? "")) {
			thinking = true;
		}
	});
	return { model, thinking };
}
