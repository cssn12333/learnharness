"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CLAUDE_CODE_MINIMUM_VERSION, type ClaudeCodeAuthStatus, type ClaudeCodeStatus, type UiLocale, type UserSettings } from "@/src/core";
import { trLocale, useLocale } from "@/components/i18n";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function claudeCodeStatusLabel(status: ClaudeCodeStatus | null, locale: UiLocale = "en"): string {
	switch (status?.state) {
		case "not-found": return trLocale(locale, "Not found", "未检测到安装");
		case "meets-minimum": return trLocale(locale, `Version ${status.version} · meets minimum`, `版本 ${status.version} · 满足最低要求`);
		case "update-required": return trLocale(locale, `Version ${status.version} · update required`, `版本 ${status.version} · 需要升级`);
		default: return trLocale(locale, "Version could not be checked", "无法检查版本");
	}
}

function validAuthStatus(value: unknown): value is ClaudeCodeAuthStatus {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	return typeof v.loggedIn === "boolean";
}

function claudeAuthDetail(auth: ClaudeCodeAuthStatus, locale: UiLocale): string {
	const parts: string[] = [];
	if (auth.subscriptionType) parts.push(auth.subscriptionType);
	else if (auth.authMethod && auth.authMethod !== "none") parts.push(auth.authMethod);
	if (auth.email) parts.push(auth.email);
	if (parts.length > 0) return parts.join(" · ");
	return trLocale(locale, "Using local Claude Code login", "正在复用本机 Claude 登录状态");
}

