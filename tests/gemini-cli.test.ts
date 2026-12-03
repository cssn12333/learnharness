import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { describe, it } from "node:test";
import { Type } from "typebox";
import type { Api, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { UserSettings } from "../src/core/settings.ts";
import { inspectGeminiAuth, logoutGeminiCli } from "../src/agent/gemini-cli/auth.ts";
import { resolveGeminiLaunch } from "../src/agent/gemini-cli/binary.ts";
import { parseGeminiCliLine } from "../src/agent/gemini-cli/cli-events.ts";
import { GEMINI_CLI_API, GEMINI_CLI_PROVIDER, GeminiCliError } from "../src/agent/gemini-cli/constants.ts";
import { inspectGeminiInstallation } from "../src/agent/gemini-cli/installation.ts";
import { createGeminiCliProvider, GEMINI_CLI_MODELS } from "../src/agent/gemini-cli/provider.ts";
import { createGeminiCliStreamFunction } from "../src/agent/gemini-cli/stream.ts";
import { createGeminiToolBridge } from "../src/agent/gemini-cli/tool-bridge.ts";
import { toGeminiInput } from "../src/agent/gemini-cli/transcript.ts";
import { geminiCliAuthResponse, geminiCliGetResponse, geminiCliPutResponse } from "../src/server/gemini-cli.ts";

function fakeChild(onStdinEnd: (written: string, emitStdout: (line: string) => void, emitStderr: (msg: string) => void, close: (code: number) => void) => void) {
	const emitter = new EventEmitter();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	let chunks = "";
	const stdin = new Writable({
		write(chunk, _enc, cb) {
			chunks += chunk.toString();
			cb();
		},
		final(cb) {
			cb();
			queueMicrotask(() => {
				onStdinEnd(
					chunks,
					(line) => stdout.write(`${line}\n`),
					(msg) => stderr.write(msg),
					(code) => {
						stdout.end();
						stderr.end();
						emitter.emit("close", code);
					},
				);
			});
		},
	});
	return Object.assign(emitter, {
		stdout,
		stderr,
		stdin,
		kill: () => true,
	}) as unknown as ChildProcessWithoutNullStreams;
}

describe("Gemini CLI official binary, auth, MCP bridge, streaming & HTTP", () => {
	it("resolves gemini launch spec cleanly across Windows npm and POSIX paths", () => {
		const winHome = "C:\\Users\\u";
		const npmPkg = `${winHome}\\AppData\\Roaming\\npm\\node_modules\\@google\\gemini-cli`;
		const entry = `${npmPkg}\\dist\\index.js`;
		const pkgJson = `${npmPkg}\\package.json`;
		const files = new Set([pkgJson, entry]);
		const execs = new Set(["C:\\Program Files\\nodejs\\node.exe"]);

		const launch = resolveGeminiLaunch({
			env: { PATH: "", APPDATA: `${winHome}\\AppData\\Roaming` },
			platform: "win32",
			homeDir: winHome,
			isExecutable: (p) => execs.has(p),
			isFile: (p) => files.has(p),
			readText: () => JSON.stringify({ bin: { gemini: "./dist/index.js" } }),
		});
		assert.deepEqual(launch, {
			command: "C:\\Program Files\\nodejs\\node.exe",
			prefixArgs: [entry],
			displayPath: entry,
		});

		const posixLaunch = resolveGeminiLaunch({
			env: { PATH: "/usr/local/bin" },
			platform: "linux",
			homeDir: "/home/u",
			isExecutable: (p) => p === "/usr/local/bin/gemini",
		});
		assert.deepEqual(posixLaunch, {
			command: "/usr/local/bin/gemini",
			prefixArgs: [],
			displayPath: "/usr/local/bin/gemini",
		});
	});

	it("inspectGeminiInstallation parses semver cleanly", async () => {
		const launch = { command: "/usr/bin/gemini", prefixArgs: [], displayPath: "/usr/bin/gemini" };
		assert.deepEqual(await inspectGeminiInstallation(() => null), {
			state: "not-found",
			version: null,
			minimumVersion: "0.1.0",
		});
		assert.deepEqual(
			await inspectGeminiInstallation(() => launch, async () => "v0.24.0\n"),
			{ state: "meets-minimum", version: "0.24.0", minimumVersion: "0.1.0" },
		);
		assert.deepEqual(
			await inspectGeminiInstallation(() => launch, async () => "0.0.5"),
			{ state: "update-required", version: "0.0.5", minimumVersion: "0.1.0" },
		);
	});

	it("inspectGeminiAuth detects local ~/.gemini OAuth credentials without exposing secrets and supports logout", () => {
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "lh-gemini-auth-"));
		try {
			const geminiDir = path.join(tempHome, ".gemini");
			fs.mkdirSync(geminiDir, { recursive: true });
			assert.deepEqual(inspectGeminiAuth({ env: {}, homeDir: tempHome }), { loggedIn: false, authMethod: "none" });

			fs.writeFileSync(path.join(geminiDir, "oauth_creds.json"), JSON.stringify({ refresh_token: "secret-rt", access_token: "secret-at" }));
			fs.writeFileSync(path.join(geminiDir, "google_accounts.json"), JSON.stringify({ active: "learner@gmail.com", old: [] }));

			const oauthStatus = inspectGeminiAuth({ env: {}, homeDir: tempHome });
			assert.deepEqual(oauthStatus, { loggedIn: true, authMethod: "google-oauth", email: "learner@gmail.com" });
			assert.equal(JSON.stringify(oauthStatus).includes("secret-rt"), false);

			const loggedOut = logoutGeminiCli({ env: {}, homeDir: tempHome });
			assert.equal(loggedOut.ok, true);
			assert.deepEqual(loggedOut.auth, { loggedIn: false, authMethod: "none" });
			assert.equal(fs.existsSync(path.join(geminiDir, "oauth_creds.json")), false);

			assert.deepEqual(
				inspectGeminiAuth({ env: { GEMINI_API_KEY: "AIza-fake" }, homeDir: tempHome }),
				{ loggedIn: true, authMethod: "api-key" },
			);
			assert.deepEqual(
				inspectGeminiAuth({ env: { GOOGLE_GENAI_USE_VERTEXAI: "true", GOOGLE_CLOUD_PROJECT: "my-proj" }, homeDir: tempHome }),
				{ loggedIn: true, authMethod: "vertex-ai" },
			);
		} finally {
			fs.rmSync(tempHome, { recursive: true, force: true });
		}
	});

	it("parseGeminiCliLine parses stream-json events and ignores non-JSON startup banners", () => {
		assert.equal(parseGeminiCliLine("Loaded cached credentials."), null);
		assert.deepEqual(
			parseGeminiCliLine('{"type":"init","session_id":"s1","model":"gemini-2.5-pro"}'),
			{ type: "init", sessionId: "s1", model: "gemini-2.5-pro" },
		);
		assert.equal(parseGeminiCliLine('{"type":"message","role":"user","content":"echo"}'), null);
		assert.deepEqual(
			parseGeminiCliLine('{"type":"message","role":"assistant","content":"你好","delta":true}'),
			{ type: "textDelta", text: "你好", delta: true },
		);
		assert.deepEqual(
			parseGeminiCliLine('{"type":"tool_use","tool_name":"quiz","tool_id":"t1","parameters":{"question":"1+1?"}}'),
			{ type: "toolUse", id: "t1", name: "quiz", arguments: { question: "1+1?" } },
		);
		assert.deepEqual(
			parseGeminiCliLine('{"type":"result","status":"success","stats":{"input_tokens":12,"output_tokens":8,"cached":4}}'),
			{ type: "result", status: "success", usage: { input: 12, output: 8, cacheRead: 4 } },
		);
	});

	it("createGeminiToolBridge enforces Bearer token auth and dispatches MCP tools/call", async () => {
		let calls = 0;
		const bridge = await createGeminiToolBridge(
			[{ name: "save_lesson_note", description: "Save note", parameters: Type.Object({ title: Type.String() }) }],
			{ onCall: () => { calls++; }, onError: () => {} },
		);
		try {
			const cfg = JSON.parse(bridge.settingsJson) as {
				mcpServers: { learnharness: { httpUrl: string; headers: { Authorization: string }; trust: boolean } };
				tools: { core: string[] };
			};
			assert.deepEqual(cfg.tools.core, []);
			assert.equal(cfg.mcpServers.learnharness.trust, true);
			const url = cfg.mcpServers.learnharness.httpUrl;
			const authHeader = cfg.mcpServers.learnharness.headers.Authorization;

			const unauth = await fetch(url, { method: "POST", body: "{}" });
			assert.equal(unauth.status, 401);

			const initRes = await fetch(url, {
				method: "POST",
				headers: {
					Authorization: authHeader,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
				}),
			});
			assert.equal(initRes.status, 200);
			const mcpSessionId = initRes.headers.get("mcp-session-id") ?? "";

			const callPromise = fetch(url, {
				method: "POST",
				headers: {
					Authorization: authHeader,
					"mcp-session-id": mcpSessionId,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "save_lesson_note", arguments: { title: "Lesson 1" } },
				}),
			});

			const pending = await bridge.waitForToolCalls(1);
			assert.equal(calls, 1);
			assert.equal(pending[0]?.name, "save_lesson_note");
			assert.deepEqual(pending[0]?.arguments, { title: "Lesson 1" });

			const toolResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: pending[0]!.id,
				toolName: "save_lesson_note",
				content: [{ type: "text", text: "saved ok" }],
				details: {},
				isError: false,
				timestamp: Date.now(),
			};
			bridge.resolveToolCall(pending[0]!, toolResult);

			const callRes = await callPromise;
			assert.equal(callRes.status, 200);
			const callBody = await callRes.text();
			assert.ok(callBody.includes("saved ok"));
		} finally {
			await bridge.close();
		}
	});

	it("createGeminiCliStreamFunction streams assistant text, handles tool call round-trip, and maps auth errors", async () => {
		const provider = createGeminiCliProvider(createGeminiCliStreamFunction((_args, options) => {
			assert.ok(options.env.GEMINI_SYSTEM_MD && fs.existsSync(options.env.GEMINI_SYSTEM_MD));
			assert.ok(fs.existsSync(path.join(options.cwd, ".gemini", "settings.json")));
			return fakeChild((_written, emitStdout, _emitStderr, close) => {
				emitStdout('{"type":"init","session_id":"g1","model":"gemini-2.5-pro"}');
				emitStdout('{"type":"message","role":"assistant","content":"第一段","delta":true}');
				emitStdout('{"type":"message","role":"assistant","content":"完成。","delta":true}');
				emitStdout('{"type":"result","status":"success","stats":{"input_tokens":10,"output_tokens":5,"cached":2}}');
				close(0);
			});
		}));

		const model = GEMINI_CLI_MODELS.find((m) => m.id === "gemini-2.5-pro")! as Model<Api>;
		const ctx = normalizeContext({
			systemPrompt: "Tutor prompt",
			messages: [{ role: "user", content: "讲一下电导率", timestamp: 1 }],
			tools: [],
		});
		assert.equal(toGeminiInput(ctx.messages).prompt, "讲一下电导率");

		const events: unknown[] = [];
		for await (const ev of provider.streamSimple(model, ctx, {})) events.push(ev);
		const done = events.find((e): e is { type: "done"; message: { content: Array<{ text?: string }>; usage: { totalTokens: number } } } =>
			typeof e === "object" && e !== null && (e as { type?: string }).type === "done");
		assert.ok(done);
		assert.equal(done.message.content[0]?.text, "第一段完成。");
		assert.equal(done.message.usage.totalTokens, 17);

		// Auth failure mapping
		const failProvider = createGeminiCliProvider(createGeminiCliStreamFunction(() =>
			fakeChild((_written, _out, emitStderr, close) => {
				emitStderr("Error: User is not logged in. Run interactive gemini to login.");
				close(1);
			})));
		const errEvents: Array<{ type: string; error?: { errorMessage?: string } }> = [];
		for await (const ev of failProvider.streamSimple(model, ctx, {})) {
			errEvents.push(ev as { type: string; error?: { errorMessage?: string } });
		}
		assert.equal(errEvents.at(-1)?.type, "error");
		assert.equal(errEvents.at(-1)?.error?.errorMessage, GeminiCliError.NotSignedIn);
	});

	it("createGeminiCliStreamFunction admits MCP tool calls and continues live child after toolResult", async () => {
		let seenToolResponseBody = "";
		const model: Model<Api> = {
			id: "gemini-2.5-flash",
			name: "Gemini 2.5 Flash",
			api: GEMINI_CLI_API,
			provider: GEMINI_CLI_PROVIDER,
			baseUrl: "",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		};
		const streamFn = createGeminiCliStreamFunction((_args, options) =>
			fakeChild((_written, emitStdout, _emitStderr, close) => {
				const rawSettings = fs.readFileSync(path.join(options.cwd, ".gemini", "settings.json"), "utf8");
				const parsed = JSON.parse(rawSettings) as {
					mcpServers: { learnharness: { httpUrl: string; headers: { Authorization: string } } };
				};
				const { httpUrl, headers } = parsed.mcpServers.learnharness;
				void (async () => {
					const init = await fetch(httpUrl, {
						method: "POST",
						headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
						body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gemini", version: "1" } } }),
					});
					const sid = init.headers.get("mcp-session-id") ?? "";
					emitStdout('{"type":"tool_use","tool_name":"save_lesson_note","tool_id":"g_call_1","parameters":{"title":"Lec 1"}}');
					const res = await fetch(httpUrl, {
						method: "POST",
						headers: { ...headers, "mcp-session-id": sid, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
						body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "save_lesson_note", arguments: { title: "Lec 1" } } }),
					});
					seenToolResponseBody = await res.text();
					emitStdout('{"type":"message","role":"assistant","content":"笔记已存好。","delta":true}');
					emitStdout('{"type":"result","status":"success","stats":{"input_tokens":5,"output_tokens":3,"cached":0}}');
					close(0);
				})();
			}));

		const tools = [{ name: "save_lesson_note", description: "Save note", parameters: Type.Object({ title: Type.String() }) }];
		const ctx1 = normalizeContext({
			systemPrompt: "Sys",
			messages: [{ role: "user", content: "结束本节", timestamp: 1 }],
			tools,
		});
		let toolCallMsg: unknown;
		for await (const ev of streamFn(model, ctx1, { sessionId: "chat_mcp_1" })) {
			if (ev.type === "done") toolCallMsg = ev.message;
		}
		const call = (toolCallMsg as { content: Array<{ type: string; id: string; name: string }> }).content[0]!;
		assert.equal(call.type, "toolCall");
		assert.equal(call.name, "save_lesson_note");

		const ctx2 = normalizeContext({
			systemPrompt: "Sys",
			messages: [
				{ role: "user", content: "结束本节", timestamp: 1 },
				toolCallMsg as Parameters<typeof normalizeContext>[0]["messages"][number],
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: "save_lesson_note",
					content: [{ type: "text", text: "note_written_path" }],
					details: {},
					isError: false,
					timestamp: 2,
				},
			],
			tools,
		});
		let finalMsg: { content: Array<{ text?: string }>; stopReason: string } | undefined;
		for await (const ev of streamFn(model, ctx2, { sessionId: "chat_mcp_1" })) {
			if (ev.type === "done") finalMsg = ev.message as typeof finalMsg;
		}
		assert.ok(seenToolResponseBody.includes("note_written_path"));
		assert.equal(finalMsg?.stopReason, "stop");
		assert.equal(finalMsg?.content[0]?.text, "笔记已存好。");
	});

	it("Gemini CLI HTTP endpoints enforce same-origin, header intent, and trusted mutation boundaries", async () => {
		const crossGet = await geminiCliGetResponse(
			new Request("http://localhost:3000/api/gemini-cli", { headers: { origin: "https://evil.invalid", "x-learnharness-gemini-cli": "1" } }),
		);
		assert.equal(crossGet.status, 403);

		let saved: unknown;
		const putOk = await geminiCliPutResponse(
			new Request("http://localhost:3000/api/gemini-cli", {
				method: "PUT",
				headers: { origin: "http://localhost:3000", "x-learnharness-gemini-cli": "1", "content-type": "application/json" },
				body: JSON.stringify({ enabled: true }),
			}),
			{
				trustedMutation: () => true,
				readRecord: () => ({ version: 1 }),
				writeRecord: (next) => { saved = next; return next as UserSettings; },
			},
		);
		assert.equal(putOk.status, 200);
		assert.deepEqual(saved, { version: 1, geminiCli: { enabled: true } });

		const postLogin = await geminiCliAuthResponse(
			new Request("http://localhost:3000/api/gemini-cli/auth", {
				method: "POST",
				headers: { origin: "http://localhost:3000", "x-learnharness-gemini-cli": "1", "content-type": "application/json" },
				body: JSON.stringify({ action: "login" }),
			}),
			{
				enabled: () => true,
				trustedMutation: () => true,
				inspect: async () => ({ state: "meets-minimum", version: "0.24.0", minimumVersion: "0.1.0" }),
				launchLogin: () => ({ ok: true, alreadyLoggedIn: true, auth: { loggedIn: true, authMethod: "google-oauth", email: "me@gmail.com" } }),
			},
		);
		assert.equal(postLogin.status, 200);
		assert.equal(((await postLogin.json()) as { auth?: { email?: string } }).auth?.email, "me@gmail.com");
	});
});
