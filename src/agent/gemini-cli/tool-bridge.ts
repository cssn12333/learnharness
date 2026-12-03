import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { ImageContent, JsonObject, TextContent, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";

export const GEMINI_BRIDGE_SERVER_NAME = "learnharness";

const MCP_PREFIX = `mcp__${GEMINI_BRIDGE_SERVER_NAME}__`;
const SHORT_PREFIX = `${GEMINI_BRIDGE_SERVER_NAME}__`;
const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;
const MCP_TIMEOUT_MS = 30 * 60_000;

export type GeminiPendingToolCall = { id: string; name: string; arguments: JsonObject };

type BridgeCallbacks = {
	onCall(): void;
	onError(error: Error): void;
	onCancel?(call: GeminiPendingToolCall): void;
};

export type GeminiToolBridge = {
	settingsJson: string;
	waitForToolCalls(count: number): Promise<GeminiPendingToolCall[]>;
	resolveToolCall(call: GeminiPendingToolCall, result: ToolResultMessage): void;
	getPendingToolCalls(): GeminiPendingToolCall[];
	close(): Promise<void>;
};

export function normalizeGeminiToolName(name: string): string {
	if (name.startsWith(MCP_PREFIX)) return name.slice(MCP_PREFIX.length);
	if (name.startsWith(SHORT_PREFIX)) return name.slice(SHORT_PREFIX.length);
	return name;
}

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	return block.type === "text"
		? { type: "text", text: block.text }
		: { type: "image", data: block.data, mimeType: block.mimeType };
}

function toCallToolResult(result: ToolResultMessage): CallToolResult {
	return { content: result.content.map(toMcpContent), isError: result.isError };
}

function toMcpTool(tool: Tool): McpTool {
	return { name: tool.name, description: tool.description, inputSchema: tool.parameters as McpTool["inputSchema"] };
}

class ToolCallQueue {
	private readonly results = new Map<GeminiPendingToolCall, (result: CallToolResult) => void>();
	private waiters: Array<{ count: number; resolve: (calls: GeminiPendingToolCall[]) => void; reject: (error: Error) => void }> = [];

	add(call: GeminiPendingToolCall, signal: AbortSignal, onCancel?: (call: GeminiPendingToolCall) => void): Promise<CallToolResult> {
		const result = new Promise<CallToolResult>((resolve) => {
			const cancel = () => {
				const settle = this.results.get(call);
				if (!settle) return;
				settle({ content: [{ type: "text", text: "MCP request cancelled" }], isError: true });
				onCancel?.(call);
			};
			this.results.set(call, (value) => {
				this.results.delete(call);
				signal.removeEventListener("abort", cancel);
				resolve(value);
			});
			signal.addEventListener("abort", cancel, { once: true });
			if (signal.aborted) cancel();
		});
		this.wakeWaiters();
		return result;
	}

	waitFor(count: number): Promise<GeminiPendingToolCall[]> {
		return new Promise((resolve, reject) => {
			this.waiters.push({ count, resolve, reject });
			this.wakeWaiters();
		});
	}

	resolve(call: GeminiPendingToolCall, result: ToolResultMessage): void {
		this.results.get(call)?.(toCallToolResult(result));
	}

	list(): GeminiPendingToolCall[] {
		return [...this.results.keys()];
	}

	clear(): void {
		for (const settle of this.results.values()) {
			settle({ content: [{ type: "text", text: "MCP bridge closed" }], isError: true });
		}
		for (const waiter of this.waiters) waiter.reject(new Error("gemini-cli tool bridge closed"));
		this.waiters = [];
	}

	private wakeWaiters(): void {
		const calls = this.list();
		const ready = this.waiters.filter((waiter) => calls.length >= waiter.count);
		this.waiters = this.waiters.filter((waiter) => calls.length < waiter.count);
		for (const waiter of ready) waiter.resolve(calls);
	}
}

function createMcpServer(tools: Tool[], queue: ToolCallQueue, callbacks?: BridgeCallbacks): Server {
	const server = new Server({ name: GEMINI_BRIDGE_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(toMcpTool) }));

	const seenIds = new Set<string>();
	let nextCallNumber = 0;

	server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
		const name = normalizeGeminiToolName(request.params.name);
		if (!tools.some((tool) => tool.name === name)) {
			const error = new McpError(ErrorCode.InvalidParams, "gemini CLI requested an undeclared harness tool");
			callbacks?.onError(error);
			throw error;
		}
		const metaId = request.params._meta?.["toolUseId"] ?? request.params._meta?.["claudecode/toolUseId"];
		let id = typeof metaId === "string" && metaId.trim() ? metaId.trim() : `gemini_tool_${++nextCallNumber}_${randomUUID().slice(0, 8)}`;
		while (seenIds.has(id)) id = `gemini_tool_${++nextCallNumber}_${randomUUID().slice(0, 8)}`;
		seenIds.add(id);

		const result = queue.add(
			{ id, name, arguments: (request.params.arguments ?? {}) as JsonObject },
			extra.signal,
			callbacks?.onCancel,
		);
		callbacks?.onCall();
		return result;
	});

	return server;
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function createHttpServer(transport: StreamableHTTPServerTransport, authorization: string): http.Server {
	const expected = Buffer.from(authorization);
	return http.createServer((req, res) => {
		if (!isAuthorized(req.headers.authorization, expected)) {
			res.writeHead(401).end();
			return;
		}
		transport.handleRequest(req, res).catch((error: unknown) => {
			console.error("gemini-cli tool bridge request failed", error);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
}

function listen(server: http.Server): Promise<AddressInfo> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => resolve(server.address() as AddressInfo));
	});
}

function closeHttpServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

function toSettingsJson(port: number, authorization: string): string {
	return JSON.stringify({
		mcpServers: {
			[GEMINI_BRIDGE_SERVER_NAME]: {
				httpUrl: `http://${LOOPBACK_HOST}:${port}/mcp`,
				headers: { Authorization: authorization },
				trust: true,
				timeout: MCP_TIMEOUT_MS,
			},
		},
		mcp: { allowed: [GEMINI_BRIDGE_SERVER_NAME] },
		tools: { core: [] },
	});
}

export async function createGeminiToolBridge(tools: Tool[], callbacks?: BridgeCallbacks): Promise<GeminiToolBridge> {
	const authorization = `Bearer ${randomBytes(TOKEN_BYTES).toString("hex")}`;
	const queue = new ToolCallQueue();
	const mcpServer = createMcpServer(tools, queue, callbacks);
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
	await mcpServer.connect(transport);

	const httpServer = createHttpServer(transport, authorization);
	let port: number;
	try {
		({ port } = await listen(httpServer));
	} catch (error) {
		await mcpServer.close();
		throw error;
	}

	return {
		settingsJson: toSettingsJson(port, authorization),
		waitForToolCalls: (count) => queue.waitFor(count),
		resolveToolCall: (call, result) => queue.resolve(call, result),
		getPendingToolCalls: () => queue.list(),
		close: async () => {
			queue.clear();
			await mcpServer.close();
			await closeHttpServer(httpServer);
		},
	};
}
