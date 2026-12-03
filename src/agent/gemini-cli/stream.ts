import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type StreamFunction,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

import { externalCliEnv } from "../../core/auth-env.ts";
import { configurationForReuse, conversationForReuse } from "../claude-code/reuse-context.ts";
import { offerWorkerContinuation } from "../worker-request-admission.ts";
import { parseGeminiCliLine, type GeminiCliEvent, type GeminiUsageStats } from "./cli-events.ts";
import { GeminiCliError } from "./constants.ts";
import { createGeminiLauncher, GeminiLaunchError } from "./launch.ts";
import {
	addGeminiLiveProcess,
	getGeminiLiveProcess,
	removeGeminiLiveProcess,
	type GeminiLiveProcess,
} from "./live-processes.ts";
import { createGeminiToolBridge, type GeminiPendingToolCall, type GeminiToolBridge } from "./tool-bridge.ts";
import { toGeminiInput } from "./transcript.ts";

export type RunGeminiOptions = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };
export type GeminiChild = ChildProcessWithoutNullStreams | null;
export type RunGemini = (args: string[], options: RunGeminiOptions) => GeminiChild | Promise<GeminiChild>;

const ABORT_MESSAGE = "Request was aborted";
const START_FAILED_MESSAGE = "gemini CLI failed to start";
const NO_STOP_REASON_MESSAGE = "gemini CLI ended without completing the response";
const PRIVATE_FILE_MODE = 0o600;
const BATCH_WINDOW_MS = 20;

export function toGeminiArgs(modelId: string): string[] {
	return [
		"-p",
		"",
		"--output-format",
		"stream-json",
		...(modelId && modelId !== "auto" ? ["--model", modelId] : []),
		"--approval-mode",
		"yolo",
	];
}

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function isAuthErrorText(text: string): boolean {
	return /\b(not signed in|not logged in|login required|unauthenticated|oauth|invalid_grant)\b|gemini_api_key/i.test(text);
}

class GeminiTurn {
	private readonly output: AssistantMessage;
	private started = false;
	private textContentIndex: number | null = null;
	finished = false;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		model: Model<Api>,
	) {
		this.output = createOutput(model);
	}

	private start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private closeOpenText(): void {
		if (this.textContentIndex === null) return;
		const idx = this.textContentIndex;
		const block = this.output.content[idx];
		this.textContentIndex = null;
		if (block?.type === "text") {
			this.stream.push({ type: "text_end", contentIndex: idx, content: block.text, partial: this.output });
		}
	}

	pushText(text: string, delta: boolean): void {
		if (!text) return;
		this.start();
		if (this.textContentIndex === null) {
			const idx = this.output.content.length;
			this.textContentIndex = idx;
			this.output.content.push({ type: "text", text });
			this.stream.push({ type: "text_start", contentIndex: idx, partial: this.output });
			this.stream.push({ type: "text_delta", contentIndex: idx, delta: text, partial: this.output });
			return;
		}
		const idx = this.textContentIndex;
		const block = this.output.content[idx];
		if (!block || block.type !== "text") return;
		let increment = text;
		if (!delta) {
			if (text.startsWith(block.text)) increment = text.slice(block.text.length);
			else {
				this.closeOpenText();
				this.pushText(text, false);
				return;
			}
		}
		if (!increment) return;
		block.text += increment;
		this.stream.push({ type: "text_delta", contentIndex: idx, delta: increment, partial: this.output });
	}

	updateUsage(usage: GeminiUsageStats | undefined): void {
		if (!usage) return;
		this.output.usage.input = usage.input;
		this.output.usage.output = usage.output;
		this.output.usage.cacheRead = usage.cacheRead;
		this.output.usage.totalTokens = usage.input + usage.output + usage.cacheRead + this.output.usage.cacheWrite;
	}

	admit(calls: ToolCall[]): void {
		this.start();
		this.closeOpenText();
		for (const call of calls) {
			const contentIndex = this.output.content.length;
			this.output.content.push(call);
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		}
		this.output.stopReason = "toolUse";
		this.finished = true;
		this.stream.push({ type: "done", reason: "toolUse", message: this.output });
		this.stream.end();
	}

	finish(reason: Exclude<StopReason, "pending" | "toolUse" | "error" | "aborted"> = "stop"): void {
		if (this.finished) return;
		this.start();
		this.closeOpenText();
		this.output.stopReason = reason;
		this.finished = true;
		this.stream.push({ type: "done", reason, message: this.output });
		this.stream.end();
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = isAuthErrorText(message) ? GeminiCliError.NotSignedIn : message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	getMessage(): AssistantMessage {
		return this.output;
	}
}

