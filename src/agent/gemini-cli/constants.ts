export { GEMINI_CLI_PROVIDER } from "../../core/contracts/gemini-cli.ts";

export const GEMINI_CLI_API = "gemini-cli";

export enum GeminiCliError {
	CliNotFound = "gemini CLI not found",
	NotSignedIn = "not signed in",
	TurnFailed = "gemini CLI failed",
}