export function ClaudeCodeInstallationStatus() {
	const { locale, t } = useLocale();
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<ClaudeCodeStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [authBusy, setAuthBusy] = useState(false);
	const [authMessage, setAuthMessage] = useState<string | null>(null);
	const [authUrl, setAuthUrl] = useState<string | null>(null);
	const request = useRef<AbortController | null>(null);
	const authRequest = useRef<AbortController | null>(null);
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
				setEnabled(body.settings?.claudeCode?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load Claude Code settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); authRequest.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "claudeCode") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/claudeCode", { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.claudeCode?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.claudeCode.enabled);
				notifySettingsSaved("claudeCode");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save Claude Code settings.");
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
			const response = await fetch("/api/claude-code", { cache: "no-store", signal: controller.signal, headers: { "x-learnharness-claude-code": "1" } });
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as ClaudeCodeStatus;
			if (!["not-found", "meets-minimum", "update-required", "version-unchecked"].includes(value.state)
				|| value.minimumVersion !== CLAUDE_CODE_MINIMUM_VERSION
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
		else { request.current?.abort(); authRequest.current?.abort(); setStatus(null); setBusy(false); setAuthBusy(false); setAuthMessage(null); setAuthUrl(null); }
		return () => request.current?.abort();
	}, [enabled, refresh]);

	const runAuth = async (action: "login" | "logout" | "cancel", force = false) => {
		if (action === "cancel") {
			authRequest.current?.abort();
			try {
				await fetch("/api/claude-code/auth", {
					method: "POST",
					headers: { "Content-Type": "application/json", "x-learnharness-claude-code": "1" },
					body: JSON.stringify({ action: "cancel" }),
				});
			} catch { /* ignore */ }
			setAuthBusy(false);
			setAuthUrl(null);
			setAuthMessage(t("Sign-in cancelled.", "已取消登录。"));
			void refresh();
			return;
		}
		authRequest.current?.abort();
		const controller = new AbortController();
		authRequest.current = controller;
		setAuthBusy(true);
		setAuthMessage(action === "login"
			? t("Opening Claude browser sign-in… finish login in your browser.", "正在打开 Claude 浏览器登录……请在浏览器中完成授权。")
			: t("Signing out of Claude Code…", "正在退出 Claude Code 登录…"));
		setAuthUrl(null);
		let pollTimer: ReturnType<typeof setInterval> | undefined;
		const stopPolling = () => {
			if (pollTimer !== undefined) {
				clearInterval(pollTimer);
				pollTimer = undefined;
			}
		};
		if (action === "login") {
			pollTimer = setInterval(() => {
				if (controller.signal.aborted) {
					stopPolling();
					return;
				}
				void fetch("/api/claude-code/auth", {
					cache: "no-store",
					headers: { "x-learnharness-claude-code": "1" },
					signal: controller.signal,
				})
					.then((res) => (res.ok ? res.json() : null))
					.then((payload: { authUrl?: string } | null) => {
						if (!controller.signal.aborted && payload?.authUrl) {
							setAuthUrl(payload.authUrl);
							stopPolling();
						}
					})
					.catch(() => { /* ignore transient poll errors */ });
			}, 1_200);
		}
		try {
			const response = await fetch("/api/claude-code/auth", {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-learnharness-claude-code": "1" },
				body: JSON.stringify(action === "login" && force ? { action, force: true } : { action }),
				signal: controller.signal,
			});
			stopPolling();
			const body = await response.json().catch(() => ({})) as { ok?: boolean; auth?: ClaudeCodeAuthStatus | null; authUrl?: string; error?: string; alreadyLoggedIn?: boolean };
			if (controller.signal.aborted) return;
			if (body.authUrl) setAuthUrl(body.authUrl);
			if (body.ok) {
				setAuthMessage(action === "logout"
					? t("Signed out of Claude Code.", "已退出 Claude Code。")
					: body.alreadyLoggedIn
						? t("Connected using existing local Claude Code login.", "已检测到本机登录状态，直接复用连接。")
						: t("Signed in to Claude Code.", "已完成 Claude Code 登录。"));
				setAuthUrl(null);
				await refresh();
				notifySettingsSaved("claudeCode");
			} else {
				setAuthMessage(body.error ?? t("Claude Code sign-in did not complete.", "Claude Code 登录未完成。"));
				await refresh();
			}
		} catch {
			if (!controller.signal.aborted) setAuthMessage(t("Claude Code authentication request failed.", "Claude Code 认证请求失败。"));
		} finally {
			stopPolling();
			if (!controller.signal.aborted) setAuthBusy(false);
		}
	};

	const auth = status?.state === "meets-minimum" ? status.auth : undefined;

	return <div className="space-y-2" data-testid="claude-code-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Claude Code</span>
			<Toggle label="Claude Code" testid="toggle-claude-code" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error === "Could not load Claude Code settings." ? t(error, "无法加载 Claude Code 设置。") : error === "Could not save Claude Code settings." ? t(error, "无法保存 Claude Code 设置。") : error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? t("Checking…", "正在检查…") : claudeCodeStatusLabel(status, locale)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh()} data-testid="claude-code-check-again">{t("Check again", "重新检查")}</Button>
			</div>
			{auth && <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="claude-code-auth-row">
				<span className={auth.loggedIn ? "text-success font-medium" : "text-muted-foreground"}>
					{auth.loggedIn ? t("Signed in", "已登录（可直接使用）") : t("Not signed in", "未登录")}
				</span>
				{auth.loggedIn && <span className="text-muted-foreground">· {claudeAuthDetail(auth, locale)}</span>}
				{!auth.loggedIn && !authBusy && (
					<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={busy} onClick={() => void runAuth("login")} data-testid="claude-code-sign-in">
						{t("Sign in to Claude", "登录 Claude")}
					</Button>
				)}
				{auth.loggedIn && !authBusy && <>
					<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={busy} onClick={() => void runAuth("login", true)} data-testid="claude-code-reauth">
						{t("Switch account", "重新检查 / 切换账号")}
					</Button>
					<Button type="button" size="xs" variant="ghost" className="cursor-pointer text-muted-foreground hover:text-error" disabled={busy} onClick={() => void runAuth("logout")} data-testid="claude-code-sign-out">
						{t("Sign out", "退出登录")}
					</Button>
				</>}
				{authBusy && (
					<Button type="button" size="xs" variant="ghost" className="cursor-pointer" onClick={() => void runAuth("cancel")} data-testid="claude-code-cancel-login">
						{t("Cancel", "取消")}
					</Button>
				)}
			</div>}
			{authMessage && <p className="text-xs text-muted-foreground" data-testid="claude-code-auth-message">
				{authMessage}
				{authUrl && <>{" "}<a href={authUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">{t("Open link ↗", "打开授权页 ↗")}</a></>}
			</p>}
			<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">{t("Install and authenticate Claude Code in your terminal, then select a Claude Code model here.", "请先在终端或点击上方按钮登录 Claude Code（已在本机登录会自动识别），然后再在此选择对应的 Claude Code 模型。")}</strong> {t("LearnHarness starts it when needed—no background process required.", "LearnHarness 会在需要时自动拉起，无需常驻后台进程。")}</p>
			<p className="text-xs leading-relaxed text-muted-foreground">{t(
				<>Checks installation/version only—not authentication, model access, or quota. Claude Code controls billing. Requires v{CLAUDE_CODE_MINIMUM_VERSION}+. </>,
				<>版本满足最低要求即可自动连接本机凭据；计费与额度由 Claude Code 自行管理，最低要求 v{CLAUDE_CODE_MINIMUM_VERSION}+。</>,
			)}<a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">{t("Setup ↗", "安装指南 ↗")}</a></p>
			<p className="text-xs leading-relaxed text-muted-foreground">{t("Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.", "请独立核实 AI 生成的内容——其可能不准确、不完整、具有误导性或已过时。")}</p>
		</>}
	</div>;
}
