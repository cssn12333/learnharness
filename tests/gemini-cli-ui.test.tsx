import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { ClaudeCodeInstallationStatus } from "../components/settings/claude-code-status.tsx";
import { GeminiCliInstallationStatus } from "../components/settings/gemini-cli-status.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
});

async function mount(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root!.render(node));
}

describe("GeminiCliInstallationStatus and ClaudeCodeInstallationStatus auth UI", () => {
	it("GeminiCliInstallationStatus starts collapsed off by default and shows reused Google login + sign out", async () => {
		const ssr = renderToStaticMarkup(<GeminiCliInstallationStatus />);
		assert.match(ssr, /Gemini CLI/);
		assert.match(ssr, /aria-checked="false"/);
		assert.equal(ssr.includes("Check again"), false);

		let enabled = false;
		let loggedIn = true;
		const calls: string[] = [];
		globalThis.fetch = (async (url, init) => {
			calls.push(`${init?.method ?? "GET"} ${url}`);
			if (url === "/api/settings") {
				return Response.json({ settings: { version: 1, geminiCli: { enabled } } });
			}
			if (url === "/api/gemini-cli" && init?.method === "PUT") {
				enabled = JSON.parse(String(init.body)).enabled;
				return Response.json({ settings: { version: 1, geminiCli: { enabled } } });
			}
			if (url === "/api/gemini-cli") {
				return Response.json({
					state: "meets-minimum",
					version: "0.24.0",
					minimumVersion: "0.1.0",
					auth: loggedIn
						? { loggedIn: true, authMethod: "google-oauth", email: "user@gmail.com" }
						: { loggedIn: false, authMethod: "none" },
				});
			}
			if (url === "/api/gemini-cli/auth") {
				const action = JSON.parse(String(init?.body)).action;
				if (action === "logout") loggedIn = false;
				return Response.json({
					ok: true,
					...(action === "login" ? { launched: true } : {}),
					auth: { loggedIn, authMethod: loggedIn ? "google-oauth" : "none" },
				});
			}
			return Response.json({ models: [] });
		}) as typeof fetch;

		await mount(<GeminiCliInstallationStatus />);
		const toggle = document.querySelector<HTMLButtonElement>('[data-testid="toggle-gemini-cli"]')!;
		assert.equal(toggle.getAttribute("aria-checked"), "false");

		await act(async () => toggle.click());
		assert.equal(toggle.getAttribute("aria-checked"), "true");
		assert.match(document.body.textContent ?? "", /0\.24\.0/);
		assert.match(document.body.textContent ?? "", /user@gmail\.com/);
		const signOutBtn = document.querySelector<HTMLButtonElement>('[data-testid="gemini-cli-sign-out"]')!;
		assert.ok(signOutBtn);

		await act(async () => signOutBtn.click());
		const signInBtn = document.querySelector<HTMLButtonElement>('[data-testid="gemini-cli-sign-in"]')!;
		assert.ok(signInBtn);
		assert.equal(calls.includes("POST /api/gemini-cli/auth"), true);
	});

	it("ClaudeCodeInstallationStatus renders Sign in button when auth.loggedIn is false and Signed in when true", async () => {
		let loggedIn = false;
		globalThis.fetch = (async (url, init) => {
			if (url === "/api/settings") return Response.json({ settings: { version: 1, claudeCode: { enabled: true } } });
			if (url === "/api/claude-code") {
				return Response.json({
					state: "meets-minimum",
					version: "2.1.329",
					minimumVersion: "2.1.259",
					auth: { loggedIn, authMethod: loggedIn ? "claude.ai" : "none" },
				});
			}
			if (url === "/api/claude-code/auth") {
				const action = JSON.parse(String(init?.body)).action;
				loggedIn = action === "login";
				return Response.json({ ok: true, auth: { loggedIn, authMethod: loggedIn ? "claude.ai" : "none" } });
			}
			return Response.json({ models: [] });
		}) as typeof fetch;

		await mount(<ClaudeCodeInstallationStatus />);
		const signInBtn = document.querySelector<HTMLButtonElement>('[data-testid="claude-code-sign-in"]')!;
		assert.ok(signInBtn);

		await act(async () => signInBtn.click());
		assert.ok(document.querySelector('[data-testid="claude-code-reauth"]'));
		assert.ok(document.querySelector('[data-testid="claude-code-sign-out"]'));
	});
});
