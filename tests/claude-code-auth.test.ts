import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, it } from "node:test";
import {
	parseClaudeAuthOutput,
	readClaudeAuthStatus,
	runClaudeAuthLogout,
	startClaudeAuthLogin,
	type ExecFileFn,
} from "../src/agent/claude-code/auth.ts";
import { resolveClaudeBinary } from "../src/agent/claude-code/binary.ts";
import { claudeCodeAuthResponse, claudeCodeInstallationStatus } from "../src/server/claude-code.ts";

class FakeChild extends EventEmitter {
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	stdin = null;
	killed = false;
	kill(): boolean {
		this.killed = true;
		queueMicrotask(() => this.emit("close", null));
		return true;
	}
}

describe("Claude Code Windows npm binary discovery and official auth", () => {
	it("discovers npm global claude.exe under node_modules/@anthropic-ai/claude-code/bin on Windows", () => {
		const winHome = "C:\\Users\\u";
		const npmExe = `${winHome}\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
		const found = new Set([`${winHome}\\AppData\\Roaming\\npm\\claude.cmd`, npmExe]);
		assert.equal(
			resolveClaudeBinary({
				env: { PATH: "C:\\tools", APPDATA: `${winHome}\\AppData\\Roaming` },
				platform: "win32",
				homeDir: winHome,
				isExecutable: (p) => found.has(p),
			}),
			npmExe,
		);

		const customExe = "D:\\npm-global\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
		assert.equal(
			resolveClaudeBinary({
				env: { PATH: "", npm_config_prefix: "D:\\npm-global" },
				platform: "win32",
				homeDir: winHome,
				isExecutable: (p) => p === customExe,
			}),
			customExe,
		);
	});

	it("parses `claude auth status` JSON safely for logged-in and logged-out states", () => {
		assert.deepEqual(
			parseClaudeAuthOutput(JSON.stringify({
				loggedIn: true,
				authMethod: "claude.ai",
				email: "student@example.com",
				subscriptionType: "max",
				orgName: "Personal",
				secretToken: "must-never-leak",
			})),
			{
				loggedIn: true,
				authMethod: "claude.ai",
				email: "student@example.com",
				subscriptionType: "max",
				orgName: "Personal",
			},
		);
		assert.deepEqual(
			parseClaudeAuthOutput('{"loggedIn":false,"authMethod":"none"}'),
			{ loggedIn: false, authMethod: "none" },
		);
		assert.equal(parseClaudeAuthOutput("not json"), null);
	});

	it("readClaudeAuthStatus parses stdout even when CLI exits non-zero (logged out)", async () => {
		const fakeExec: ExecFileFn = (_file, args, _opts, cb) => {
			assert.deepEqual(args, ["auth", "status"]);
			const err = Object.assign(new Error("exit 1"), { code: 1 });
			cb(err, '{"loggedIn":false,"authMethod":"none"}', "");
		};
		assert.deepEqual(await readClaudeAuthStatus("/fake/claude", fakeExec), {
			loggedIn: false,
			authMethod: "none",
		});
	});

	it("startClaudeAuthLogin reuses existing local sign-in without spawning a child", async () => {
		const result = await startClaudeAuthLogin("/fake/claude", {
			readStatus: async () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }),
			spawnProcess: (() => assert.fail("should not spawn when already logged in")) as unknown as typeof spawn,
		});
		assert.equal(result.ok, true);
		assert.equal(result.alreadyLoggedIn, true);
		assert.equal(result.auth?.loggedIn, true);
	});

	it("startClaudeAuthLogin captures clean https auth URL and reflects post-login status", async () => {
		let logged = false;
		const child = new FakeChild();
		const promise = startClaudeAuthLogin("/fake/claude", {
			readStatus: async () => ({ loggedIn: logged, authMethod: logged ? "claude.ai" : "none" }),
			spawnProcess: ((_file: string, args: readonly string[]) => {
				assert.deepEqual(args, ["auth", "login"]);
				queueMicrotask(() => {
					child.stdout.emit("data", Buffer.from("\x1B[36mOpen https://claude.ai/oauth/authorize?code=true\x1B[0m\n"));
					logged = true;
					child.emit("close", 0);
				});
				return child as unknown as ChildProcess;
			}) as unknown as typeof spawn,
		});
		const result = await promise;
		assert.equal(result.ok, true);
		assert.equal(result.authUrl, "https://claude.ai/oauth/authorize?code=true");
		assert.equal(result.auth?.loggedIn, true);
	});

	it("startClaudeAuthLogin spawns auth login when force=true even if already logged in", async () => {
		let spawned = false;
		const child = new FakeChild();
		const res = await startClaudeAuthLogin("/fake/claude", {
			force: true,
			readStatus: async () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
			spawnProcess: ((_file: string, args: readonly string[]) => {
				spawned = true;
				assert.deepEqual(args, ["auth", "login"]);
				queueMicrotask(() => child.emit("close", 0));
				return child as unknown as ChildProcess;
			}) as unknown as typeof spawn,
		});
		assert.equal(spawned, true);
		assert.equal(res.ok, true);
		assert.equal(res.alreadyLoggedIn, undefined);
	});

	it("runClaudeAuthLogout executes `auth logout` and returns logged-out state", async () => {
		let called = false;
		const res = await runClaudeAuthLogout("/fake/claude", {
			runExec: (_bin, args, _opts, cb) => {
				called = true;
				assert.deepEqual(args, ["auth", "logout"]);
				cb(null, "Logged out", "");
			},
			readStatus: async () => ({ loggedIn: false, authMethod: "none" }),
		});
		assert.equal(called, true);
		assert.equal(res.ok, true);
		assert.equal(res.auth?.loggedIn, false);
	});

	it("claudeCodeInstallationStatus attaches auth when meets-minimum", async () => {
		const status = await claudeCodeInstallationStatus({
			findBinary: () => "/fake/claude",
			inspect: async () => ({ state: "meets-minimum", version: "2.1.329", minimumVersion: "2.1.259" }),
			readAuth: async () => ({ loggedIn: true, authMethod: "claude.ai" }),
			loginPending: () => false,
		});
		assert.deepEqual(status.auth, { loggedIn: true, authMethod: "claude.ai" });
	});

	it("claudeCodeAuthResponse enforces origin/header guards and executes GET/POST auth actions", async () => {
		const crossOrigin = await claudeCodeAuthResponse(
			new Request("http://localhost:3000/api/claude-code/auth", {
				method: "POST",
				headers: { origin: "https://evil.invalid", "x-learnharness-claude-code": "1" },
				body: JSON.stringify({ action: "login" }),
			}),
			{ enabled: () => true },
		);
		assert.equal(crossOrigin.status, 403);

		const getOk = await claudeCodeAuthResponse(
			new Request("http://localhost:3000/api/claude-code/auth", {
				headers: { "x-learnharness-claude-code": "1" },
			}),
			{
				enabled: () => true,
				findBinary: () => "/fake/claude",
				inspect: async () => ({ state: "meets-minimum", version: "2.1.329", minimumVersion: "2.1.259" }),
				readAuth: async () => ({ loggedIn: true, authMethod: "claude.ai" }),
				loginPending: () => false,
			},
		);
		assert.equal(getOk.status, 200);
		assert.deepEqual(await getOk.json(), { ok: true, auth: { loggedIn: true, authMethod: "claude.ai" } });

		const getPending = await claudeCodeAuthResponse(
			new Request("http://localhost:3000/api/claude-code/auth", {
				headers: { "x-learnharness-claude-code": "1" },
			}),
			{
				enabled: () => true,
				findBinary: () => "/fake/claude",
				inspect: async () => ({ state: "meets-minimum", version: "2.1.329", minimumVersion: "2.1.259" }),
				readAuth: async () => ({ loggedIn: false, authMethod: "none" }),
				loginPending: () => true,
				loginUrl: () => "https://claude.ai/oauth/authorize?state=live",
			},
		);
		assert.equal(getPending.status, 200);
		assert.deepEqual(await getPending.json(), {
			ok: true,
			auth: { loggedIn: false, authMethod: "none", loginPending: true },
			authUrl: "https://claude.ai/oauth/authorize?state=live",
		});

		const postLogin = await claudeCodeAuthResponse(
			new Request("http://localhost:3000/api/claude-code/auth", {
				method: "POST",
				headers: {
					origin: "http://localhost:3000",
					"x-learnharness-claude-code": "1",
					"content-type": "application/json",
				},
				body: JSON.stringify({ action: "login" }),
			}),
			{
				enabled: () => true,
				trustedMutation: () => true,
				findBinary: () => "/fake/claude",
				inspect: async () => ({ state: "meets-minimum", version: "2.1.329", minimumVersion: "2.1.259" }),
				readAuth: async () => ({ loggedIn: true, authMethod: "claude.ai" }),
				startLogin: async () => ({ ok: true, alreadyLoggedIn: true, auth: { loggedIn: true, authMethod: "claude.ai" } }),
			},
		);
		assert.equal(postLogin.status, 200);
		assert.equal(((await postLogin.json()) as { alreadyLoggedIn?: boolean }).alreadyLoggedIn, true);

		let receivedForce: boolean | undefined;
		const postForce = await claudeCodeAuthResponse(
			new Request("http://localhost:3000/api/claude-code/auth", {
				method: "POST",
				headers: {
					origin: "http://localhost:3000",
					"x-learnharness-claude-code": "1",
					"content-type": "application/json",
				},
				body: JSON.stringify({ action: "login", force: true }),
			}),
			{
				enabled: () => true,
				trustedMutation: () => true,
				findBinary: () => "/fake/claude",
				inspect: async () => ({ state: "meets-minimum", version: "2.1.329", minimumVersion: "2.1.259" }),
				readAuth: async () => ({ loggedIn: true, authMethod: "claude.ai" }),
				startLogin: async (_bin, opts) => {
					receivedForce = opts?.force;
					return { ok: true, auth: { loggedIn: true, authMethod: "claude.ai" } };
				},
			},
		);
		assert.equal(postForce.status, 200);
		assert.equal(receivedForce, true);
	});
});
