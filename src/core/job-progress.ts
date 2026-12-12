/**
 * Pure background-task progress model and bilingual formatting helpers.
 *
 * Honest progress doctrine:
 * - Determinate pipelines (extraction stages + chunk ratios) report a real
 *   0..100 percentage alongside their current stage.
 * - Open-ended agent loops (research, demo, visual, pdf, plugin) never invent
 *   fake completion percentages — they expose a discrete stage pipeline,
 *   optional concrete counters (PDF pages, sources read, turn budget), and
 *   live ephemeral streaming telemetry (queued / thinking / tool-calling /
 *   tool-running / writing).
 *
 * Pure and browser-safe: shared by server runners, API projections, and UI
 * surfaces via the `@/src/core` barrel.
 */

import type { JobKind } from "./contracts/jobs.ts";
import type { UiLocale } from "./settings.ts";

export type ProgressStreamState =
	| "queued"
	| "thinking"
	| "writing"
	| "tool-calling"
	| "tool-running";

export interface JobProgressUnit {
	kind: "pages" | "chunks" | "turns" | "sources";
	current: number;
	total?: number;
}

export interface JobProgressLive {
	state: ProgressStreamState;
	/** Tool currently being generated or executed (e.g. "write_demo", "pdf_render"). */
	toolName?: string;
	/** Approximate output characters streamed in the active assistant turn. */
	chars?: number;
	/** 1-based step/turn index within the current run. */
	step?: number;
	/** 1-based waiting position when queued behind worker request concurrency limits. */
	queuePosition?: number;
}

export interface JobProgress {
	/** 0-based active stage index within the task's stage pipeline. */
	stageIndex: number;
	/** Total stages in the task's stage pipeline (>= 1). */
	stageCount: number;
	/** Machine key for the active stage (localized at render time). */
	stageKey: string;
	/** True only when percent reflects genuine deterministic pipeline progress. */
	determinate: boolean;
	/** 0..100 integer when determinate; omitted for open-ended agent loops. */
	percent?: number;
	/** Concrete item progress when available (chunks, PDF pages, sources, turns). */
	unit?: JobProgressUnit;
	/** Live ephemeral streaming state (memory-only, never written to disk). */
	live?: JobProgressLive;
}

interface StageDef {
	key: string;
	en: string;
	zh: string;
}

const EXTRACTION_STAGES: readonly StageDef[] = [
	{ key: "queued", en: "Queued", zh: "排队准备" },
	{ key: "extracting", en: "Extracting", zh: "提取知识" },
	{ key: "waiting", en: "Waiting for merge", zh: "等待合并" },
	{ key: "auditing", en: "Auditing", zh: "核对去重" },
	{ key: "merging", en: "Merging", zh: "写入图谱" },
];

const DEMO_STAGES: readonly StageDef[] = [
	{ key: "writing", en: "Writing", zh: "编写代码" },
	{ key: "testing", en: "Testing", zh: "浏览器测试" },
	{ key: "verifying", en: "Finalizing", zh: "校验收尾" },
];

const VISUAL_SCRATCH_STAGES: readonly StageDef[] = [
	{ key: "drawing", en: "Drawing", zh: "绘制图形" },
	{ key: "inspecting", en: "Inspecting", zh: "渲染审图" },
	{ key: "finishing", en: "Finalizing", zh: "输出说明" },
];

const VISUAL_ANNOTATION_STAGES: readonly StageDef[] = [
	{ key: "preparing", en: "Preparing", zh: "准备原图" },
	{ key: "drawing", en: "Annotating", zh: "绘制标注" },
	{ key: "inspecting", en: "Inspecting", zh: "渲染审图" },
	{ key: "finishing", en: "Finalizing", zh: "输出说明" },
];

const PDF_STAGES: readonly StageDef[] = [
	{ key: "triage", en: "Triaging", zh: "探查结构" },
	{ key: "reading", en: "Reading", zh: "阅读页面" },
	{ key: "synthesizing", en: "Summarizing", zh: "整理摘要" },
];

const RESEARCH_STAGES: readonly StageDef[] = [
	{ key: "searching", en: "Searching", zh: "检索资料" },
	{ key: "reading", en: "Reading", zh: "阅读来源" },
	{ key: "synthesizing", en: "Summarizing", zh: "整理摘要" },
];

const PLUGIN_STAGES: readonly StageDef[] = [
	{ key: "queued", en: "Queued", zh: "排队中" },
	{ key: "running", en: "Running", zh: "执行中" },
	{ key: "submitting", en: "Submitting", zh: "提交结果" },
];

const EXTRACTION_STAGE_WEIGHT: Record<string, number> = {
	queued: 0.06,
	extracting: 0.28,
	waiting: 0.56,
	auditing: 0.74,
	merging: 0.94,
};

