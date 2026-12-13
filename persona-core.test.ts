import { describe, expect, it } from "bun:test";
import {
	type AgentFile,
	cyclePersona,
	explicitStartupOptions,
	findPersona,
	isFreshSession,
	PERSONA_ENTRY_TYPE,
	parseAgentFile,
	recordedPersonaName,
	selectPersonas,
} from "./persona-core";

function agent(fm: string, body = "Be helpful.", source: AgentFile["source"] = "user", stem = "stem"): AgentFile {
	return parseAgentFile(`---\n${fm}\n---\n${body}\n`, stem, source, `/x/${stem}.md`);
}

describe("parseAgentFile", () => {
	it("reads every persona field", () => {
		const a = agent(
			'name: Reviewer\ndescription: "Skeptical reader"\nmode: primary\nmodel: "@Dev, @default"\nthinking-level: High\norder: 1',
			"Instructions here.",
		);
		expect(a).toMatchObject({
			name: "Reviewer",
			description: "Skeptical reader",
			mode: "primary",
			models: ["@Dev", "@default"],
			thinking: "high",
			order: 1,
			body: "Instructions here.",
		});
	});

	it("accepts `thinking` as an alias and falls back to the file stem for the name", () => {
		const a = agent("mode: primary\nthinking: low", "b", "user", "beta");
		expect(a.name).toBe("beta");
		expect(a.thinking).toBe("low");
	});

	it("drops invalid thinking levels and non-numeric order", () => {
		const a = agent("name: A\nmode: primary\nthinking: turbo\norder: soon");
		expect(a.thinking).toBeUndefined();
		expect(a.order).toBeUndefined();
	});

	it("accepts a numeric-string order", () => {
		expect(agent("name: A\nmode: primary\norder: '3'").order).toBe(3);
	});

	it("treats files without frontmatter or with broken YAML as having no mode", () => {
		expect(parseAgentFile("just text", "plain", "user", "/p.md").mode).toBeUndefined();
		expect(agent("name: [unclosed").mode).toBeUndefined();
	});
});

describe("selectPersonas", () => {
	it("keeps only primary agents and ignores invalid modes", () => {
		const out = selectPersonas(
			[
				agent("name: A\nmode: primary"),
				agent("name: B\nmode: subagent"),
				agent("name: C\nmode: Primary-ish"),
				agent("name: D"),
			],
			[],
		);
		expect(out.map(p => p.name)).toEqual(["A"]);
	});

	it("sorts by order ascending (unset last), then name", () => {
		const out = selectPersonas(
			[
				agent("name: Zed\nmode: primary\norder: 1"),
				agent("name: Mid\nmode: primary"),
				agent("name: Alpha\nmode: primary\norder: 1"),
				agent("name: Bad\nmode: primary\norder: nope"),
				agent("name: First\nmode: primary\norder: -2"),
			],
			[],
		);
		expect(out.map(p => p.name)).toEqual(["First", "Alpha", "Zed", "Bad", "Mid"]);
	});

	it("lets a project definition override the user one by name, case-insensitively", () => {
		const out = selectPersonas(
			[agent("name: Beta\nmode: primary\norder: 5", "user body", "user")],
			[agent("name: beta\nmode: primary\norder: 2", "project body", "project")],
		);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({ body: "project body", source: "project", order: 2 });
	});

	it("lets a non-primary project definition remove a user persona", () => {
		const out = selectPersonas(
			[agent("name: Beta\nmode: primary")],
			[agent("name: Beta\nmode: subagent", "b", "project")],
		);
		expect(out).toEqual([]);
	});

	it("skips primaries with an empty body", () => {
		expect(selectPersonas([agent("name: Empty\nmode: primary", "")], [])).toEqual([]);
	});
});

describe("isFreshSession", () => {
	const msg = (role: string) => ({ type: "message", message: { role } });
	it("is fresh for an empty branch and for non-conversation entries", () => {
		expect(isFreshSession([])).toBe(true);
		expect(
			isFreshSession([
				{ type: "model_change" },
				{ type: "custom", customType: PERSONA_ENTRY_TYPE, data: { name: "A" } },
				msg("toolResult"),
			]),
		).toBe(true);
	});
	it("is not fresh once a user or assistant message exists", () => {
		expect(isFreshSession([msg("user")])).toBe(false);
		expect(isFreshSession([{ type: "model_change" }, msg("assistant")])).toBe(false);
	});
});

describe("cyclePersona", () => {
	const list = selectPersonas(
		[agent("name: A\nmode: primary\norder: 1"), agent("name: B\nmode: primary\norder: 2"), agent("name: C\nmode: primary\norder: 3")],
		[],
	);
	it("wraps forward and backward", () => {
		expect(cyclePersona(list, "A", 1)?.name).toBe("B");
		expect(cyclePersona(list, "C", 1)?.name).toBe("A");
		expect(cyclePersona(list, "A", -1)?.name).toBe("C");
		expect(cyclePersona(list, "c", -1)?.name).toBe("B");
	});
	it("starts at the ends when the current persona is unknown", () => {
		expect(cyclePersona(list, undefined, 1)?.name).toBe("A");
		expect(cyclePersona(list, "gone", -1)?.name).toBe("C");
	});
	it("returns undefined for an empty list", () => {
		expect(cyclePersona([], "A", 1)).toBeUndefined();
	});
});

describe("recordedPersonaName / findPersona", () => {
	it("returns the latest recorded name and ignores other custom entries", () => {
		const branch = [
			{ type: "custom", customType: PERSONA_ENTRY_TYPE, data: { name: "A" } },
			{ type: "custom", customType: "other", data: { name: "X" } },
			{ type: "custom", customType: PERSONA_ENTRY_TYPE, data: { name: "B" } },
			{ type: "custom", customType: PERSONA_ENTRY_TYPE, data: { nope: 1 } },
		];
		expect(recordedPersonaName(branch)).toBe("B");
		expect(recordedPersonaName([])).toBeUndefined();
	});
	it("finds personas case-insensitively", () => {
		const list = selectPersonas([agent("name: Beta\nmode: primary")], []);
		expect(findPersona(list, " BETA ")?.name).toBe("Beta");
		expect(findPersona(list, "nobody")).toBeUndefined();
		expect(findPersona(list, undefined)).toBeUndefined();
	});
});

describe("explicitStartupOptions", () => {
	it("detects explicit model and thinking flags in both forms", () => {
		expect(explicitStartupOptions(["bun", "cli.ts", "--model", "x/y"])).toEqual({ model: true, thinking: false });
		expect(explicitStartupOptions(["--model=x/y:high"])).toEqual({ model: true, thinking: true });
		expect(explicitStartupOptions(["--thinking", "low"])).toEqual({ model: false, thinking: true });
		expect(explicitStartupOptions(["--agent", "Beta", "hello"])).toEqual({ model: false, thinking: false });
	});
});
