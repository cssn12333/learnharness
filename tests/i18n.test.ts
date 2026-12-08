import React, { act, createElement } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { FACTORY_SETTINGS, sanitizeUserSettings } from "../src/core/settings.ts";
import { resolveSettings } from "../src/core/settings-resolution.ts";
import { parseGeneralSettingsBody } from "../src/server/settings-body.ts";
import { LocaleProvider, normalizeUiLocale, trLocale, useLocale } from "../components/i18n.tsx";
import { PhaseDivider } from "../components/phase-divider.tsx";
import { AbortTurnBody } from "../components/abort-turn-dialog.tsx";
import { UpdateSettings } from "../components/settings/update-settings.tsx";

describe("core & server locale settings", () => {
	it("defaults FACTORY_SETTINGS.general.language to 'en'", () => {
		assert.equal(FACTORY_SETTINGS.general.language, "en");
	});

	it("sanitizeUserSettings preserves valid language alongside autoUpdate and drops invalid values", () => {
		assert.deepEqual(
			sanitizeUserSettings({ version: 1, general: { autoUpdate: false, language: "zh" } })?.general,
			{ autoUpdate: false, language: "zh" },
		);
		assert.deepEqual(
			sanitizeUserSettings({ version: 1, general: { autoUpdate: true, language: "en" } })?.general,
			{ autoUpdate: true, language: "en" },
		);
		for (const bad of ["fr", "zh-CN", 123, null, true, {}]) {
			const out = sanitizeUserSettings({ version: 1, general: { autoUpdate: false, language: bad } });
			assert.deepEqual(out?.general, { autoUpdate: false }, String(bad));
		}
	});

	it("resolveSettings defaults general.language to 'en' and resolves 'zh' when set", () => {
		assert.equal(resolveSettings(null).general.language, "en");
		assert.equal(resolveSettings({ version: 1, general: {} }).general.language, "en");
		assert.equal(resolveSettings({ version: 1, general: { language: "zh" } }).general.language, "zh");
	});

	it("parseGeneralSettingsBody validates language on PUT /api/settings/general", () => {
		assert.deepEqual(parseGeneralSettingsBody({ language: "zh" }), { ok: true, settings: { language: "zh" } });
		assert.deepEqual(parseGeneralSettingsBody({ autoUpdate: false, language: "en" }), {
			ok: true,
			settings: { autoUpdate: false, language: "en" },
		});
		for (const bad of ["fr", "zh-TW", 42, null]) {
			const res = parseGeneralSettingsBody({ autoUpdate: true, language: bad });
			assert.equal(res.ok, false, String(bad));
		}
	});
});

describe("UI i18n helpers & SSR rendering", () => {
	it("normalizeUiLocale & trLocale behave predictably", () => {
		assert.equal(normalizeUiLocale("zh"), "zh");
		assert.equal(normalizeUiLocale("en"), "en");
		assert.equal(normalizeUiLocale("fr"), "en");
		assert.equal(normalizeUiLocale(undefined), "en");
		assert.equal(trLocale("en", "Cancel", "取消"), "Cancel");
		assert.equal(trLocale("zh", "Cancel", "取消"), "取消");
	});

	it("renders English outside <LocaleProvider> and Simplified Chinese inside <LocaleProvider initialLocale='zh'>", () => {
		const enPhase = renderToStaticMarkup(createElement(PhaseDivider, { phase: "plan", nodeCount: 3 }));
		assert.match(enPhase, /Plan · 3 nodes/);
		const zhPhase = renderToStaticMarkup(
			createElement(LocaleProvider, { initialLocale: "zh", children: createElement(PhaseDivider, { phase: "plan", nodeCount: 3 }) }),
		);
		assert.match(zhPhase, /规划 · 3 个节点/);

		const enAbort = renderToStaticMarkup(
			createElement(AbortTurnBody, { mode: "turn", onClose: () => {}, onConfirm: () => {} }),
		);
		assert.match(enAbort, /Abort this turn\?/);
		assert.match(enAbort, />Cancel</);
		assert.match(enAbort, />Abort</);

		const zhAbort = renderToStaticMarkup(
			createElement(LocaleProvider, {
				initialLocale: "zh",
				children: createElement(AbortTurnBody, { mode: "turn", onClose: () => {}, onConfirm: () => {} }),
			}),
		);
		assert.match(zhAbort, /中止本轮回答？/);
		assert.match(zhAbort, />取消</);
		assert.match(zhAbort, />中止</);

		const enUpdate = renderToStaticMarkup(
			createElement(UpdateSettings, { autoUpdate: false, onAutoUpdateChange: () => {}, version: "0.7.0", homepage: "https://example.invalid" }),
		);
		assert.match(enUpdate, /Version 0\.7\.0/);
		assert.match(enUpdate, /Release notes/);

		const zhUpdate = renderToStaticMarkup(
			createElement(LocaleProvider, {
				initialLocale: "zh",
				children: createElement(UpdateSettings, { autoUpdate: false, onAutoUpdateChange: () => {}, version: "0.7.0", homepage: "https://example.invalid" }),
			}),
		);
		assert.match(zhUpdate, /版本 0\.7\.0/);
		assert.match(zhUpdate, /发行说明/);
	});
});

