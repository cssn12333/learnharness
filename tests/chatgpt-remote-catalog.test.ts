import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { AUTH_PROVIDER_ENV_VARS } from "../src/core/auth-keys.ts";
import type { ModelCatalogRefreshResponse } from "../src/core/contracts/models.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chatgpt-remote-catalog-"));
process.env.LH_DATA_DIR = scratch;
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
for (const key of AUTH_PROVIDER_ENV_VARS) delete process.env[key];

const savedSend = Object.getOwnPropertyDescriptor(process, "send");
const savedConnected = Object.getOwnPropertyDescriptor(process, "connected");
const savedDesktopMarker = process.env.LH_DESKTOP_SERVER;
const savedDesktopSecret = process.env.LH_DESKTOP_API_SECRET;
const savedPath = process.env.PATH;
const savedHome = process.env.HOME;
const savedUserProfile = process.env.USERPROFILE;
const savedAppData = process.env.APPDATA;
const savedLocalAppData = process.env.LOCALAPPDATA;

let connected = true;
let offers: { id: string; name: string }[] = [{ id: "gpt-6.3-test", name: "GPT-6.3 Test (ChatGPT)" }];
let revision = 1;

before(() => {
	process.env.LH_DESKTOP_SERVER = "1";
	process.env.LH_DESKTOP_API_SECRET = "c".repeat(64);
	Object.defineProperty(process, "connected", { configurable: true, value: true });
	Object.defineProperty(process, "send", {
		configurable: true,
		value: (msg: { channel?: string; id?: string; op?: string }, cb?: () => void) => {
			cb?.();
			if (msg?.channel === "lh:subscriptions" && msg.op === "snapshot" && msg.id) {
				queueMicrotask(() => {
					(process.emit as (name: string, value: unknown) => boolean)("message", {
						channel: "lh:subscriptions",
						id: msg.id,
						op: "snapshot",
						ok: true,
						value: { statuses: [], models: {} },
					});
				});
				return true;
			}
			if (msg?.channel !== "lh:chatgpt" || !msg.id) return true;
			const status = connected
				? {
						available: true,
						pending: false,
						allowBackgroundUse: true,
						activeId: "acct-1",
						accounts: [{ id: "acct-1", email: "user@example.com", registration: "reg-1", connected: true, planEnabled: true, canSignInAgain: false }],
						error: null,
						catalogError: null,
					}
				: {
						available: true,
						pending: false,
						allowBackgroundUse: true,
						activeId: null,
						accounts: [],
						error: null,
						catalogError: null,
					};
			const stamp = { epoch: 1, authorityRevision: 1, revision: ++revision };
			queueMicrotask(() => {
				if (msg.op === "status") {
					(process.emit as (name: string, value: unknown) => boolean)("message", {
						channel: "lh:chatgpt",
						id: msg.id,
						op: "status",
						ok: true,
						value: { ...stamp, status },
					});
				} else if (msg.op === "models") {
					(process.emit as (name: string, value: unknown) => boolean)("message", {
						channel: "lh:chatgpt",
						id: msg.id,
						op: "models",
						ok: true,
						value: { ...stamp, status, accountId: connected ? "acct-1" : null, models: connected ? offers : [] },
					});
				}
			});
			return true;
		},
	});
});

