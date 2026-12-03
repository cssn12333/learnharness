import { execFile, spawn, type ChildProcess, type ExecFileException } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import type { ClaudeCodeAuthStatus } from "../../core/contracts/claude-code.ts";

const AUTH_TIMEOUT_MS = 5_000;
const LOGIN_TIMEOUT_MS = 180_000;
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[A-Za-z]/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>]+/;

export type ExecFileFn = (
	file: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean; timeout: number; killSignal: "SIGKILL"; maxBuffer: number },
	callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => void;

export type ClaudeAuthLoginResult =
	| { ok: true; alreadyLoggedIn?: boolean; auth: ClaudeCodeAuthStatus; authUrl?: string }
	| { ok: false; cancelled?: boolean; auth?: ClaudeCodeAuthStatus | null; authUrl?: string; error: string };

interface LoginRuntimeState {
	child: ChildProcess | null;
	cancelled: boolean;
	authUrl?: string;
}

const LOGIN_STATE_KEY = Symbol.for("lh.claudeAuthLoginState");

function loginRuntime(): LoginRuntimeState {
	const g = globalThis as typeof globalThis & { [LOGIN_STATE_KEY]?: LoginRuntimeState };
	if (!g[LOGIN_STATE_KEY]) g[LOGIN_STATE_KEY] = { child: null, cancelled: false };
	return g[LOGIN_STATE_KEY];
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Parse JSON output of `claude auth status` into non-secret UI status fields. */
export function parseClaudeAuthOutput(raw: string): ClaudeCodeAuthStatus | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const obj = parsed as Record<string, unknown>;
	if (typeof obj.loggedIn !== "boolean") return null;
	const email = asNonEmptyString(obj.email);
	const authMethod = asNonEmptyString(obj.authMethod);
	const subscriptionType = asNonEmptyString(obj.subscriptionType);
	const orgName = asNonEmptyString(obj.orgName);
	return {
		loggedIn: obj.loggedIn,
		...(authMethod ? { authMethod } : {}),
		...(email ? { email } : {}),
		...(subscriptionType ? { subscriptionType } : {}),
		...(orgName ? { orgName } : {}),
	};
}

/** Read official Claude CLI login status via `claude auth status` (handles non-zero exit when logged out). */
export async function readClaudeAuthStatus(
	binary: string,
	runExec: ExecFileFn = execFile as unknown as ExecFileFn,
): Promise<ClaudeCodeAuthStatus | null> {
	return new Promise((resolve) => {
		runExec(binary, ["auth", "status"], {
			cwd: tmpdir(),
			env: externalCliEnv(),
			windowsHide: true,
			timeout: AUTH_TIMEOUT_MS,
			killSignal: "SIGKILL",
			maxBuffer: 16_384,
		}, (_error, stdout) => {
			resolve(parseClaudeAuthOutput(typeof stdout === "string" ? stdout : ""));
		});
	});
}

export function isClaudeLoginPending(): boolean {
	return loginRuntime().child !== null;
}

export function currentClaudeLoginUrl(): string | undefined {
	return loginRuntime().authUrl;
}

export function cancelClaudeAuthLogin(): boolean {
	const state = loginRuntime();
	if (!state.child) return false;
	state.cancelled = true;
	try {
		state.child.kill();
	} catch {
		/* best effort */
	}
	return true;
}

