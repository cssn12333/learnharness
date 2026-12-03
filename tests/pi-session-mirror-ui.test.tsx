import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { PiSessionMirrorSettings } from "../components/settings/pi-session-mirror-status.tsx";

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

describe("PiSessionMirrorSettings UI", () => {
	it("loads mirror status, toggles auto-sync via PUT, and triggers manual sync via POST", async () => {
		const ssr = renderToStaticMarkup(<PiSessionMirrorSettings />);
		assert.match(ssr, /CC Switch \/ Pi Usage Sync/);

		let enabled = true;
		const calls: string[] = [];
		globalThis.fetch = (async (url, init) => {
			calls.push(`${init?.method ?? "GET"} ${url}`);
			if (url === "/api/pi-session-mirror" && (!init?.method || init.method === "GET")) {
				return Response.json({ enabled, targetDir: "/home/u/.pi/agent/sessions/learnharness", mirroredFiles: 2 });
			}
			if (url === "/api/pi-session-mirror" && init?.method === "PUT") {
				enabled = JSON.parse(String(init.body)).enabled;
				return Response.json({ enabled, mirroredFiles: 2 });
			}
			if (url === "/api/pi-session-mirror" && init?.method === "POST") {
				return Response.json({ ok: true, chatsScanned: 2, chatsUpdated: 1, entriesAppended: 5, mirroredFiles: 2 });
			}
			return Response.json({});
		}) as typeof fetch;

		await mount(<PiSessionMirrorSettings />);
		const toggle = document.querySelector<HTMLButtonElement>('[data-testid="toggle-pi-session-mirror"]')!;
		const syncBtn = document.querySelector<HTMLButtonElement>('[data-testid="pi-session-mirror-sync"]')!;
		assert.equal(toggle.getAttribute("aria-checked"), "true");

		await act(async () => toggle.click());
		assert.equal(toggle.getAttribute("aria-checked"), "false");

		await act(async () => syncBtn.click());
		assert.match(document.querySelector('[data-testid="pi-session-mirror-message"]')?.textContent ?? "", /5 new entries/);
		assert.equal(calls.includes("PUT /api/pi-session-mirror"), true);
		assert.equal(calls.includes("POST /api/pi-session-mirror"), true);
	});
});