type TurnFiles = { cwd: string; privateDir: string; systemPromptFile: string };

async function createTurnFiles(systemPrompt: string, settingsJson: string): Promise<TurnFiles> {
	const cwd = await mkdtemp(join(tmpdir(), "gemini-cli-cwd-"));
	let privateDir: string | undefined;
	try {
		privateDir = await mkdtemp(join(tmpdir(), "gemini-cli-private-"));
		const geminiDir = join(cwd, ".gemini");
		await mkdir(geminiDir, { recursive: true, mode: 0o700 });
		const settingsFile = join(geminiDir, "settings.json");
		const systemPromptFile = join(privateDir, "system-prompt.md");
		await writeFile(settingsFile, settingsJson, { mode: PRIVATE_FILE_MODE });
		await writeFile(systemPromptFile, systemPrompt, { mode: PRIVATE_FILE_MODE });
		return { cwd, privateDir, systemPromptFile };
	} catch (error) {
		await Promise.all([
			rm(cwd, { recursive: true, force: true }),
			...(privateDir ? [rm(privateDir, { recursive: true, force: true })] : []),
		]);
		throw error;
	}
}

async function removeTurnResources(bridge: GeminiToolBridge, files: TurnFiles): Promise<void> {
	await Promise.all([
		bridge.close(),
		rm(files.cwd, { recursive: true, force: true }),
		rm(files.privateDir, { recursive: true, force: true }),
	]);
}