describe("LocaleProvider.setLocale", () => {
	const originalWindow = (globalThis as { window?: unknown }).window;
	const originalDocument = (globalThis as { document?: unknown }).document;
	const originalCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
	const originalFetch = globalThis.fetch;
	let root: Root | undefined;
	let host: HTMLDivElement | undefined;

	afterEach(async () => {
		if (root) {
			await act(async () => { root?.unmount(); });
			root = undefined;
		}
		host?.remove();
		host = undefined;
		globalThis.fetch = originalFetch;
		if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
		else (globalThis as { window?: unknown }).window = originalWindow;
		if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
		else (globalThis as { document?: unknown }).document = originalDocument;
		if (originalCustomEvent === undefined) delete (globalThis as { CustomEvent?: unknown }).CustomEvent;
		else (globalThis as { CustomEvent?: unknown }).CustomEvent = originalCustomEvent;
	});

	it("preserves existing general.autoUpdate when updating language via PUT /api/settings/general", async () => {
		const dom = parseHTML("<html><head></head><body></body></html>");
		const electronLocales: string[] = [];
		Object.assign(globalThis, {
			window: Object.assign(dom.window, { lh: { setLocale: (loc: string) => electronLocales.push(loc) } }),
			document: dom.document,
			CustomEvent: dom.window.CustomEvent,
			IS_REACT_ACT_ENVIRONMENT: true,
		});

		const calls: { url: string; method: string; body: unknown }[] = [];
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = init?.method ?? "GET";
			if (url === "/api/settings" && method === "GET") {
				calls.push({ url, method, body: null });
				return Response.json({ settings: { general: { autoUpdate: false, language: "en" } } });
			}
			if (url === "/api/settings/general" && method === "PUT") {
				const parsed = typeof init?.body === "string" ? JSON.parse(init.body) : null;
				calls.push({ url, method, body: parsed });
				return Response.json({ ok: true });
			}
			throw new Error(`Unexpected fetch: ${method} ${url}`);
		};

		let switchResult = false;
		let capturedLocale = "";
		function Harness() {
			const { locale, setLocale } = useLocale();
			capturedLocale = locale;
			return createElement("button", {
				type: "button",
				"data-testid": "switch-zh",
				onClick: () => { void setLocale("zh").then((ok) => { switchResult = ok; }); },
			}, locale);
		}

		host = dom.document.createElement("div");
		dom.document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(createElement(LocaleProvider, { initialLocale: "en", children: createElement(Harness) }));
		});
		assert.equal(capturedLocale, "en");

		await act(async () => {
			(host!.querySelector('[data-testid="switch-zh"]') as HTMLElement).click();
			await new Promise((r) => setTimeout(r, 10));
		});

		assert.equal(switchResult, true);
		assert.equal(capturedLocale, "zh");
		assert.equal(dom.document.documentElement.lang, "zh-CN");
		assert.deepEqual(electronLocales, ["zh"]);
		assert.deepEqual(calls, [
			{ url: "/api/settings", method: "GET", body: null },
			{ url: "/api/settings/general", method: "PUT", body: { autoUpdate: false, language: "zh" } },
		]);
	});

	it("aborts and rolls back without overwriting general settings if GET /api/settings fails", async () => {
		const dom = parseHTML("<html><head></head><body></body></html>");
		Object.assign(globalThis, {
			window: Object.assign(dom.window, { lh: { setLocale: () => {} } }),
			document: dom.document,
			CustomEvent: dom.window.CustomEvent,
			IS_REACT_ACT_ENVIRONMENT: true,
		});

		const calls: string[] = [];
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = init?.method ?? "GET";
			calls.push(`${method} ${url}`);
			if (url === "/api/settings" && method === "GET") {
				return new Response("upstream error", { status: 500 });
			}
			throw new Error(`Unexpected PUT after failed pre-read: ${method} ${url}`);
		};

		let switchResult: boolean | null = null;
		let capturedLocale = "";
		function Harness() {
			const { locale, setLocale } = useLocale();
			capturedLocale = locale;
			return createElement("button", {
				type: "button",
				"data-testid": "switch-zh",
				onClick: () => { void setLocale("zh").then((ok) => { switchResult = ok; }); },
			}, locale);
		}

		host = dom.document.createElement("div");
		dom.document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(createElement(LocaleProvider, { initialLocale: "en", children: createElement(Harness) }));
		});
		await act(async () => {
			(host!.querySelector('[data-testid="switch-zh"]') as HTMLElement).click();
			await new Promise((r) => setTimeout(r, 10));
		});

		assert.equal(switchResult, false);
		assert.equal(capturedLocale, "en");
		assert.deepEqual(calls, ["GET /api/settings"]);
	});
});