/** Localized extraction phase label (preserves exact English phase tokens). */
export function extractionPhaseLabel(phase: string | undefined, locale: UiLocale = "en"): string {
	const raw = phase ?? "running";
	if (locale !== "zh") return `Extraction — ${raw}`;
	const found = EXTRACTION_STAGES.find((s) => s.key === raw);
	return `知识提取 — ${found ? found.zh : "运行中"}`;
}

/** Deterministic progress for an extraction run (single or multi-chunk). */
export function deriveExtractionProgress(
	phase: string | undefined,
	part?: { i: number; n: number },
	live?: JobProgressLive,
): JobProgress {
	const key = phase && EXTRACTION_STAGES.some((s) => s.key === phase) ? phase : "queued";
	const stageIndex = Math.max(0, EXTRACTION_STAGES.findIndex((s) => s.key === key));
	let stageWeight = EXTRACTION_STAGE_WEIGHT[key] ?? 0.1;
	// Subtle honest bump within LLM stages once the model starts submitting.
	if (key === "extracting" && live) {
		if (live.state === "tool-calling" && live.toolName === "submit_findings") stageWeight = 0.44;
		else if ((live.step ?? 0) >= 2) stageWeight = 0.38;
		else if (live.state === "thinking" || live.state === "writing") stageWeight = 0.32;
	} else if (key === "auditing" && live) {
		if (live.state === "tool-calling" && live.toolName === "submit_review") stageWeight = 0.86;
		else if ((live.step ?? 0) >= 2) stageWeight = 0.80;
	}
	const totalChunks = part && part.n > 1 ? part.n : 1;
	const chunkIndex = part && part.n > 1 ? Math.min(totalChunks, Math.max(1, part.i)) : 1;
	const overall = ((chunkIndex - 1) + stageWeight) / totalChunks;
	const percent = Math.min(99, Math.max(1, Math.round(overall * 100)));
	return {
		stageIndex,
		stageCount: EXTRACTION_STAGES.length,
		stageKey: key,
		determinate: true,
		percent,
		...(totalChunks > 1 ? { unit: { kind: "chunks", current: chunkIndex, total: totalChunks } } : {}),
		...(live ? { live } : {}),
	};
}

/** Stage-based progress for plugin workers (standalone or chat-linked). */
export function derivePluginWorkerProgress(
	status: "queued" | "running",
	activity?: string,
	turns?: number,
	maxTurns?: number,
	live?: JobProgressLive,
): JobProgress {
	const act = (activity ?? "").toLowerCase();
	let stageIndex = status === "queued" ? 0 : 1;
	if (
		act.includes("submit_result") ||
		act.includes("result accepted") ||
		live?.toolName === "submit_result"
	) {
		stageIndex = 2;
	}
	const stage = PLUGIN_STAGES[stageIndex]!;
	const hasTurnCount = typeof turns === "number" && turns > 0;
	const hasMaxTurns = typeof maxTurns === "number" && maxTurns > 0;
	return {
		stageIndex,
		stageCount: PLUGIN_STAGES.length,
		stageKey: stage.key,
		determinate: false,
		...(hasMaxTurns
			? { unit: { kind: "turns", current: Math.max(0, turns ?? 0), total: maxTurns } }
			: hasTurnCount
				? { unit: { kind: "turns", current: turns } }
				: {}),
		...(live ? { live } : {}),
	};
}