class GeminiProcess implements GeminiLiveProcess {
	toolCallIds: string[] = [];
	private stderr = "";
	private lastError: string | undefined;
	private closed = false;
	private stopping = false;
	private killTimer: NodeJS.Timeout | undefined;
	private batchTimer: NodeJS.Timeout | undefined;
	private signal: AbortSignal | undefined;
	private workerOwner: AbortSignal | undefined;
	private observedToolUses = 0;
	private admitted: GeminiPendingToolCall[] = [];
	private pendingError: string | undefined;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: GeminiToolBridge,
		private readonly files: TurnFiles,
		private turn: GeminiTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
	) {}

	start(prompt: string, signal: AbortSignal | undefined): void {
		this.child.once("close", (code: number | null) => this.handleClose(code));
		this.child.once("error", (error) => {
			console.error("gemini CLI process failed:", error);
			this.turn.fail(START_FAILED_MESSAGE, "error");
			this.handleClose(null);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-65_536);
		});
		this.child.stdin.on("error", () => {});
		createInterface({ input: this.child.stdout }).on("line", (line) => {
			try {
				this.handleLine(line);
			} catch {
				this.fail("gemini CLI emitted malformed stream output");
			}
		});
		this.setSignal(signal);
		if (!this.stopping) {
			this.child.stdin.write(prompt);
			this.child.stdin.end();
		}
	}

	canContinue(
		owner: symbol,
		sessionId: string | undefined,
		configuration: unknown,
		messages: Message[],
		results: ToolResultMessage[],
	): boolean {
		const conversation = conversationForReuse(messages);
		return !this.stopping
			&& owner === this.owner
			&& !!sessionId
			&& sessionId === this.sessionId
			&& isDeepStrictEqual(configuration, this.configuration)
			&& isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)
			&& conversation.length === this.conversation.length + this.admitted.length
			&& results.length === this.admitted.length
			&& new Set(results.map((result) => result.toolCallId)).size === results.length
			&& this.admitted.every((call) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	continueTurn(turn: GeminiTurn, messages: Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeGeminiLiveProcess(this);
		const admitted = this.admitted;
		this.admitted = [];
		this.observedToolUses = 0;
		this.conversation = structuredClone(conversationForReuse(messages));
		this.turn = turn;
		this.workerOwner = undefined;
		this.setSignal(signal);
		if (this.stopping) return;
		for (const call of admitted) {
			const result = results.find((candidate) => candidate.toolCallId === call.id)!;
			this.bridge.resolveToolCall(call, result);
		}
		this.scheduleAdmissionFlush();
	}

	scheduleAdmissionFlush(): void {
		if (this.stopping || this.turn.finished) return;
		const pending = this.bridge.getPendingToolCalls();
		if (pending.length === 0) return;
		if (this.observedToolUses > 0 && pending.length >= this.observedToolUses) {
			clearTimeout(this.batchTimer);
			this.batchTimer = undefined;
			this.flushAdmissions();
			return;
		}
		if (this.batchTimer) return;
		this.batchTimer = setTimeout(() => {
			this.batchTimer = undefined;
			this.flushAdmissions();
		}, BATCH_WINDOW_MS);
		this.batchTimer.unref?.();
	}

	private flushAdmissions(): void {
		if (this.stopping || this.turn.finished) return;
		const pending = this.bridge.getPendingToolCalls();
		if (pending.length === 0) return;
		const calls: ToolCall[] = pending.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: call.arguments,
		}));
		this.admitted = pending;
		this.toolCallIds = pending.map((call) => call.id);
		this.turn.admit(calls);
		this.conversation.push(...structuredClone(conversationForReuse([this.turn.getMessage()])));
		if (this.sessionId) {
			addGeminiLiveProcess(this);
			const parkedTurn = this.turn;
			const request = this.signal;
			offerWorkerContinuation(request, {
				message: parkedTurn.getMessage(),
				handoff: (owner) => {
					if (this.turn !== parkedTurn || this.signal !== request || (!this.pendingError && (this.stopping || this.closed))) return;
					this.workerOwner = owner;
					this.setSignal(owner);
					return () => {
						if (this.turn === parkedTurn && this.workerOwner === owner) this.kill();
					};
				},
			});
		} else {
			this.kill();
		}
	}

	consumeFailure(owner: symbol, turn: GeminiTurn): boolean {
		if (owner !== this.owner || !this.pendingError) return false;
		const message = this.pendingError;
		this.pendingError = undefined;
		this.kill();
		turn.fail(message, "error");
		return true;
	}

	kill(): void {
		this.pendingError = undefined;
		this.workerOwner = undefined;
		this.setSignal(undefined);
		this.stopChild();
	}

	private stopChild(): void {
		removeGeminiLiveProcess(this);
		clearTimeout(this.batchTimer);
		this.batchTimer = undefined;
		if (this.stopping || this.closed) return;
		this.stopping = true;
		try {
			this.child.kill();
		} catch { /* ignore */ }
		this.killTimer = setTimeout(() => {
			try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
		}, 1000);
		this.killTimer.unref?.();
	}

	fail(message: string): void {
		if (this.stopping || this.closed) return;
		if (this.sessionId && this.turn.finished && this.toolCallIds.length > 0) this.pendingError = message;
		this.turn.fail(message, "error");
		if (this.pendingError) {
			this.stopChild();
			addGeminiLiveProcess(this);
		} else {
			this.kill();
		}
	}

	private readonly abort = () => {
		this.turn.fail(ABORT_MESSAGE, "aborted");
		this.kill();
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	private handleLine(line: string): void {
		if (this.stopping || !line.trim()) return;
		const event: GeminiCliEvent | null = parseGeminiCliLine(line);
		if (!event) return;
		switch (event.type) {
			case "init":
				return;

			case "textDelta":
				if (this.turn.finished) return;
				this.turn.pushText(event.text, event.delta);
				return;

			case "toolUse":
				this.observedToolUses++;
				this.scheduleAdmissionFlush();
				return;

			case "toolResult":
				return;

			case "error":
				this.lastError = event.text;
				if (!this.turn.finished && isAuthErrorText(event.text)) {
					this.fail(event.text);
				}
				return;

			case "result":
				this.turn.updateUsage(event.usage);
				if (event.status === "error") {
					this.fail(event.errorText ?? this.lastError ?? GeminiCliError.TurnFailed);
					return;
				}
				this.turn.finish("stop");
				this.kill();
				return;
		}
	}

	private handleClose(code: number | null): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.killTimer);
		clearTimeout(this.batchTimer);
		removeGeminiLiveProcess(this);
		if (this.pendingError) addGeminiLiveProcess(this);
		if (!this.pendingError || !this.workerOwner) this.setSignal(undefined);
		if (!this.turn.finished) {
			const msg = this.lastError ?? (this.stderr.trim() || `${NO_STOP_REASON_MESSAGE} (exit ${code ?? "unknown"})`);
			if (this.stderr.trim()) console.error("gemini CLI stderr:", this.stderr.trim());
			this.turn.fail(msg, "error");
		}
		removeTurnResources(this.bridge, this.files).catch((error: unknown) => {
			console.error("gemini CLI cleanup failed:", error);
		});
	}
}

