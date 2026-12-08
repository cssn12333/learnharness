import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-study-notes-suite-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
const TMP_COURSE = path.join(TMP_ROOT, "Signals-Course");
const TMP_FORBIDDEN = path.join(TMP_ROOT, "Other-Folder");
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.mkdirSync(TMP_COURSE, { recursive: true });
fs.mkdirSync(TMP_FORBIDDEN, { recursive: true });

process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const {
	STUDY_NOTES_DIR_NAME,
	bilingualTeachingEnabled,
	extractAttachedPaths,
	extractChatIdFromNote,
	formatLessonNoteMarkdown,
	parentFolderOfPath,
	sanitizeNoteFileName,
	sanitizeUserSettings,
	resolveSettings,
	newUserMessage,
	directoryReferencePath,
	quoteFilePath,
} = await import("../src/core/index.ts");
const {
	parseAgentSettingsBody,
	stores,
	discoverCourseNotesForChat,
	generateAndSaveStudyNote,
	writeLessonNote,
} = await import("../src/server/index.ts");
const { saveLessonNoteTool } = await import("../src/agent/tools/study-notes.ts");
const { pastChatTools } = await import("../src/agent/tools/past-chats.ts");
const { composeSideChatInstructions } = await import("../src/agent/side-chat.ts");
const { BILINGUAL_TEACHING_RULE } = await import("../src/agent/teacher-agent.ts");
const noteRoute = await import("../app/api/chats/[id]/note/route.ts");

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeAssistantMessage(id: string, text: string) {
	return {
		id,
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "faux",
		provider: "faux",
		model: "faux-model",
		usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

describe("core/study-notes helpers", () => {
	it("extracts deduplicated rooted paths and normalizes course directories without 学习笔记 nesting", () => {
		const ppt = path.join(TMP_COURSE, "Lecture 1.pdf");
		const existingNote = path.join(TMP_COURSE, STUDY_NOTES_DIR_NAME, "old.md");
		const dirRef = directoryReferencePath(TMP_COURSE);
		const msg = {
			...newUserMessage(`Please inspect ${quoteFilePath(ppt)}, ${quoteFilePath(existingNote)}, and ${quoteFilePath(dirRef)} and ${quoteFilePath(ppt)}`),
			id: "u1",
		};
		assert.deepEqual(extractAttachedPaths([msg]), [ppt, existingNote, dirRef]);
		assert.deepEqual(parentFolderOfPath(ppt), { folder: TMP_COURSE, sourceStem: "Lecture 1" });
		assert.deepEqual(parentFolderOfPath(existingNote), { folder: TMP_COURSE, sourceStem: "old" });
		assert.deepEqual(parentFolderOfPath(dirRef), { folder: TMP_COURSE });
	});

	it("sanitizes filenames safely and round-trips provenance markers", () => {
		assert.equal(sanitizeNoteFileName('Lec 1: <Signal/Filter>?*.md'), "Lec 1-Signal-Filter");
		assert.equal(sanitizeNoteFileName("   ", "fallback-note"), "fallback-note");
		const md = formatLessonNoteMarkdown({
			chatId: "chat_abc123",
			title: "Lecture 1",
			updatedAt: "2026-12-01T00:00:00.000Z",
			sourceFiles: ["Lecture1.pdf"],
			mastered: ["Convolution integral", "- Impulse response"],
			mistakes: "Confused causal vs stable",
			keyTerms: ["LTI system: linear time-invariant"],
			handoffSummary: "Ready for Fourier series.",
		});
		assert.equal(extractChatIdFromNote(md), "chat_abc123");
		assert.match(md, /## 核心知识点与已掌握内容/);
		assert.match(md, /## 易错点与薄弱环节/);
		assert.match(md, /## 关键术语与公式对照/);
		assert.match(md, /## 下次学习衔接摘要/);
	});
});

describe("bilingualTeaching settings & prompt composition", () => {
	it("sanitizes, resolves, and defaults bilingualTeaching by UI language unless overridden", () => {
		assert.deepEqual(sanitizeUserSettings({ version: 1, agent: { bilingualTeaching: { enabled: true } } })?.agent?.bilingualTeaching, { enabled: true });
		assert.deepEqual(sanitizeUserSettings({ version: 1, agent: { bilingualTeaching: { enabled: "yes" } } })?.agent?.bilingualTeaching, undefined);
		assert.deepEqual(parseAgentSettingsBody({ bilingualTeaching: { enabled: false } }), { ok: true, settings: { bilingualTeaching: { enabled: false } } });
		assert.equal(parseAgentSettingsBody({ bilingualTeaching: { enabled: 1 } }).ok, false);

		assert.equal(bilingualTeachingEnabled(resolveSettings({ version: 1, general: { language: "en" } })), false);
		assert.equal(bilingualTeachingEnabled(resolveSettings({ version: 1, general: { language: "zh" } })), true);
		assert.equal(bilingualTeachingEnabled(resolveSettings({ version: 1, general: { language: "zh" }, agent: { bilingualTeaching: { enabled: false } } })), false);
		assert.equal(bilingualTeachingEnabled(resolveSettings({ version: 1, general: { language: "en" }, agent: { bilingualTeaching: { enabled: true } } })), true);
	});

	it("keeps composeSideChatInstructions unchanged by default and appends extraInstructions when passed", () => {
		const plain = composeSideChatInstructions({});
		assert.equal(plain.includes("Chinese Explanation + English Terms"), false);
		const bilingual = composeSideChatInstructions({}, { extraInstructions: [BILINGUAL_TEACHING_RULE] });
		assert.ok(bilingual.includes("Chinese Explanation + English Terms"));
	});
});

describe("server/study-notes destination, updates, security & discovery", () => {
	it("writes to <courseFolder>/学习笔记, updates in place, disambiguates collisions, and excludes self during discovery", () => {
		const ppt1 = path.join(TMP_COURSE, "Lecture-1.pptx");
		fs.writeFileSync(ppt1, "fake slide");

		const chat1 = stores.chatStore.createChat("Lecture 1 Signals");
		stores.chatStore.saveMessages(chat1.id, [
			{ ...newUserMessage(`Study ${quoteFilePath(ppt1)}`), id: "c1-u1" },
			makeAssistantMessage("c1-a1", "We covered continuous-time convolution."),
		]);

		const firstSave = writeLessonNote(chat1.id, {
			title: "Lecture 1 Signals",
			mastered: "Understood convolution integral.",
			handoffSummary: "Proceed to Lecture 2.",
		});
		assert.equal(firstSave.isCourseFolder, true);
		assert.equal(firstSave.updated, false);
		assert.equal(firstSave.dir, path.join(TMP_COURSE, STUDY_NOTES_DIR_NAME));
		assert.equal(path.basename(firstSave.filePath), "Lecture-1-学习笔记.md");
		assert.equal(extractChatIdFromNote(fs.readFileSync(firstSave.filePath, "utf8")), chat1.id);

		const updateSave = writeLessonNote(chat1.id, {
			title: "Lecture 1 Signals (Updated)",
			mastered: "Updated mastery notes.",
			handoffSummary: "Ready for Lecture 2.",
		});
		assert.equal(updateSave.filePath, firstSave.filePath);
		assert.equal(updateSave.updated, true);
		assert.match(fs.readFileSync(firstSave.filePath, "utf8"), /Updated mastery notes/);

		// Different chat targeting the same filename disambiguates cleanly instead of overwriting.
		const chat2 = stores.chatStore.createChat("Lecture 1 Retake");
		stores.chatStore.saveMessages(chat2.id, [
			{ ...newUserMessage(`Study ${quoteFilePath(ppt1)}`), id: "c2-u1" },
			makeAssistantMessage("c2-a1", "Second session content."),
		]);
		const secondSave = writeLessonNote(chat2.id, {
			title: "Lecture 1 Retake",
			mastered: "Second pass.",
			handoffSummary: "Move on.",
		});
		assert.notEqual(secondSave.filePath, firstSave.filePath);
		assert.ok(fs.existsSync(firstSave.filePath));
		assert.equal(extractChatIdFromNote(fs.readFileSync(firstSave.filePath, "utf8")), chat1.id);
		assert.equal(extractChatIdFromNote(fs.readFileSync(secondSave.filePath, "utf8")), chat2.id);

		// Discovery for chat2 sees chat1's note and excludes chat2's own note.
		const discoveredForChat2 = discoverCourseNotesForChat(chat2.id);
		assert.equal(discoveredForChat2.some((n) => n.filePath === firstSave.filePath), true);
		assert.equal(discoveredForChat2.some((n) => n.filePath === secondSave.filePath), false);
	});

	it("falls back to app notes folder (with sidebar folder) when unattached, or when sensitive/restricted", () => {
		const chatNoFiles = stores.chatStore.createChat("Unattached Concept");
		stores.chatStore.saveMessages(chatNoFiles.id, [
			{ ...newUserMessage("Explain eigenvalues"), id: "nf-u1" },
			makeAssistantMessage("nf-a1", "An eigenvalue satisfies Av = lambda v."),
		]);
		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [{ id: "folder-signals", name: "Signals & Systems", parentId: null, createdAt: "2026-12-01T00:00:00.000Z" }],
			placements: { [chatNoFiles.id]: { folderId: "folder-signals" } },
		});

		const fallbackSave = writeLessonNote(chatNoFiles.id, {
			title: "Eigenvalues",
			mastered: "Eigenvalue equation.",
			handoffSummary: "Next: eigenvectors.",
		});
		assert.equal(fallbackSave.isCourseFolder, false);
		assert.equal(path.dirname(fallbackSave.filePath), path.join(TMP_DATA, "notes", "Signals & Systems"));

		// Sensitive paths (both home .ssh and a real .env dir in temp) must fall back safely
		const sensitiveChat = stores.chatStore.createChat("Sensitive Path Check");
		const sshDir = path.join(os.homedir(), ".ssh");
		const sensitiveSave = writeLessonNote(sensitiveChat.id, {
			targetDir: sshDir,
			title: "Should Fallback",
			mastered: "Safe",
			handoffSummary: "Safe",
		});
		assert.equal(sensitiveSave.isCourseFolder, false);
		assert.equal(sensitiveSave.filePath.startsWith(path.join(TMP_DATA, "notes")), true);
		assert.equal(fs.existsSync(path.join(sshDir, STUDY_NOTES_DIR_NAME)), false);

		const tempEnvDir = path.join(TMP_ROOT, ".env");
		fs.mkdirSync(tempEnvDir, { recursive: true });
		const envSave = writeLessonNote(sensitiveChat.id, {
			targetDir: tempEnvDir,
			title: "Env Fallback",
			mastered: "Safe",
			handoffSummary: "Safe",
		});
		assert.equal(envSave.isCourseFolder, false);
		assert.equal(fs.existsSync(path.join(tempEnvDir, STUDY_NOTES_DIR_NAME)), false);

		// Restricted fileAccess blocks forbidden directories
		stores.settingsStore.writeSettings({
			version: 1,
			agent: { fileAccess: { restricted: true, folders: [TMP_COURSE] } },
		});
		const restrictedChat = stores.chatStore.createChat("Restricted Check");
		const forbiddenSave = writeLessonNote(restrictedChat.id, {
			targetDir: TMP_FORBIDDEN,
			title: "Blocked Target",
			mastered: "Safe",
			handoffSummary: "Safe",
		});
		assert.equal(forbiddenSave.isCourseFolder, false);
		assert.equal(fs.existsSync(path.join(TMP_FORBIDDEN, STUDY_NOTES_DIR_NAME)), false);
		stores.settingsStore.writeSettings({ version: 1, agent: { fileAccess: { restricted: false, folders: [] } } });
	});
});

describe("save_lesson_note, list_past_chats, read_past_chat tools & /api/chats/[id]/note", () => {
	it("lists past chats prioritizing same folder and reads clean markdown without raw base64 or internal markers", async () => {
		const folder = { id: "fld-dsp", name: "DSP", parentId: null, createdAt: "2026-12-01T00:00:00.000Z" };
		const past = stores.chatStore.createChat("DSP Lecture 1");
		const other = stores.chatStore.createChat("History 101");
		const current = stores.chatStore.createChat("DSP Lecture 2");

		stores.sourceOrganizationStore.write({
			version: 1,
			folders: [folder],
			placements: {
				[past.id]: { folderId: folder.id },
				[current.id]: { folderId: folder.id },
			},
		});

		const base64Secret = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAA";
		const slide1 = path.join(TMP_COURSE, "DSP_Lec1.pdf");
		stores.chatStore.saveMessages(past.id, [
			{ ...newUserMessage(`Read ${quoteFilePath(slide1)}`), id: "p-u1" },
			{
				id: "p-img-res",
				role: "toolResult",
				toolCallId: "tc-read-img",
				toolName: "read",
				content: [
					{ type: "text", text: "Read image" },
					{ type: "image", data: base64Secret, mimeType: "image/png" },
				],
				isError: false,
				timestamp: Date.now(),
			} as never,
			makeAssistantMessage("p-a1", "FFT lowers DFT complexity from O(N^2) to O(N log N)."),
		]);
		stores.chatStore.saveMessages(other.id, [
			{ ...newUserMessage("Hello history"), id: "o-u1" },
			makeAssistantMessage("o-a1", "Roman empire summary."),
		]);

		const tools = pastChatTools({
			currentChatId: current.id,
			chatStore: stores.chatStore,
			folderNameForChat: (id) => {
				const placed = stores.sourceOrganizationStore.read().placements[id]?.folderId;
				return placed === folder.id ? folder.name : undefined;
			},
		});

		const listOut = await tools.list_past_chats!.execute("call-1", {});
		const listText = (listOut.content[0] as { text: string }).text;
		assert.match(listText, /same folder: DSP/);
		assert.match(listText, /DSP_Lec1\.pdf/);
		assert.equal(listText.includes(current.id), false);
		assert.ok(listText.indexOf(past.id) < listText.indexOf(other.id));

		const readOut = await tools.read_past_chat!.execute("call-2", { chatId: past.id });
		const readText = (readOut.content[0] as { text: string }).text;
		assert.match(readText, /DSP Lecture 1/);
		assert.match(readText, /FFT lowers DFT complexity/);
		assert.equal(readText.includes(base64Secret), false);

		const slicedOut = await tools.read_past_chat!.execute("call-3", { chatId: past.id, offset: 1, limit: 2 });
		const slicedText = (slicedOut.content[0] as { text: string }).text;
		assert.match(slicedText, /more lines in session\. Use offset=3 to continue/);

		const saveTool = saveLessonNoteTool({
			saveNote: async (input) => writeLessonNote(current.id, input),
		});
		const savedOut = await saveTool.execute("call-4", {
			title: "DSP Lecture 2",
			mastered: "Radix-2 FFT",
			handoffSummary: "Ready for IIR filters.",
		});
		assert.equal((savedOut.details as { ok: boolean }).ok, true);
	});

	it("handles GET/POST /api/chats/[id]/note with same-origin guard, faux summary, and no-model fallback", async () => {
		const ppt = path.join(TMP_COURSE, "Lecture-3.pdf");
		fs.writeFileSync(ppt, "fake pdf bytes");
		const chat = stores.chatStore.createChat("Lecture 3 Summary");
		stores.chatStore.saveMessages(chat.id, [
			{ ...newUserMessage(`Attach ${quoteFilePath(ppt)}`), id: "r-u1" },
			makeAssistantMessage("r-a1", "We derived the Laplace transform convergence region."),
		]);

		// Cross-site POST rejected
		const deniedRes = await noteRoute.POST(
			new Request(`http://localhost:3000/api/chats/${chat.id}/note`, {
				method: "POST",
				headers: { origin: "https://evil.example", host: "localhost:3000" },
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(deniedRes.status, 403);

		// No-model POST falls back cleanly to transcript export inside course folder
		const fallbackRes = await noteRoute.POST(
			new Request(`http://localhost:3000/api/chats/${chat.id}/note`, {
				method: "POST",
				headers: { origin: "http://localhost:3000", host: "localhost:3000", "sec-fetch-site": "same-origin" },
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(fallbackRes.status, 200);
		const fallbackJson = (await fallbackRes.json()) as { ok: boolean; mode: string; filePath: string; isCourseFolder: boolean };
		assert.equal(fallbackJson.ok, true);
		assert.equal(fallbackJson.mode, "transcript");
		assert.equal(fallbackJson.isCourseFolder, true);
		assert.equal(path.basename(fallbackJson.filePath), "Lecture-3-学习笔记.md");

		// GET reports existingNotePath
		const getRes = await noteRoute.GET(
			new Request(`http://localhost:3000/api/chats/${chat.id}/note`),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(getRes.status, 200);
		const getJson = (await getRes.json()) as { existingNotePath: string | null; isCourseFolder: boolean };
		assert.equal(getJson.existingNotePath, fallbackJson.filePath);
		assert.equal(getJson.isCourseFolder, true);

		// Direct generateAndSaveStudyNote with faux engine produces summary mode
		const faux = createFauxCore({});
		faux.setResponses([
			fauxAssistantMessage([fauxText("# Lecture 3\n\n## 核心知识点与已掌握内容\n- Laplace ROC\n\n## 下次学习衔接摘要\n- Next: Poles & Zeros")]),
		]);
		const summaryOutcome = await generateAndSaveStudyNote(chat.id, {
			engine: { model: faux.getModel(), streamFn: faux.streamSimple },
		});
		assert.equal(summaryOutcome.ok, true);
		if (summaryOutcome.ok) {
			assert.equal(summaryOutcome.mode, "summary");
			assert.equal(summaryOutcome.filePath, fallbackJson.filePath);
			assert.match(fs.readFileSync(summaryOutcome.filePath, "utf8"), /Laplace ROC/);
		}
	});

	it("read_past_chat advances pagination cleanly past a single line larger than 50KB", async () => {
		const giantChat = stores.chatStore.createChat("Giant Line Session");
		const hugeLine = "X".repeat(70_000);
		stores.chatStore.saveMessages(giantChat.id, [
			{ ...newUserMessage(`First line\n${hugeLine}\nFinal marker line`), id: "gl-u1" },
		]);
		const tools = pastChatTools({ currentChatId: "other-chat", chatStore: stores.chatStore });
		const firstPage = await tools.read_past_chat!.execute("call-1", { chatId: giantChat.id });
		const firstText = firstPage.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		const nextOffsetMatch = /Use offset=(\d+) to continue\./.exec(firstText);
		assert.ok(nextOffsetMatch, "first page should paginate before giant line");
		const giantOffset = Number(nextOffsetMatch[1]);

		const giantPage = await tools.read_past_chat!.execute("call-2", { chatId: giantChat.id, offset: giantOffset });
		const giantText = giantPage.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		assert.match(giantText, /\[line truncated\]/);
		const afterGiantMatch = /Use offset=(\d+) to continue\./.exec(giantText);
		assert.ok(afterGiantMatch, "oversized line must advance to following line");
		assert.ok(Number(afterGiantMatch[1]) > giantOffset, "next offset must strictly advance past oversized line");

		const tailPage = await tools.read_past_chat!.execute("call-3", { chatId: giantChat.id, offset: Number(afterGiantMatch[1]) });
		const tailText = tailPage.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		assert.match(tailText, /Final marker line/);
	});
});
