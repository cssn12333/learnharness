"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	type CodexCliStatus,
	type UiLocale,
	type UserSettings,
} from "@/src/core";
import { trLocale, useLocale } from "@/components/i18n";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function codexCliStatusLabel(status: CodexCliStatus | null, locale: UiLocale = "en"): string {
	switch (status?.state) {
		case "ready": {
			const parts: string[] = [];
			if (status.planType) parts.push(`OpenAI ${status.planType.toUpperCase()}`);
			if (status.email) parts.push(status.email);
			if (status.modelCount > 0) parts.push(trLocale(locale, `${status.modelCount} models`, `${status.modelCount} 个模型`));
			return parts.length > 0
				? parts.join(" · ")
				: trLocale(locale, "Connected via ~/.codex/auth.json", "已连接 ~/.codex/auth.json");
		}
		case "expired":
			return trLocale(locale, "Token expired — refresh or switch in CC Switch", "令牌已过期 — 请在 CC Switch 中刷新或切换账号");
		case "not-logged-in":
			return trLocale(locale, "No OAuth token in ~/.codex/auth.json", "~/.codex/auth.json 中未检测到 OAuth 令牌");
		case "not-found":
			return trLocale(locale, "~/.codex/auth.json not found", "未找到 ~/.codex/auth.json");
		default:
			return trLocale(locale, "Status unavailable", "无法检查状态");
	}
}

export function CodexCliInstallationStatus() {
	const { locale, t } = useLocale();
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<CodexCliStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.codexCli?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load Codex OAuth settings.");
		}
	}, []);

	useEffect(() => {
		void read();
		return () => {
			settingsRead.current?.abort();
			settingsWrite.current?.abort();
		};
	}, [read]);

	useSettingsSaved((section) => {
		if (section === "codexCli") void read();
	});

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/codex-cli", {
				method: "PUT",
				headers: { "Content-Type": "application/json", "x-learnharness-codex-cli": "1" },
				body: JSON.stringify({ enabled: next }),
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.codexCli?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.codexCli.enabled);
				notifySettingsSaved("codexCli");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save Codex OAuth settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const refresh = useCallback(async () => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const response = await fetch("/api/codex-cli", {
				cache: "no-store",
				signal: controller.signal,
				headers: { "x-learnharness-codex-cli": "1" },
			});
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as CodexCliStatus;
			if (!["ready", "not-found", "not-logged-in", "expired"].includes(value.state)) {
				throw new Error("invalid status");
			}
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);

	useEffect(() => {
		if (enabled) void refresh();
		else {
			request.current?.abort();
			setStatus(null);
			setBusy(false);
		}
		return () => request.current?.abort();
	}, [enabled, refresh]);

	return <div className="space-y-2" data-testid="codex-cli-installation">
		<div className="flex items-center justify-between gap-4">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">
				{t("Codex OAuth (CC Switch / ~/.codex)", "Codex OAuth（复用 CC Switch / ~/.codex）")}
			</span>
			<Toggle
				checked={enabled}
				label="Codex OAuth (CC Switch / ~/.codex)"
				testid="toggle-codex-cli"
				disabled={!loaded || saving}
				onChange={(next) => { void save(next); }}
			/>
		</div>
		{error && <p role="alert" className="text-xs text-error">
			{error === "Could not load Codex OAuth settings."
				? t(error, "无法加载 Codex OAuth 设置。")
				: error === "Could not save Codex OAuth settings."
					? t(error, "无法保存 Codex OAuth 设置。")
					: error}
		</p>}
		{enabled && <div className="space-y-1.5 pl-0.5">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<span className="text-xs text-muted-foreground" data-testid="codex-cli-status">
					{busy ? t("Checking…", "检查中…") : codexCliStatusLabel(status, locale)}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="xs"
					disabled={busy}
					data-testid="codex-cli-check-again"
					onClick={() => void refresh()}
				>
					{t("Check again", "重新检查")}
				</Button>
			</div>
			<p className="text-xs text-muted-foreground">
				{t(
					"Reads your active Codex OAuth token directly from ~/.codex/auth.json (including GPT-6.3 Astra & Pro plan models). Switching OpenAI accounts in CC Switch takes effect automatically on the next turn.",
					"直接读取 ~/.codex/auth.json 中当前激活的 OpenAI Official 令牌（含 GPT-6.3 Astra 等 Pro 订阅模型）。在 CC Switch 里切换账号后，下一轮对话会自动跟随切换，无需重启或重新登录。",
				)}
			</p>
		</div>}
	</div>;
}
