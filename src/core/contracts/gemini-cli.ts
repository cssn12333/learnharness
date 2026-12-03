export const GEMINI_CLI_PROVIDER = "gemini-cli";

export const GEMINI_CLI_MINIMUM_VERSION = "0.1.0";

export type GeminiCliAuthMethod = "google-oauth" | "api-key" | "vertex-ai" | "none";

export interface GeminiCliAuthStatus {
	loggedIn: boolean;
	authMethod: GeminiCliAuthMethod;
	email?: string;
	loginPending?: boolean;
}

export interface GeminiCliStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
	auth?: GeminiCliAuthStatus;
}