/** Pure fallback derivation from persisted JobRecord fields when live telemetry is absent. */
export function deriveBuiltinJobProgress(
	kind: JobKind,
	activity: string | undefined,
	opts?: { steps?: number; hasImageOrPdf?: boolean },
): JobProgress {
	const act = (activity ?? "").toLowerCase();
	if (kind === "plugin") {
		const status = act === "queued" ? "queued" : "running";
		return derivePluginWorkerProgress(status, activity, opts?.steps);
	}
	if (kind === "demo") {
		let stageIndex = 0;
		if (act.includes("final verification") || act.includes("run_demo: clean")) {
			stageIndex = 2;
		} else if (act.startsWith("run_demo")) {
			stageIndex = 1;
		}
		const stage = DEMO_STAGES[stageIndex]!;
		return {
			stageIndex,
			stageCount: DEMO_STAGES.length,
			stageKey: stage.key,
			determinate: false,
		};
	}
	if (kind === "visual") {
		const isAnnotation =
			opts?.hasImageOrPdf === true ||
			act.includes("loading image") ||
			act.includes("rendering page") ||
			act.includes("finding figure") ||
			act.includes("crop_page") ||
			act.includes("annotating image");
		const stages = isAnnotation ? VISUAL_ANNOTATION_STAGES : VISUAL_SCRATCH_STAGES;
		let stageIndex = 0;
		if (isAnnotation) {
			if (act.includes("final render")) stageIndex = 3;
			else if (act.startsWith("render_svg")) stageIndex = 2;
			else if (act.includes("annotating image") || act.startsWith("write_svg") || act.startsWith("edit_svg")) stageIndex = 1;
			else stageIndex = 0;
		} else {
			if (act.includes("final render")) stageIndex = 2;
			else if (act.startsWith("render_svg")) stageIndex = 1;
			else stageIndex = 0;
		}
		const stage = stages[stageIndex]!;
		return {
			stageIndex,
			stageCount: stages.length,
			stageKey: stage.key,
			determinate: false,
		};
	}
	if (kind === "pdf") {
		let stageIndex = 0;
		if (act.startsWith("pdf_extract") || act.startsWith("pdf_render") || act.startsWith("pdf_search")) {
			stageIndex = 1;
		}
		const stage = PDF_STAGES[stageIndex]!;
		return {
			stageIndex,
			stageCount: PDF_STAGES.length,
			stageKey: stage.key,
			determinate: false,
		};
	}
	// research
	let stageIndex = 0;
	if (
		act.startsWith("web_fetch") ||
		act.startsWith("pdf_info") ||
		act.startsWith("pdf_extract") ||
		act.startsWith("pdf_search")
	) {
		stageIndex = 1;
	}
	const stage = RESEARCH_STAGES[stageIndex]!;
	return {
		stageIndex,
		stageCount: RESEARCH_STAGES.length,
		stageKey: stage.key,
		determinate: false,
	};
}

/** Ordered localized stage labels for a task's stage pipeline. */
export function stageLabelsFor(
	process: "job" | "plugin-worker" | "extraction",
	jobKind: JobKind | undefined,
	stageCount: number,
	locale: UiLocale = "en",
): string[] {
	const pick = (list: readonly StageDef[]) => list.map((s) => (locale === "zh" ? s.zh : s.en));
	if (process === "extraction") return pick(EXTRACTION_STAGES);
	if (process === "plugin-worker" || jobKind === "plugin") return pick(PLUGIN_STAGES);
	if (jobKind === "demo") return pick(DEMO_STAGES);
	if (jobKind === "visual") {
		return pick(stageCount >= 4 ? VISUAL_ANNOTATION_STAGES : VISUAL_SCRATCH_STAGES);
	}
	if (jobKind === "pdf") return pick(PDF_STAGES);
	return pick(RESEARCH_STAGES);
}

/** Localized label for the active stage key. */
export function stageLabelOf(
	process: "job" | "plugin-worker" | "extraction",
	jobKind: JobKind | undefined,
	progress: Pick<JobProgress, "stageIndex" | "stageCount">,
	locale: UiLocale = "en",
): string {
	const labels = stageLabelsFor(process, jobKind, progress.stageCount, locale);
	return labels[progress.stageIndex] ?? labels[0] ?? (locale === "zh" ? "运行中" : "Running");
}

/** Compact counter label (e.g. "已读 4/12 页", "4/12 pages", "第 2/3 块"). */
export function formatProgressUnit(unit: JobProgressUnit, locale: UiLocale = "en"): string {
	const zh = locale === "zh";
	switch (unit.kind) {
		case "chunks":
			return unit.total ? (zh ? `第 ${unit.current}/${unit.total} 块` : `chunk ${unit.current}/${unit.total}`) : `${unit.current}`;
		case "pages":
			return unit.total
				? zh
					? `已读 ${unit.current}/${unit.total} 页`
					: `${unit.current}/${unit.total} pages`
				: zh
					? `已读 ${unit.current} 页`
					: `${unit.current} ${unit.current === 1 ? "page" : "pages"}`;
		case "turns":
			return unit.total
				? zh
					? `第 ${unit.current}/${unit.total} 轮`
					: `turn ${unit.current}/${unit.total}`
				: zh
					? `第 ${unit.current} 步`
					: `step ${unit.current}`;
		case "sources":
			return zh
				? `已读 ${unit.current} 个来源`
				: `${unit.current} ${unit.current === 1 ? "source" : "sources"}`;
	}
}

function formatStreamSize(chars: number, asBytes: boolean, locale: UiLocale): string {
	if (asBytes) {
		if (chars >= 1024) return `${(chars / 1024).toFixed(1)} KB`;
		return `${chars} B`;
	}
	if (chars >= 1000) {
		const k = (chars / 1000).toFixed(1).replace(/\.0$/, "");
		return locale === "zh" ? `${k}k 字` : `${k}k chars`;
	}
	return locale === "zh" ? `${chars} 字` : `${chars} chars`;
}

