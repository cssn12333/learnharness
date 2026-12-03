export type GeminiLiveProcess = {
	readonly owner: symbol;
	readonly sessionId: string | undefined;
	toolCallIds: string[];
	kill(): void;
};

export const GEMINI_LIVE_IDLE_TIMEOUT_MS = 10 * 60_000;
export const geminiLiveIdleTimeoutMs = { current: GEMINI_LIVE_IDLE_TIMEOUT_MS };

const liveProcesses = new Map<GeminiLiveProcess, NodeJS.Timeout>();

export function addGeminiLiveProcess(proc: GeminiLiveProcess): void {
	removeGeminiLiveProcess(proc);
	const timer = setTimeout(() => {
		removeGeminiLiveProcess(proc);
		proc.kill();
	}, geminiLiveIdleTimeoutMs.current);
	timer.unref();
	liveProcesses.set(proc, timer);
}

function hasSameIds(ids: string[], otherIds: string[]): boolean {
	return ids.length === otherIds.length && new Set(otherIds).size === otherIds.length && ids.every((id) => otherIds.includes(id));
}

export function getGeminiLiveProcess(
	toolCallIds: string[],
	owner: symbol,
	sessionId: string | undefined,
): GeminiLiveProcess | null {
	if (!sessionId || toolCallIds.length === 0) return null;
	for (const proc of liveProcesses.keys()) {
		if (proc.owner === owner && proc.sessionId === sessionId && hasSameIds(proc.toolCallIds, toolCallIds)) {
			return proc;
		}
	}
	return null;
}

export function removeGeminiLiveProcess(proc: GeminiLiveProcess): void {
	clearTimeout(liveProcesses.get(proc));
	liveProcesses.delete(proc);
}
