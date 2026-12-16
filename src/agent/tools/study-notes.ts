import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";

export interface SaveLessonNoteToolInput {
	title: string;
	filename?: string;
	targetDir?: string;
	mastered: string;
	mistakes?: string;
	keyTerms?: string;
	handoffSummary: string;
	extraNotes?: string;
}

export interface StudyNotesToolContext {
	saveNote(input: SaveLessonNoteToolInput): Promise<{
		ok: true;
		filePath: string;
		dir: string;
		isCourseFolder: boolean;
		updated: boolean;
		updatedAt: string;
	}>;
}

const saveLessonNoteInputSchema = Type.Object({
	title: Type.String({
		minLength: 1,
		description: "Clear lesson or topic title for the Markdown heading (for example: 'Lecture 3 — Fourier Transform').",
	}),
	filename: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional base filename without path (the server adds .md). Omit to derive automatically from the attached PPT/PDF filename or lesson title.",
		}),
	),
	targetDir: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional explicit course folder path override. Omit to automatically save under `<course folder>/学习笔记/` (or the app notes folder when no local file is attached).",
		}),
	),
	mastered: Type.String({
		minLength: 1,
		description: "Structured summary of core concepts, derivations, and conclusions covered and understood in this session.",
	}),
	mistakes: Type.Optional(
		Type.String({
			description: "Misconceptions, wrong predictions, weak spots, or points needing review later.",
		}),
	),
	keyTerms: Type.Optional(
		Type.String({
			description: "Important English technical terms, definitions, or formulas paired with concise explanations.",
		}),
	),
	handoffSummary: Type.String({
		minLength: 1,
		description: "Concise handoff summary telling the next session what prerequisites are complete and where to pick up next.",
	}),
	extraNotes: Type.Optional(
		Type.String({
			description: "Optional extra references, examples, or follow-up study reminders.",
		}),
	),
});

export function saveLessonNoteTool(ctx: StudyNotesToolContext): AgentTool<typeof saveLessonNoteInputSchema> {
	return {
		name: "save_lesson_note",
		label: "save_lesson_note",
		description:
			"Save or update a clean Markdown study note for the current session in the attached course folder's `学习笔记` subfolder " +
			"(falling back to the app notes folder when no local course file/folder is attached). " +
			"Call this automatically when the session's planned lesson topics are completed and checked, or whenever the learner says they finished studying or asks to save notes. " +
			"Updating in the same session overwrites the session's existing note cleanly. Always tell the learner the saved `filePath` returned by this tool.",
		parameters: saveLessonNoteInputSchema,
		execute: serverExecute("save_lesson_note", saveLessonNoteInputSchema, async (input) => {
			return await ctx.saveNote(input);
		}),
	};
}
