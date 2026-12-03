"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { GEMINI_CLI_MINIMUM_VERSION, type GeminiCliAuthStatus, type GeminiCliStatus, type UiLocale, type UserSettings } from "@/src/core";
import { trLocale, useLocale } from "@/components/i18n";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function geminiCliStatusLabel(status: GeminiCliStatus | null, locale: UiLocale = "en"): string {
	switch (status?.state) {
		case "not-found": return trLocale(locale, "Not found", "未检测到安装");
		case "meets-minimum": return trLocale(locale, `Version ${status.version} · meets minimum`, `版本 ${status.version} · 满足最低要求`);
		case "update-required": return trLocale(locale, `Version ${status.version} · update required`, `版本 ${status.version} · 需要升级`);
		default: return trLocale(locale, "Version could not be checked", "无法检查版本");
	}
}

function validAuthStatus(value: unknown): value is GeminiCliAuthStatus {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	return typeof v.loggedIn === "boolean" && typeof v.authMethod === "string";
}

function geminiAuthMethodLabel(auth: GeminiCliAuthStatus, locale: UiLocale): string {
	const methodLabel = auth.authMethod === "google-oauth"
		? trLocale(locale, "Google OAuth (~/.gemini)", "Google 账号登录 (~/.gemini)")
		: auth.authMethod === "api-key"
			? trLocale(locale, "Gemini API key env", "环境变量 API 密钥")
			: auth.authMethod === "vertex-ai"
				? "Vertex AI"
				: trLocale(locale, "Not signed in", "未登录");
	return auth.email ? `${methodLabel} · ${auth.email}` : methodLabel;
}

export function GeminiCliInstallationStatus() {
	const { locale, t } = useLocale();
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<GeminiCliStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [authBusy, setAuthBusy] = useState(false);
	const [authMessage, setAuthMessage] = useState<string | null>(null);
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
				setEnabled(body.settings?.geminiCli?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load Gemini CLI settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "geminiCli") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/gemini-cli", {
				method: "PUT",
				headers: { "Content-Type": "application/json", "x-learnharness-gemini-cli": "1" },
				body: JSON.stringify({ enabled: next }),
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.geminiCli?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.geminiCli.enabled);
				notifySettingsSaved("geminiCli");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save Gemini CLI settings.");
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
			const response = await fetch("/api/gemini-cli", {
				cache: "no-store",
				signal: controller.signal,
				headers: { "x-learnharness-gemini-cli": "1" },
			});
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as GeminiCliStatus;
			if (!["not-found", "meets-minimum", "update-required", "version-unchecked"].includes(value.state)
				|| value.minimumVersion !== GEMINI_CLI_MINIMUM_VERSION
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+$/.test(value.version)))
				|| (value.auth !== undefined && !validAuthStatus(value.auth))) throw new Error("invalid status");
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);

	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); setStatus(null); setBusy(false); setAuthBusy(false); setAuthMessage(null); }
		return () => request.current?.abort();
	}, [enabled, refresh]);

	const runAuth = async (action: "login" | "logout") => {
		setAuthBusy(true);
		setAuthMessage(null);
		try {
			const response = await fetch("/api/gemini-cli/auth", {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-learnharness-gemini-cli": "1" },
				body: JSON.stringify({ action }),
			});
			const body = await response.json().catch(() => ({})) as { ok?: boolean; alreadyLoggedIn?: boolean; launched?: boolean; error?: string };
			if (body.ok) {
				if (action === "logout") {
					setAuthMessage(t("Signed out of Gemini CLI.", "已清除 Gemini CLI 本机登录凭据。"));
				} else if (body.alreadyLoggedIn) {
					setAuthMessage(t("Connected using existing local Gemini login.", "已检测到本机 Gemini 登录凭据，直接复用连接。"));
				} else {
					setAuthMessage(t(
						"Opened Gemini CLI login terminal. Choose 'Login with Google' to authorize, then click Check again.",
						"已打开 Gemini CLI 登录终端：请按提示选择「Login with Google」完成授权，然后点击「重新检查」。",
					));
				}
				await refresh();
				notifySettingsSaved("geminiCli");
			} else {
				setAuthMessage(body.error ?? t("Gemini CLI authentication action failed.", "Gemini CLI 登录操作未成功。"));
			}
		} catch {
			setAuthMessage(t("Gemini CLI authentication request failed.", "Gemini CLI 认证请求失败。"));
		} finally {
			setAuthBusy(false);
		}
	};

	const auth = status?.auth;

	return <div className="space-y-2" data-testid="gemini-cli-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Gemini CLI</span>
			<Toggle label="Gemini CLI" testid="toggle-gemini-cli" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error === "Could not load Gemini CLI settings." ? t(error, "无法加载 Gemini CLI 设置。") : error === "Could not save Gemini CLI settings." ? t(error, "无法保存 Gemini CLI 设置。") : error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? t("Checking…", "正在检查…") : geminiCliStatusLabel(status, locale)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh()} data-testid="gemini-cli-check-again">{t("Check again", "重新检查")}</Button>
			</div>
			{auth && <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="gemini-cli-auth-row">
				<span className={auth.loggedIn ? "text-success font-medium" : "text-muted-foreground"}>
					{auth.loggedIn ? t("Signed in", "已登录（可直接使用）") : t("Not signed in", "未登录")}
				</span>
				{auth.loggedIn && <span className="text-muted-foreground">· {geminiAuthMethodLabel(auth, locale)}</span>}
				{status?.state === "meets-minimum" && !auth.loggedIn && (
					<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={busy || authBusy} onClick={() => void runAuth("login")} data-testid="gemini-cli-sign-in">
						{t("Sign in with Google", "登录 Google (Gemini)")}
					</Button>
				)}
				{auth.loggedIn && auth.authMethod === "google-oauth" && (
					<Button type="button" size="xs" variant="ghost" className="cursor-pointer text-muted-foreground hover:text-error" disabled={busy || authBusy} onClick={() => void runAuth("logout")} data-testid="gemini-cli-sign-out">
						{t("Sign out", "退出登录")}
					</Button>
				)}
			</div>}
			{authMessage && <p className="text-xs text-muted-foreground" data-testid="gemini-cli-auth-message">{authMessage}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">
				<strong className="font-medium">{t(
					"Install Google's official @google/gemini-cli (`npm install -g @google/gemini-cli`), then sign in with Google once.",
					"安装 Google 官方 CLI（`npm install -g @google/gemini-cli`），已完成本机 Google 登录会自动识别并直接连接。",
				)}</strong>{" "}
				{t(
					"LearnHarness connects tools through its local MCP bridge with no always-running daemon.",
					"LearnHarness 会通过本地安全 MCP 桥接测验、笔记与跨对话工具，无需常驻后台进程。",
				)}{" "}
				<a href="https://github.com/google-gemini/gemini-cli" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">{t("Setup ↗", "安装指南 ↗")}</a>
			</p>
			<p className="text-xs leading-relaxed text-muted-foreground">{t("Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.", "请独立核实 AI 生成的内容——其可能不准确、不完整、具有误导性或已过时。")}</p>
		</>}
	</div>;
}
