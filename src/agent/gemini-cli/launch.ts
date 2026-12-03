import { spawn } from "node:child_process";
import type { GeminiCliStatus } from "../../core/contracts/gemini-cli.ts";
import { getGeminiLaunch, type GeminiLaunchSpec } from "./binary.ts";
import { inspectGeminiInstallation, readGeminiVersion, type ReadGeminiVersion } from "./installation.ts";
import type { RunGemini } from "./stream.ts";

export class GeminiLaunchError extends Error {}

export function createGeminiLauncher({
	findLaunch = getGeminiLaunch,
	readVersion = readGeminiVersion,
	spawnProcess = spawn,
}: {
	findLaunch?: () => GeminiLaunchSpec | null;
	readVersion?: ReadGeminiVersion;
	spawnProcess?: typeof spawn;
} = {}): RunGemini {
	return async (args, options) => {
		if (options.signal?.aborted) throw new GeminiLaunchError("Request was aborted");
		const launch = findLaunch();
		if (!launch) return null;
		const status: GeminiCliStatus = await inspectGeminiInstallation(() => launch, readVersion);
		if (status.state === "update-required") {
			throw new GeminiLaunchError(`Gemini CLI ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; update Gemini CLI outside LearnHarness.`);
		}
		if (status.state !== "meets-minimum") {
			throw new GeminiLaunchError("Gemini CLI's version could not be checked. Check your installation outside LearnHarness and try again.");
		}
		if (options.signal?.aborted) throw new GeminiLaunchError("Request was aborted");
		return spawnProcess(
			launch.command,
			[...launch.prefixArgs, ...args],
			{
				cwd: options.cwd,
				env: { ...options.env, ...(launch.env ?? {}) },
				stdio: "pipe",
				windowsHide: true,
			},
		);
	};
}
