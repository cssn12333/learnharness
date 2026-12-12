import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ChatRecord, JobRecord } from "../src/core/contracts.ts";
import { sanitizeUserSettings, type UserSettings } from "../src/core/settings.ts";
import {
	isValidPiTreeId,
	mirrorChatToPiSession,
	mirrorJobToPiSession,
	resolvePiMirrorDir,
	shouldAutoMirrorPi,
	splitPiModel,
	syncAllChatsToPiSessions,
} from "../src/store/pi-session-mirror.ts";
import {
	piSessionMirrorGetResponse,
	piSessionMirrorPostResponse,
	piSessionMirrorPutResponse,
	syncPiSessionMirrorOnBoot,
} from "../src/server/pi-session-mirror.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Pi session JSONL mirror for CC Switch", () => {
	it("resolves target directory following Pi precedence rules", () => {
		const home = path.join(os.tmpdir(), "fake-home");
		assert.deepEqual(
			resolvePiMirrorDir({ env: {}, homeDir: home }),
			{ dir: path.join(home, ".pi", "agent", "sessions", "learnharness"), layout: "project" },
		);
		const customAgent = path.join(os.tmpdir(), "custom-agent");
		assert.deepEqual(
			resolvePiMirrorDir({ env: { PI_CODING_AGENT_DIR: customAgent }, homeDir: home }),
			{ dir: path.join(customAgent, "sessions", "learnharness"), layout: "project" },
		);
		const flatSessionDir = path.join(os.tmpdir(), "flat-pi-sessions");
		assert.deepEqual(
			resolvePiMirrorDir({ env: { PI_CODING_AGENT_SESSION_DIR: flatSessionDir }, homeDir: home }),
			{ dir: flatSessionDir, layout: "flat" },
		);
		assert.equal(resolvePiMirrorDir({ env: { PI_CODING_AGENT_SESSION_DIR: "~/pi-flat" }, homeDir: home }).dir, path.join(home, "pi-flat"));
	});

	it("splits model coordinates into learness provider + clean model ID", () => {
		assert.deepEqual(splitPiModel("custom:claude-opus-5-5"), { provider: "learnharness", model: "claude-opus-5-5" });
		assert.deepEqual(splitPiModel("openai:gpt-5.4"), { provider: "learnharness:openai", model: "gpt-5.4" });
		assert.deepEqual(splitPiModel("unknown"), { provider: "learnharness", model: "unknown" });
	});

	it("writes valid Pi v3 JSONL strictly append-only across turns, extractions, and renames", () => {
		const dir = makeTempDir("lh-pi-mirror-append-");
		try {
			const record: ChatRecord = {
				id: "chat_test_pi_01",
				title: "电介质与电导率",
				createdAt: "2026-12-01T10:00:00.000Z",
				updatedAt: "2026-12-01T10:01:00.000Z",
				messages: [
					{
						id: "u1",
						role: "user",
						content: [
							{ type: "text", text: "请讲解这一页 PPT" },
							{ type: "image", data: "QUJDREVGRw==", mimeType: "image/png" },
						],
						timestamp: 1796119200000,
					} as ChatRecord["messages"][number],
					{
						id: "a1",
						role: "assistant",
						content: [{ type: "text", text: "我们先看电导率定义。" }],
						api: "openai-completions",
						provider: "custom",
						model: "claude-opus-5-5",
						usage: {
							input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 1796119210000,
					} as ChatRecord["messages"][number],
				],
				turns: [
					{
						id: "turn_1",
						messageId: "a1",
						at: "2026-12-01T10:00:10.000Z",
						model: "custom:claude-opus-5-5",
						steps: [
							{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: undefined },
							{ inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 10, reasoningTokens: 5 },
						],
					},
				],
			};

			const first = mirrorChatToPiSession(record, { dir });
			assert.equal(first.skipped, false);
			assert.ok(first.appended >= 4);

			const filePath = path.join(dir, `${record.id}.jsonl`);
			const beforeBytes = fs.readFileSync(filePath);
			const beforeRaw = beforeBytes.toString("utf8");
			assert.equal(beforeRaw.endsWith("\n"), true);
			assert.equal(beforeRaw.includes("QUJDREVGRw=="), false, "must never leak base64 image payloads");
			assert.match(beforeRaw, /\[attached image\]/);

			// Re-running with identical data appends 0 bytes.
			const idempotent = mirrorChatToPiSession(record, { dir });
			assert.equal(idempotent.appended, 0);
			assert.deepEqual(fs.readFileSync(filePath), beforeBytes);

			// Add second turn, extraction, and rename -> strict append only!
			record.title = "固体物理第一章：电导率";
			record.updatedAt = "2026-12-01T10:05:00.000Z";
			record.turns!.push({
				id: "turn_2",
				messageId: "a2",
				at: "2026-12-01T10:04:00.000Z",
				model: "custom:gemini-4-neon",
				steps: [{ inputTokens: 200, outputTokens: 80, cacheReadTokens: 40, cacheWriteTokens: 0, reasoningTokens: undefined }],
			});
			record.extractions = [
				{
					startedAt: 1796119450000,
					at: "2026-12-01T10:04:30.000Z",
					durationMs: 1200,
					stages: {
						extractor: {
							model: "custom:gemini-4-neon",
							steps: [{ inputTokens: 60, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: undefined }],
						},
						auditor: {
							model: "custom:gemini-4-neon",
							steps: [{ inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: undefined }],
						},
					},
				},
			];

			const second = mirrorChatToPiSession(record, { dir });
			assert.equal(second.appended, 4); // rename session_info + turn_2 + extractor + auditor
			const afterBytes = fs.readFileSync(filePath);
			assert.equal(afterBytes.subarray(0, beforeBytes.length).equals(beforeBytes), true, "earlier bytes must be byte-for-byte unchanged");

			const lines = afterBytes.toString("utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
			const header = lines[0]!;
			assert.equal(header.type, "session");
			assert.equal(header.version, 3);
			assert.equal(header.id, record.id);

			const treeEntries = lines.slice(1);
			const seenIds = new Set<string>();
			for (const entry of treeEntries) {
				const id = String(entry.id);
				assert.equal(isValidPiTreeId(id), true);
				assert.equal(seenIds.has(id), false);
				if (entry.parentId !== null) {
					assert.equal(seenIds.has(String(entry.parentId)), true, "parentId must link cleanly to an earlier tree entry");
				}
				seenIds.add(id);
			}

			const assistantMessages = treeEntries
				.filter((e) => e.type === "message" && (e.message as Record<string, unknown>)?.role === "assistant")
				.map((e) => e.message as Record<string, unknown>);
			assert.equal(assistantMessages.length, 4);
			assert.deepEqual(assistantMessages[0]!.usage, {
				input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180,
			});
			assert.equal(assistantMessages[0]!.provider, "learnharness");
			assert.equal(assistantMessages[0]!.model, "claude-opus-5-5");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips empty chats with no billable usage and sanitizes piSessionMirror settings", () => {
		const dir = makeTempDir("lh-pi-mirror-empty-");
		try {
			const emptyChat: ChatRecord = {
				id: "chat_empty_01",
				title: "Empty",
				createdAt: "2026-12-01T10:00:00.000Z",
				updatedAt: "2026-12-01T10:00:00.000Z",
				messages: [],
			};
			const res = mirrorChatToPiSession(emptyChat, { dir });
			assert.equal(res.skipped, true);
			assert.equal(fs.existsSync(path.join(dir, "chat_empty_01.jsonl")), false);

			assert.equal(shouldAutoMirrorPi(null, { NODE_ENV: "test" }), false);
			assert.equal(shouldAutoMirrorPi(null, { NODE_ENV: "test", LH_PI_SESSION_MIRROR_DIR: dir }), true);
			assert.equal(shouldAutoMirrorPi({ version: 1, piSessionMirror: { enabled: false } }, { NODE_ENV: "production" }), false);
			assert.equal(shouldAutoMirrorPi({ version: 1 }, { NODE_ENV: "production", LH_PI_SESSION_MIRROR: "0" }), false);

			assert.deepEqual(sanitizeUserSettings({ version: 1, piSessionMirror: { enabled: false } })?.piSessionMirror, { enabled: false });
			assert.deepEqual(sanitizeUserSettings({ version: 1, piSessionMirror: { enabled: "bad" } })?.piSessionMirror, {});
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("enforces same-origin HTTP guards and executes boot + manual sync", async () => {
		const dir = makeTempDir("lh-pi-mirror-http-");
		try {
			const chat: ChatRecord = {
				id: "chat_http_sync_1",
				title: "HTTP Test",
				createdAt: "2026-12-01T10:00:00.000Z",
				updatedAt: "2026-12-01T10:00:00.000Z",
				messages: [],
				turns: [{
					id: "t1",
					messageId: "m1",
					at: "2026-12-01T10:00:01.000Z",
					model: "custom:claude-opus-5-5",
					steps: [{ inputTokens: 12, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: undefined }],
				}],
			};

			const badGet = await piSessionMirrorGetResponse(
				new Request("http://localhost:3000/api/pi-session-mirror", {
					headers: { origin: "https://evil.invalid", "x-learnharness-pi-mirror": "1" },
				}),
			);
			assert.equal(badGet.status, 403);

			let settings: UserSettings = { version: 1, piSessionMirror: { enabled: false } };
			const putEnable = await piSessionMirrorPutResponse(
				new Request("http://localhost:3000/api/pi-session-mirror", {
					method: "PUT",
					headers: { origin: "http://localhost:3000", "x-learnharness-pi-mirror": "1", "content-type": "application/json" },
					body: JSON.stringify({ enabled: true }),
				}),
				{
					readRecord: () => settings,
					writeRecord: (next) => { settings = next as UserSettings; return settings; },
					loadChats: () => [chat],
					mirrorOptions: { dir },
					trustedMutation: () => true,
				},
			);
			assert.equal(putEnable.status, 200);
			const putBody = await putEnable.json() as { enabled: boolean; mirroredFiles: number; sync?: { entriesAppended: number } };
			assert.equal(putBody.enabled, true);
			assert.equal(putBody.mirroredFiles, 1);
			assert.ok((putBody.sync?.entriesAppended ?? 0) >= 2);

			const postSync = await piSessionMirrorPostResponse(
				new Request("http://localhost:3000/api/pi-session-mirror", {
					method: "POST",
					headers: { origin: "http://localhost:3000", "x-learnharness-pi-mirror": "1" },
				}),
				{ loadChats: () => [chat], mirrorOptions: { dir }, trustedMutation: () => true },
			);
			assert.equal(postSync.status, 200);
			const postBody = await postSync.json() as { entriesAppended: number; mirroredFiles: number };
			assert.equal(postBody.entriesAppended, 0);
			assert.equal(postBody.mirroredFiles, 1);

			const bootRes = syncPiSessionMirrorOnBoot({
				readRecord: () => ({ version: 1 }),
				loadChats: () => [chat],
				mirrorOptions: { dir, env: { NODE_ENV: "production" } },
				force: true,
			});
			assert.equal(bootRes?.chatsScanned, 1);

			// Repeated identical short user messages without explicit ids must both be mirrored.
			const dupChat: ChatRecord = {
				...chat,
				id: "chat_dup_short_msg",
				messages: [
					{ role: "user", content: "继续", timestamp: 1 } as unknown as ChatRecord["messages"][number],
					{ role: "user", content: "继续", timestamp: 2 } as unknown as ChatRecord["messages"][number],
				],
			};
			const dupRes = mirrorChatToPiSession(dupChat, { dir });
			const dupLines = fs.readFileSync(dupRes.filePath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; id?: string; message?: { role?: string } });
			const dupUsers = dupLines.filter((l) => l.type === "message" && l.message?.role === "user");
			assert.equal(dupUsers.length, 2);
			assert.notEqual(dupUsers[0]?.id, dupUsers[1]?.id);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("mirrors background subagent job calls strictly append-only and supports legacy terminal fallback", () => {
		const dir = makeTempDir("lh-pi-mirror-jobs-");
		try {
			const jobWithCalls: JobRecord = {
				id: "job_pdf_test_01",
				chatId: "chat_job_mirror_01",
				kind: "pdf",
				toolCallId: "tc_pdf_01",
				activity: "Inspect lecture slides",
				status: "running",
				createdAt: "2026-12-12T02:00:00.000Z",
				updatedAt: "2026-12-12T02:01:00.000Z",
				usage: {
					model: "antigravity-cli:gemini-4-hydrogen",
					inputTokens: 1200,
					outputTokens: 300,
					cacheReadTokens: 400,
					cacheWriteTokens: 0,
					reasoningTokens: undefined,
					steps: 1,
					calls: [
						{ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400, cacheWriteTokens: 0, reasoningTokens: undefined },
					],
				},
			};

			// First call while job is still running creates session header + appends call 0 immediately.
			const first = mirrorJobToPiSession(jobWithCalls, { dir });
			assert.equal(first.skipped, false);
			assert.equal(first.appended, 2);
			const filePath = path.join(dir, "chat_job_mirror_01.jsonl");
			const bytes1 = fs.readFileSync(filePath);

			// Second call lands in job.usage.calls -> only the new call is appended byte-strictly.
			const updatedJob: JobRecord = {
				...jobWithCalls,
				status: "done",
				updatedAt: "2026-12-12T02:02:00.000Z",
				usage: {
					...jobWithCalls.usage!,
					inputTokens: 3200,
					outputTokens: 550,
					cacheReadTokens: 1400,
					calls: [
						...jobWithCalls.usage!.calls!,
						{ inputTokens: 2000, outputTokens: 250, cacheReadTokens: 1000, cacheWriteTokens: 0, reasoningTokens: undefined },
					],
				},
			};
			const second = mirrorJobToPiSession(updatedJob, { dir });
			assert.equal(second.appended, 1);
			const bytes2 = fs.readFileSync(filePath);
			assert.equal(bytes2.subarray(0, bytes1.length).equals(bytes1), true, "prior bytes must remain immutable");

			// Re-syncing is idempotent (0 bytes appended).
			const third = mirrorJobToPiSession(updatedJob, { dir });
			assert.equal(third.appended, 0);

			// Legacy job without calls[] only mirrors once terminal (prevents double counting while running).
			const legacyRunning: JobRecord = {
				id: "job_legacy_02",
				chatId: "chat_job_mirror_01",
				kind: "visual",
				toolCallId: "tc_vis_02",
				activity: "Legacy diagram",
				status: "running",
				createdAt: "2026-12-12T02:03:00.000Z",
				updatedAt: "2026-12-12T02:03:10.000Z",
				usage: {
					model: "custom:claude-opus-5-5",
					inputTokens: 500,
					outputTokens: 100,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					reasoningTokens: undefined,
					steps: 1,
				},
			};
			assert.equal(mirrorJobToPiSession(legacyRunning, { dir }).appended, 0);

			const legacyDone: JobRecord = { ...legacyRunning, status: "done" };
			const syncSummary = syncAllChatsToPiSessions([], { dir }, [updatedJob, legacyDone]);
			assert.equal(syncSummary.entriesAppended, 1);

			const lines = fs.readFileSync(filePath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
			const assistantEntries = lines.filter((e) => e.type === "message" && (e.message as Record<string, unknown>)?.role === "assistant");
			assert.equal(assistantEntries.length, 3);
			const lastMsg = assistantEntries[2]!.message as { model: string; usage: { input: number; output: number; totalTokens: number } };
			assert.equal(lastMsg.model, "claude-opus-5-5");
			assert.deepEqual(lastMsg.usage, { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 600 });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
