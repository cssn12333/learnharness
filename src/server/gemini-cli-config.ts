import { getGeminiLaunch } from "../agent/gemini-cli/binary.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. */
export function geminiCliEnabled(): boolean {
	return settingsStore.readSettings()?.geminiCli?.enabled === true;
}

/** Installation + opt-in availability only, never authentication readiness. */
export function geminiCliAvailable(): boolean {
	return geminiCliEnabled() && getGeminiLaunch() !== null;
}