function extractSafeAuthUrl(chunk: string): string | undefined {
	const clean = chunk.replace(ANSI_ESCAPE_RE, "");
	const match = HTTPS_URL_RE.exec(clean);
	if (!match) return undefined;
	try {
		const url = new URL(match[0]);
		return url.protocol === "https:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

export async function startClaudeAuthLogin(
	binary: string,
	deps: {
		readStatus?: (bin: string) => Promise<ClaudeCodeAuthStatus | null>;
		spawnProcess?: typeof spawn;
		timeoutMs?: number;
		force?: boolean;
	} = {},
): Promise<ClaudeAuthLoginResult> {
	const readStatus = deps.readStatus ?? ((bin) => readClaudeAuthStatus(bin));
	const spawnProcess = deps.spawnProcess ?? spawn;
	const timeoutMs = deps.timeoutMs ?? LOGIN_TIMEOUT_MS;

	const existing = await readStatus(binary);
	if (existing?.loggedIn && !deps.force) {
		return { ok: true, alreadyLoggedIn: true, auth: existing };
	}

	const state = loginRuntime();
	if (state.child) {
		return { ok: false, auth: existing, authUrl: state.authUrl, error: "A Claude Code sign-in is already in progress." };
	}

	state.cancelled = false;
	state.authUrl = undefined;

	return new Promise<ClaudeAuthLoginResult>((resolve) => {
		let child: ChildProcess;
		try {
			child = spawnProcess(binary, ["auth", "login"], {
				cwd: tmpdir(),
				env: externalCliEnv(),
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			resolve({ ok: false, auth: existing, error: error instanceof Error ? error.message : "Failed to start claude auth login." });
			return;
		}

		state.child = child;
		let combined = "";
		let settled = false;

		const finish = (outcome: ClaudeAuthLoginResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (state.child === child) {
				state.child = null;
				state.authUrl = undefined;
				state.cancelled = false;
			}
			resolve(outcome);
		};

		const onData = (chunk: Buffer | string) => {
			combined = (combined + String(chunk)).slice(-16_384);
			if (!state.authUrl) {
				const found = extractSafeAuthUrl(combined);
				if (found) state.authUrl = found;
			}
		};

		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);

		const timer = setTimeout(() => {
			try { child.kill("SIGKILL"); } catch { /* ignore */ }
			finish({ ok: false, authUrl: state.authUrl, error: "Claude Code sign-in timed out." });
		}, timeoutMs);
		timer.unref?.();

		child.once("error", (error) => {
			finish({ ok: false, authUrl: state.authUrl, error: error.message || "Claude Code login failed to launch." });
		});

		child.once("close", async (code) => {
			const cancelled = state.cancelled;
			const authUrl = state.authUrl;
			const updated = await readStatus(binary);
			if (cancelled) {
				finish({ ok: false, cancelled: true, auth: updated, authUrl, error: "Claude Code sign-in cancelled." });
				return;
			}
			if (updated?.loggedIn) {
				finish({ ok: true, auth: updated, ...(authUrl ? { authUrl } : {}) });
				return;
			}
			finish({
				ok: false,
				auth: updated,
				...(authUrl ? { authUrl } : {}),
				error: code === 0 ? "Sign-in finished but Claude Code did not report a logged-in session." : `Claude Code sign-in exited with code ${code ?? "unknown"}.`,
			});
		});
	});
}

export async function runClaudeAuthLogout(
	binary: string,
	deps: {
		runExec?: ExecFileFn;
		readStatus?: (bin: string) => Promise<ClaudeCodeAuthStatus | null>;
	} = {},
): Promise<{ ok: boolean; auth: ClaudeCodeAuthStatus | null; error?: string }> {
	const runExec = deps.runExec ?? (execFile as unknown as ExecFileFn);
	const readStatus = deps.readStatus ?? ((bin) => readClaudeAuthStatus(bin));
	cancelClaudeAuthLogin();

	const execError = await new Promise<string | null>((resolve) => {
		runExec(binary, ["auth", "logout"], {
			cwd: tmpdir(),
			env: externalCliEnv(),
			windowsHide: true,
			timeout: 10_000,
			killSignal: "SIGKILL",
			maxBuffer: 16_384,
		}, (error, _stdout, stderr) => {
			if (!error) resolve(null);
			else resolve((typeof stderr === "string" && stderr.trim()) || error.message || "Claude Code logout failed.");
		});
	});

	const updated = await readStatus(binary);
	if (execError && updated?.loggedIn !== false) {
		return { ok: false, auth: updated, error: execError };
	}
	return { ok: true, auth: updated ?? { loggedIn: false, authMethod: "none" } };
}