function continueLiveProcess(
	turn: GeminiTurn,
	owner: symbol,
	sessionId: string | undefined,
	configuration: unknown,
	messages: Message[],
	signal: AbortSignal | undefined,
): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
	const proc = getGeminiLiveProcess(ids, owner, sessionId);
	if (!(proc instanceof GeminiProcess)) return false;
	if (proc.consumeFailure(owner, turn)) return true;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message) => message.role === "toolResult");
	if (trailing.length !== results.length || !proc.canContinue(owner, sessionId, configuration, messages, results)) {
		proc.kill();
		return false;
	}
	proc.continueTurn(turn, messages, results, signal);
	return true;
}

async function startProcess(
	runGemini: RunGemini,
	turn: GeminiTurn,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	owner: symbol,
	configuration: unknown,
	baseEnv: NodeJS.ProcessEnv,
): Promise<void> {
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		return;
	}
	const input = toGeminiInput(context.messages);
	let cliProcess: GeminiProcess | undefined;
	const bridge = await createGeminiToolBridge(input.tools, {
		onCall: () => cliProcess?.scheduleAdmissionFlush(),
		onError: (error) => cliProcess?.fail(error.message),
	});
	let files: TurnFiles;
	try {
		files = await createTurnFiles(input.systemPrompt, bridge.settingsJson);
	} catch (error) {
		await bridge.close();
		throw error;
	}
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		await removeTurnResources(bridge, files);
		return;
	}

	const env: NodeJS.ProcessEnv = { ...baseEnv, GEMINI_SYSTEM_MD: files.systemPromptFile };
	let child: GeminiChild;
	try {
		child = await runGemini(toGeminiArgs(model.id), { cwd: files.cwd, env, signal: options?.signal });
	} catch (error) {
		await removeTurnResources(bridge, files);
		throw error;
	}

	if (!child) {
		turn.fail(GeminiCliError.CliNotFound, "error");
		await removeTurnResources(bridge, files);
		return;
	}

	try {
		cliProcess = new GeminiProcess(
			child,
			bridge,
			files,
			turn,
			owner,
			options?.sessionId,
			configuration,
			structuredClone(conversationForReuse(context.messages)),
		);
		cliProcess.start(input.prompt, options?.signal);
	} catch (error) {
		await removeTurnResources(bridge, files);
		throw error;
	}
}

export function createGeminiCliStreamFunction(runGemini: RunGemini): StreamFunction<Api, SimpleStreamOptions> {
	const owner = Symbol("gemini-cli stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new GeminiTurn(stream, model);
		const env = externalCliEnv();
		const configuration = { request: configurationForReuse(model, context, String(options?.reasoning ?? "")), env };
		if (continueLiveProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) return stream;

		startProcess(runGemini, turn, model, context, options, owner, configuration, env).catch((error: unknown) => {
			console.error("gemini CLI turn failed:", error);
			turn.fail(
				options?.signal?.aborted
					? ABORT_MESSAGE
					: error instanceof GeminiLaunchError
						? error.message
						: START_FAILED_MESSAGE,
				options?.signal?.aborted ? "aborted" : "error",
			);
		});

		return stream;
	};
}

export const streamGeminiCli = createGeminiCliStreamFunction(createGeminiLauncher());