after(() => {
	delete process.env.OPENAI_API_KEY;
	if (savedDesktopMarker === undefined) delete process.env.LH_DESKTOP_SERVER;
	else process.env.LH_DESKTOP_SERVER = savedDesktopMarker;
	if (savedDesktopSecret === undefined) delete process.env.LH_DESKTOP_API_SECRET;
	else process.env.LH_DESKTOP_API_SECRET = savedDesktopSecret;
	if (savedSend) Object.defineProperty(process, "send", savedSend);
	else delete (process as { send?: unknown }).send;
	if (savedConnected) Object.defineProperty(process, "connected", savedConnected);
	else delete (process as { connected?: boolean }).connected;
	process.env.PATH = savedPath;
	if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
	if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
	if (savedAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = savedAppData;
	if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLocalAppData;
	fs.rmSync(scratch, { recursive: true, force: true });
});

const { POST } = await import("../app/api/models/route.ts");
const { piEngineForSpec } = await import("../src/agent/models.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { SETTINGS_FILE } = await import("../config.ts");

const syntheticGptRow = {
	id: "gpt-6.3-test",
	name: "GPT-6.3 Test",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	input: ["text", "image"],
	reasoning: true,
	thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
	cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
	contextWindow: 272_000,
	maxTokens: 128_000,
	compat: { supportsStrictMode: true, supportsMidConvoEffort: true },
};

test("POST /api/models pulls pi.dev OpenAI models for ChatGPT-only accounts before GET and exposes zero openai key entries", async (t) => {
	connected = true;
	offers = [{ id: "gpt-6.3-test", name: "GPT-6.3 Test (ChatGPT)" }];
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: URL) => {
		requests.push(url.href);
		return Response.json({ models: [syntheticGptRow] });
	});

	const res = await POST();
	assert.equal(res.status, 200);
	const payload = (await res.json()) as ModelCatalogRefreshResponse;
	assert.equal(payload.outcome, "updated");
	assert.deepEqual(requests, ["https://pi.dev/api/models/providers/openai?types=chat"]);
	const entry = payload.catalog.models.find((m) => m.provider === "chatgpt" && m.id === "gpt-6.3-test");
	assert.ok(entry, "newly refreshed OpenAI model offered by ChatGPT account must appear under chatgpt");
	assert.deepEqual(entry.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(payload.catalog.models.some((m) => m.provider === "openai"), false);

	const engine = piEngineForSpec({ provider: "chatgpt", id: "gpt-6.3-test" });
	assert.equal(engine.model.provider, "chatgpt");
	assert.equal(engine.model.contextWindow, 272_000);
});

test("POST /api/models deduplicates openai shard fetches when both OPENAI_API_KEY and ChatGPT are connected", async (t) => {
	connected = true;
	process.env.OPENAI_API_KEY = "synthetic-openai-key";
	try {
		const requests: string[] = [];
		t.mock.method(globalThis, "fetch", async (url: URL) => {
			requests.push(url.href);
			return Response.json({ models: [syntheticGptRow] });
		});
		const res = await POST();
		assert.equal(res.status, 200);
		assert.deepEqual(requests, ["https://pi.dev/api/models/providers/openai?types=chat"]);
	} finally {
		delete process.env.OPENAI_API_KEY;
	}
});

test("POST /api/models recognizes Antigravity CLI without returning no-providers when ChatGPT and API keys are disconnected", async (t) => {
	connected = false;
	const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agy-route-"));
	fs.writeFileSync(path.join(fakeBin, process.platform === "win32" ? "agy.exe" : "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	process.env.PATH = fakeBin;
	process.env.HOME = fakeBin;
	process.env.USERPROFILE = fakeBin;
	process.env.APPDATA = fakeBin;
	process.env.LOCALAPPDATA = fakeBin;
	writeSettings({ version: 1, antigravityCli: { enabled: true } });

	try {
		t.mock.method(globalThis, "fetch", async () => {
			throw new Error("should not call pi.dev when no pi.dev shard provider is connected");
		});
		const res = await POST();
		assert.equal(res.status, 200);
		const payload = (await res.json()) as ModelCatalogRefreshResponse;
		assert.notEqual(payload.outcome, "no-providers");
		assert.ok(["updated", "unchanged"].includes(payload.outcome));
		assert.ok(payload.catalog.models.some((m) => m.provider === "antigravity-cli"));
	} finally {
		fs.rmSync(SETTINGS_FILE, { force: true });
		fs.rmSync(fakeBin, { recursive: true, force: true });
	}
});

test("POST /api/models still refreshes local Antigravity CLI when pi.dev fails, but returns 502 if only API shards fail", async (t) => {
	connected = false;
	process.env.OPENAI_API_KEY = "synthetic-openai-key";
	const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agy-fallback-"));
	fs.writeFileSync(path.join(fakeBin, process.platform === "win32" ? "agy.exe" : "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	process.env.PATH = fakeBin;
	process.env.HOME = fakeBin;
	process.env.USERPROFILE = fakeBin;
	process.env.APPDATA = fakeBin;
	process.env.LOCALAPPDATA = fakeBin;
	writeSettings({ version: 1, antigravityCli: { enabled: true } });

	try {
		t.mock.method(globalThis, "fetch", async () => {
			throw new Error("simulated pi.dev outage");
		});
		const partialRes = await POST();
		assert.equal(partialRes.status, 200);
		const partialBody = (await partialRes.json()) as ModelCatalogRefreshResponse;
		assert.ok(partialBody.catalog.models.some((m) => m.provider === "antigravity-cli"));

		// Without any local refreshable provider, pi.dev failure returns 502.
		writeSettings({ version: 1, antigravityCli: { enabled: false } });
		const failRes = await POST();
		assert.equal(failRes.status, 502);
	} finally {
		delete process.env.OPENAI_API_KEY;
		fs.rmSync(SETTINGS_FILE, { force: true });
		fs.rmSync(fakeBin, { recursive: true, force: true });
	}
});
