import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { externalCliEnv } from "../../core/auth-env.ts";
import type { GeminiCliAuthStatus } from "../../core/contracts/gemini-cli.ts";
import { getGeminiLaunch, type GeminiLaunchSpec } from "./binary.ts";

export function geminiConfigDir(
	env: Record<string, string | undefined> = process.env,
	homeDir: string = os.homedir(),
): string {
	const customHome = env.GEMINI_CLI_HOME?.trim();
	return path.join(/* turbopackIgnore: true */ customHome || homeDir, ".gemini");
}

function readJsonFile(filePath: string, readFileSync: typeof fs.readFileSync = fs.readFileSync): Record<string, unknown> | null {
	try {
		const raw = readFileSync(filePath, "utf8").trim();
		if (!raw) return null;
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function hasOAuthToken(creds: Record<string, unknown> | null): boolean {
	if (!creds) return false;
	for (const key of ["refresh_token", "access_token", "refreshToken", "accessToken"]) {
		const value = creds[key];
		if (typeof value === "string" && value.trim().length > 0) return true;
	}
	return false;
}

/** Inspect local Gemini CLI credential readiness without ever exposing secrets/tokens. */
export function inspectGeminiAuth(deps: {
	env?: Record<string, string | undefined>;
	homeDir?: string;
	readFileSync?: typeof fs.readFileSync;
} = {}): GeminiCliAuthStatus {
	const env = deps.env ?? externalCliEnv();
	const dir = geminiConfigDir(env, deps.homeDir ?? os.homedir());
	const readSync = deps.readFileSync ?? fs.readFileSync;

	const oauthCreds = readJsonFile(path.join(/* turbopackIgnore: true */ dir, "oauth_creds.json"), readSync);
	const accounts = readJsonFile(path.join(/* turbopackIgnore: true */ dir, "google_accounts.json"), readSync);
	const activeEmail = typeof accounts?.active === "string" && accounts.active.trim() ? accounts.active.trim() : undefined;

	if (hasOAuthToken(oauthCreds) || activeEmail) {
		return {
			loggedIn: true,
			authMethod: "google-oauth",
			...(activeEmail ? { email: activeEmail } : {}),
		};
	}

	if ((typeof env.GEMINI_API_KEY === "string" && env.GEMINI_API_KEY.trim())
		|| (typeof env.GOOGLE_API_KEY === "string" && env.GOOGLE_API_KEY.trim())) {
		return { loggedIn: true, authMethod: "api-key" };
	}

	if (env.GOOGLE_GENAI_USE_VERTEXAI === "true" && (env.GOOGLE_CLOUD_PROJECT || env.GOOGLE_APPLICATION_CREDENTIALS)) {
		return { loggedIn: true, authMethod: "vertex-ai" };
	}

	return { loggedIn: false, authMethod: "none" };
}

export type GeminiLoginLaunchResult =
	| { ok: true; alreadyLoggedIn?: boolean; launched?: boolean; auth: GeminiCliAuthStatus }
	| { ok: false; auth: GeminiCliAuthStatus; error: string };

export function launchGeminiLogin(deps: {
	findLaunch?: () => GeminiLaunchSpec | null;
	inspectAuth?: () => GeminiCliAuthStatus;
	spawnProcess?: typeof spawn;
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
} = {}): GeminiLoginLaunchResult {
	const inspect = deps.inspectAuth ?? (() => inspectGeminiAuth());
	const current = inspect();
	if (current.loggedIn) {
		return { ok: true, alreadyLoggedIn: true, auth: current };
	}

	const launch = (deps.findLaunch ?? getGeminiLaunch)();
	if (!launch) {
		return { ok: false, auth: current, error: "Gemini CLI is not installed." };
	}

	const spawnProcess = deps.spawnProcess ?? spawn;
	const platform = deps.platform ?? process.platform;
	const childEnv = { ...(deps.env ?? externalCliEnv()), ...(launch.env ?? {}) } as NodeJS.ProcessEnv;

	try {
		if (platform === "win32") {
			const child = spawnProcess(
				"cmd.exe",
				["/c", "start", "Gemini CLI Login", launch.command, ...launch.prefixArgs],
				{ cwd: os.tmpdir(), env: childEnv, detached: true, stdio: "ignore", windowsHide: false },
			);
			child.unref?.();
			return { ok: true, launched: true, auth: current };
		}

		if (platform === "darwin") {
			const cmdText = [launch.command, ...launch.prefixArgs]
				.map((part) => `'${part.replace(/'/g, "'\\''")}'`)
				.join(" ");
			const escaped = cmdText.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
			const child = spawnProcess(
				"osascript",
				["-e", `tell application "Terminal" to do script "${escaped}"`, "-e", 'tell application "Terminal" to activate'],
				{ cwd: os.tmpdir(), env: childEnv, detached: true, stdio: "ignore" },
			);
			child.unref?.();
			return { ok: true, launched: true, auth: current };
		}

		const terminal = childEnv.TERMINAL || "x-terminal-emulator";
		const child = spawnProcess(
			terminal,
			["-e", launch.command, ...launch.prefixArgs],
			{ cwd: os.tmpdir(), env: childEnv, detached: true, stdio: "ignore" },
		);
		child.unref?.();
		return { ok: true, launched: true, auth: current };
	} catch (error) {
		return {
			ok: false,
			auth: current,
			error: error instanceof Error ? error.message : "Failed to launch Gemini CLI login terminal.",
		};
	}
}

export function logoutGeminiCli(deps: {
	env?: Record<string, string | undefined>;
	homeDir?: string;
} = {}): { ok: boolean; auth: GeminiCliAuthStatus; error?: string } {
	const dir = geminiConfigDir(deps.env ?? externalCliEnv(), deps.homeDir ?? os.homedir());
	try {
		fs.rmSync(path.join(/* turbopackIgnore: true */ dir, "oauth_creds.json"), { force: true });
		const accountsPath = path.join(/* turbopackIgnore: true */ dir, "google_accounts.json");
		const existing = readJsonFile(accountsPath);
		if (existing) {
			fs.writeFileSync(accountsPath, `${JSON.stringify({ ...existing, active: null }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		}
		return { ok: true, auth: inspectGeminiAuth(deps) };
	} catch (error) {
		return {
			ok: false,
			auth: inspectGeminiAuth(deps),
			error: error instanceof Error ? error.message : "Failed to clear Gemini CLI login credentials.",
		};
	}
}
