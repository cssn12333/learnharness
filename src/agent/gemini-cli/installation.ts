import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { GEMINI_CLI_MINIMUM_VERSION, type GeminiCliStatus } from "../../core/contracts/gemini-cli.ts";
import { getGeminiLaunch, type GeminiLaunchSpec } from "./binary.ts";

export type ReadGeminiVersion = (launch: GeminiLaunchSpec) => Promise<string>;

export const readGeminiVersion: ReadGeminiVersion = (launch) => new Promise((resolve, reject) => {
	execFile(launch.command, [...launch.prefixArgs, "--version"], {
		cwd: tmpdir(),
		env: { ...externalCliEnv(), ...(launch.env ?? {}) },
		windowsHide: true,
		timeout: 5_000,
		killSignal: "SIGKILL",
		maxBuffer: 4_096,
	}, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

export async function inspectGeminiInstallation(
	findLaunch: () => GeminiLaunchSpec | null = getGeminiLaunch,
	readVersion: ReadGeminiVersion = readGeminiVersion,
): Promise<GeminiCliStatus> {
	const base = { version: null, minimumVersion: GEMINI_CLI_MINIMUM_VERSION };
	const launch = findLaunch();
	if (!launch) return { ...base, state: "not-found" };
	try {
		const output = await readVersion(launch);
		const match = /(\d+)\.(\d+)\.(\d+)/.exec(output.trim());
		if (!match) return { ...base, state: "version-unchecked" };
		const parts = match.slice(1).map(Number);
		if (!parts.every(Number.isSafeInteger)) return { ...base, state: "version-unchecked" };
		const minimum = GEMINI_CLI_MINIMUM_VERSION.split(".").map(Number);
		const differing = parts.findIndex((part, index) => part !== minimum[index]);
		const meetsMinimum = differing === -1 || parts[differing]! > minimum[differing]!;
		return { ...base, version: parts.join("."), state: meetsMinimum ? "meets-minimum" : "update-required" };
	} catch {
		return { ...base, state: "version-unchecked" };
	}
}
