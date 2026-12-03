import type { JsonObject } from "@earendil-works/pi-ai";

export type GeminiUsageStats = {
	input: number;
	output: number;
	cacheRead: number;
};

export type GeminiCliEvent =
	| { type: "init"; sessionId?: string; model?: string }
	| { type: "textDelta"; text: string; delta: boolean }
	| { type: "toolUse"; id: string; name: string; arguments: JsonObject }
	| { type: "toolResult"; id: string; isError: boolean }
	| { type: "error"; text: string }
	| { type: "result"; status: string; errorText?: string; usage?: GeminiUsageStats };

function asNonNegativeInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function extractErrorText(raw: unknown): string | undefined {
	if (typeof raw === "string" && raw.trim()) return raw.trim();
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const message = asString((raw as Record<string, unknown>).message);
		if (message?.trim()) return message.trim();
	}
	return undefined;
}

export function parseGeminiCliLine(line: string): GeminiCliEvent | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	// Gemini CLI occasionally prints plain-text startup notices outside JSON events.
	if (!trimmed.startsWith("{")) return null;

	const obj = JSON.parse(trimmed) as unknown;
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
		throw new Error("Expected JSON object line");
	}
	const record = obj as Record<string, unknown>;
	const type = asString(record.type);

	switch (type) {
		case "init":
			return {
				type: "init",
				sessionId: asString(record.session_id),
				model: asString(record.model),
			};

		case "message": {
			const role = asString(record.role);
			if (role === "user") return null;
			const text = asString(record.content) ?? "";
			if (!text) return null;
			return {
				type: "textDelta",
				text,
				delta: record.delta === true,
			};
		}

		case "tool_use": {
			const name = asString(record.tool_name) ?? asString(record.name);
			const id = asString(record.tool_id) ?? asString(record.id) ?? "";
			if (!name) return null;
			const params = record.parameters && typeof record.parameters === "object" && !Array.isArray(record.parameters)
				? (record.parameters as JsonObject)
				: record.arguments && typeof record.arguments === "object" && !Array.isArray(record.arguments)
					? (record.arguments as JsonObject)
					: {};
			return { type: "toolUse", id, name, arguments: params };
		}

		case "tool_result": {
			const id = asString(record.tool_id) ?? asString(record.id) ?? "";
			const status = asString(record.status) ?? "success";
			return { type: "toolResult", id, isError: status === "error" };
		}

		case "error": {
			const text = extractErrorText(record.error) ?? asString(record.message) ?? "gemini CLI error";
			return { type: "error", text };
		}

		case "result": {
			const status = asString(record.status) ?? "success";
			const errorText = extractErrorText(record.error) ?? asString(record.message);
			const stats = record.stats && typeof record.stats === "object" && !Array.isArray(record.stats)
				? (record.stats as Record<string, unknown>)
				: undefined;
			const usage = stats
				? {
					input: asNonNegativeInt(stats.input_tokens),
					output: asNonNegativeInt(stats.output_tokens),
					cacheRead: asNonNegativeInt(stats.cached ?? stats.cache_read_input_tokens),
				}
				: undefined;
			return {
				type: "result",
				status,
				...(errorText ? { errorText } : {}),
				...(usage ? { usage } : {}),
			};
		}

		default:
			return null;
	}
}
