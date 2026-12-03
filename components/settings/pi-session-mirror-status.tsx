"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale } from "@/components/i18n";
import { Button } from "@/components/ui/button";
import { SettingsRow, Toggle } from "./controls.tsx";

interface MirrorStatusPayload {
	enabled?: boolean;
	targetDir?: string;
	mirroredFiles?: number;
	entriesAppended?: number;
	chatsUpdated?: number;
	chatsScanned?: number;
	error?: string;
}

export function PiSessionMirrorSettings() {
	const { t } = useLocale();
	const [enabled, setEnabled] = useState(true);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [syncing, setSyncing] = useState(false);
	const [mirroredFiles, setMirroredFiles] = useState<number | null>(null);
	const [message, setMessage] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const res = await fetch("/api/pi-session-mirror", {
				cache: "no-store",
				headers: { "x-learnharness-pi-mirror": "1" },
			});
			if (!res.ok) return;
			const body = await res.json() as MirrorStatusPayload;
			if (typeof body.enabled === "boolean") setEnabled(body.enabled);
			if (typeof body.mirroredFiles === "number") setMirroredFiles(body.mirroredFiles);
			setLoaded(true);
		} catch {
			/* ignore transient load failure */
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const toggleMirror = async (next: boolean) => {
		setSaving(true);
		setMessage(null);
		try {
			const res = await fetch("/api/pi-session-mirror", {
				method: "PUT",
				headers: { "Content-Type": "application/json", "x-learnharness-pi-mirror": "1" },
				body: JSON.stringify({ enabled: next }),
			});
			const body = await res.json().catch(() => ({})) as MirrorStatusPayload;
			if (!res.ok) {
				setMessage(body.error ?? t("Could not update sync setting.", "无法更新同步设置。"));
				return;
			}
			if (typeof body.enabled === "boolean") setEnabled(body.enabled);
			if (typeof body.mirroredFiles === "number") setMirroredFiles(body.mirroredFiles);
			setMessage(next
				? t("Auto-sync enabled for ~/.pi/agent/sessions/learnharness/.", "已开启增量镜像同步至 ~/.pi/agent/sessions/learnharness/。")
				: t("Auto-sync paused (existing JSONL files kept).", "已暂停自动镜像（已生成的 JSONL 文件会保留）。"));
		} catch {
			setMessage(t("Failed to save sync setting.", "保存同步设置失败。"));
		} finally {
			setSaving(false);
		}
	};

	const syncNow = async () => {
		setSyncing(true);
		setMessage(null);
		try {
			const res = await fetch("/api/pi-session-mirror", {
				method: "POST",
				headers: { "x-learnharness-pi-mirror": "1" },
				body: "",
			});
			const body = await res.json().catch(() => ({})) as MirrorStatusPayload;
			if (!res.ok) {
				setMessage(body.error ?? t("Manual sync failed.", "立即同步失败。"));
				return;
			}
			if (typeof body.mirroredFiles === "number") setMirroredFiles(body.mirroredFiles);
			const appended = body.entriesAppended ?? 0;
			const updated = body.chatsUpdated ?? 0;
			setMessage(
				appended > 0
					? t(`Synced ${appended} new entries across ${updated} chats.`, `已增量追加 ${updated} 个对话共 ${appended} 条记录。`)
					: t(`All chats already up to date (${body.mirroredFiles ?? 0} files).`, `所有对话已是最新状态（共 ${body.mirroredFiles ?? 0} 个镜像文件）。`),
			);
		} catch {
			setMessage(t("Manual sync request failed.", "同步请求失败。"));
		} finally {
			setSyncing(false);
		}
	};

	const hint = (
		<>
			{t(
				"Strictly append-only mirror to ~/.pi/agent/sessions/learnharness/ so CC Switch can count LearnHarness token usage under Pi without double-counting.",
				"以严格只追加的方式增量写入 ~/.pi/agent/sessions/learnharness/，让 CC Switch 可在 Pi 分类下统计 LearnHarness 用量且不重复计费。",
			)}
			{mirroredFiles !== null && (
				<>{" "}({t(`${mirroredFiles} files`, `已镜像 ${mirroredFiles} 个文件`)})</>
			)}
			{message && <span className="mt-1 block text-foreground/80" data-testid="pi-session-mirror-message">{message}</span>}
		</>
	);

	return (
		<SettingsRow
			label={t("CC Switch / Pi Usage Sync", "CC Switch / Pi 用量镜像同步")}
			hint={hint}
			testid="row-pi-session-mirror"
		>
			<div className="flex shrink-0 items-center gap-2">
				<Button
					type="button"
					size="xs"
					variant="outline"
					className="cursor-pointer disabled:cursor-not-allowed"
					disabled={syncing || saving}
					onClick={() => void syncNow()}
					data-testid="pi-session-mirror-sync"
				>
					{syncing ? t("Syncing…", "正在同步…") : t("Sync existing chats", "立即同步历史对话")}
				</Button>
				<Toggle
					label={t("CC Switch / Pi Usage Sync", "CC Switch / Pi 用量镜像同步")}
					testid="toggle-pi-session-mirror"
					checked={enabled}
					disabled={!loaded || saving}
					onChange={(next) => void toggleMirror(next)}
				/>
			</div>
		</SettingsRow>
	);
}
