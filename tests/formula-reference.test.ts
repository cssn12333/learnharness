import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-formula-ref-"));
process.env.LH_DATA_DIR = TMP_ROOT;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

const {
	FORMULA_REFERENCE_MODES,
	isFormulaReferenceMode,
	resolveSettings,
	resolvedFormulaReferenceMode,
	sanitizeUserSettings,
} = await import("../src/core/index.ts");
const {
	clampChatLevel,
	parseAgentSettingsBody,
	parseSettingsBody,
	validateChatSettings,
} = await import("../src/server/index.ts");
const { formulaReferenceRule } = await import("../src/agent/teacher-agent.ts");
const { composeFormulaReference } = await import("../components/settings/agent-section.tsx");

describe("3-mode question formula reference (off / sheet / exact)", () => {
	it("sanitizes formulaReference settings and validates modes strictly", () => {
		assert.deepEqual([...FORMULA_REFERENCE_MODES], ["off", "sheet", "exact"]);
		for (const mode of FORMULA_REFERENCE_MODES) {
			assert.equal(isFormulaReferenceMode(mode), true);
			assert.deepEqual(
				sanitizeUserSettings({ version: 1, agent: { formulaReference: { mode } } })?.agent?.formulaReference,
				{ mode },
			);
			assert.deepEqual(parseAgentSettingsBody({ formulaReference: { mode } }), {
				ok: true,
				settings: { formulaReference: { mode } },
			});
			assert.deepEqual(
				parseSettingsBody({ model: { provider: "openai", id: "gpt-4o" }, thinkingLevel: "medium", formulaMode: mode }),
				{
					ok: true,
					settings: { model: { provider: "openai", id: "gpt-4o" }, thinkingLevel: "medium", formulaMode: mode },
				},
			);
		}

		assert.equal(isFormulaReferenceMode("custom"), false);
		assert.equal(sanitizeUserSettings({ version: 1, agent: { formulaReference: { mode: "custom" } } })?.agent?.formulaReference, undefined);
		assert.deepEqual(sanitizeUserSettings({ version: 1, agent: { formulaReference: {} } })?.agent?.formulaReference, {});
		assert.equal(parseAgentSettingsBody({ formulaReference: "sheet" }).ok, false);
		assert.equal(parseAgentSettingsBody({ formulaReference: { mode: "bad" } }).ok, false);
		assert.equal(parseSettingsBody({ formulaMode: "bad" }).ok, false);
	});

	it("preserves formulaMode through clampChatLevel and resolves per-chat override -> global -> off", () => {
		const clamped = clampChatLevel(
			{ model: { provider: "openai", id: "gpt-4o" }, thinkingLevel: "high", formulaMode: "sheet" },
			null,
		);
		assert.equal(clamped.formulaMode, "sheet");

		const defaultEffective = resolveSettings({ version: 1 });
		assert.equal(resolvedFormulaReferenceMode(defaultEffective), "off");
		assert.equal(resolvedFormulaReferenceMode(defaultEffective, "exact"), "exact");

		const globalSheet = resolveSettings({ version: 1, agent: { formulaReference: { mode: "sheet" } } });
		assert.equal(resolvedFormulaReferenceMode(globalSheet), "sheet");
		assert.equal(resolvedFormulaReferenceMode(globalSheet, "off"), "off");
		assert.equal(resolvedFormulaReferenceMode(globalSheet, "exact"), "exact");
	});

	it("builds distinct prompt rules for off / sheet / exact without leaking answers", () => {
		assert.equal(formulaReferenceRule("off"), undefined);

		const sheetRule = formulaReferenceRule("sheet");
		assert.ok(sheetRule);
		assert.match(sheetRule, /2–4 relevant formulas/i);
		assert.match(sheetRule, /never.*indicate which formula/i);
		assert.match(sheetRule, /discrimination intact/i);

		const exactRule = formulaReferenceRule("exact");
		assert.ok(exactRule);
		assert.match(exactRule, /exact formula\(s\)/i);
		assert.match(exactRule, /symbol definitions/i);
		assert.match(exactRule, /Never reveal solution steps/i);
	});

	it("composeFormulaReference updates formulaReference while preserving sibling agent settings", () => {
		const prev = {
			workerRequestConcurrency: 3,
			bilingualTeaching: { enabled: true },
			tools: { research: false, quiz: true },
			prompts: { "teacher/05-method.md": true },
		};
		assert.deepEqual(composeFormulaReference(prev, "exact"), {
			...prev,
			formulaReference: { mode: "exact" },
		});
	});

	it("validateChatSettings allows changing formulaMode when chat model pin is unchanged from an unavailable provider", () => {
		const stored = { model: { provider: "chatgpt", id: "gpt-offline-pin" }, thinkingLevel: "medium" as const };
		const verdict = validateChatSettings({ ...stored, formulaMode: "sheet" }, stored);
		assert.deepEqual(verdict, { ok: true });

		// Switching to a NEW unavailable model still fails validation.
		const changedVerdict = validateChatSettings(
			{ model: { provider: "chatgpt", id: "gpt-other-missing" }, formulaMode: "sheet" },
			stored,
		);
		assert.equal(changedVerdict.ok, false);
	});
});
