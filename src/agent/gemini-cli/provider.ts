import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { GEMINI_CLI_API, GEMINI_CLI_PROVIDER } from "./constants.ts";

const SHARED_MODEL_FIELDS = {
	api: GEMINI_CLI_API,
	provider: GEMINI_CLI_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
} satisfies Omit<Model<Api>, "id" | "name">;

export const GEMINI_CLI_MODELS: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "auto", name: "Gemini Auto" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash Lite" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-3-pro-preview", name: "Gemini 3 Pro (Preview)" },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-3-flash-preview", name: "Gemini 3 Flash (Preview)" },
];

export function createGeminiCliProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	return createProvider({
		id: GEMINI_CLI_PROVIDER,
		name: "Gemini CLI",
		auth: { apiKey: { name: "Gemini CLI", resolve: async () => ({ auth: {}, source: "gemini CLI" }) } },
		models: GEMINI_CLI_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
}