const TOOL_CALLING_LABELS: Record<string, { en: string; zh: string; bytes?: boolean }> = {
	write_demo: { en: "Writing demo HTML", zh: "编写演示代码", bytes: true },
	write_svg: { en: "Writing SVG figure", zh: "生成 SVG 图形", bytes: true },
	edit_svg: { en: "Editing SVG figure", zh: "微调 SVG 图形", bytes: true },
	submit_findings: { en: "Formatting findings", zh: "整理提取结果", bytes: true },
	submit_review: { en: "Submitting review", zh: "提交去重结论" },
	submit_result: { en: "Submitting task output", zh: "提交任务结果" },
	web_search: { en: "Preparing search", zh: "准备网页检索" },
	web_fetch: { en: "Preparing fetch", zh: "准备抓取网页" },
	web_fetch_pdf: { en: "Preparing PDF fetch", zh: "准备下载 PDF" },
	pdf_info: { en: "Inspecting PDF", zh: "准备探查 PDF" },
	pdf_extract: { en: "Preparing extraction", zh: "准备提取页面" },
	pdf_render: { en: "Preparing render", zh: "准备渲染页面" },
	pdf_search: { en: "Preparing PDF search", zh: "准备检索 PDF" },
	crop_page: { en: "Selecting crop box", zh: "定位图表裁切框" },
};

const TOOL_RUNNING_LABELS: Record<string, { en: string; zh: string }> = {
	run_demo: { en: "Running headless test…", zh: "无头浏览器测试中…" },
	render_svg: { en: "Rendering SVG preview…", zh: "渲染 SVG 预览…" },
	crop_page: { en: "Cropping PDF figure…", zh: "裁切 PDF 图表…" },
	pdf_info: { en: "Analyzing PDF structure…", zh: "分析 PDF 结构…" },
	pdf_extract: { en: "Extracting PDF text…", zh: "提取 PDF 文本…" },
	pdf_render: { en: "Rendering PDF pages…", zh: "渲染 PDF 页面…" },
	pdf_search: { en: "Searching PDF…", zh: "检索 PDF 内容…" },
	web_search: { en: "Searching the web…", zh: "网页检索中…" },
	web_fetch: { en: "Fetching web page…", zh: "抓取网页内容…" },
	web_fetch_pdf: { en: "Downloading PDF…", zh: "下载 PDF 文档…" },
	find_candidates: { en: "Searching graph nodes…", zh: "检索图谱相似节点…" },
	list_sessions: { en: "Listing graph sessions…", zh: "查看图谱会话…" },
	list_propositions: { en: "Inspecting graph nodes…", zh: "查阅图谱知识点…" },
};

/** Human-readable live streaming hint for active model/tool activity. */
export function formatLiveHint(live: JobProgressLive, locale: UiLocale = "en"): string {
	const zh = locale === "zh";
	const chars = typeof live.chars === "number" && live.chars >= 60 ? live.chars : undefined;
	switch (live.state) {
		case "queued":
			return live.queuePosition
				? zh
					? `排队等待并发槽位 (#${live.queuePosition})…`
					: `Waiting for worker slot (#${live.queuePosition})…`
				: zh
					? "排队等待并发槽位…"
					: "Waiting for worker slot…";
		case "thinking":
			return chars !== undefined
				? zh
					? `思考中 (${formatStreamSize(chars, false, locale)})…`
					: `Thinking (${formatStreamSize(chars, false, locale)})…`
				: zh
					? "思考中…"
					: "Thinking…";
		case "writing":
			return chars !== undefined
				? zh
					? `正在输出 (${formatStreamSize(chars, false, locale)})…`
					: `Writing (${formatStreamSize(chars, false, locale)})…`
				: zh
					? "正在输出…"
					: "Writing…";
		case "tool-calling": {
			const entry = live.toolName ? TOOL_CALLING_LABELS[live.toolName] : undefined;
			const base = entry
				? zh
					? entry.zh
					: entry.en
				: live.toolName
					? zh
						? `准备调用 ${live.toolName}`
						: `Preparing ${live.toolName}`
					: zh
						? "准备工具调用"
						: "Preparing tool call";
			return chars !== undefined
				? `${base} (${formatStreamSize(chars, Boolean(entry?.bytes), locale)})…`
				: `${base}…`;
		}
		case "tool-running": {
			const entry = live.toolName ? TOOL_RUNNING_LABELS[live.toolName] : undefined;
			if (entry) return zh ? entry.zh : entry.en;
			return live.toolName
				? zh
					? `执行 ${live.toolName}…`
					: `Running ${live.toolName}…`
				: zh
					? "执行工具中…"
					: "Running tool…";
		}
	}
}
