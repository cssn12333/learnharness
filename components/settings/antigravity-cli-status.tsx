"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	ANTIGRAVITY_CLI_MINIMUM_VERSION,
	type AntigravityCliAuthStatus,
	type AntigravityCliStatus,
	type UiLocale,
	type UserSettings,
} from "@/src/core";
import { trLocale, useLocale } from "@/components/i18n";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function antigravityCliStatusLabel(status: AntigravityCliStatus | null, locale: UiLocale = "en"): string {
	switch (status?.state) {
		case "not-found": return trLocale(locale, "Not found", "未检测到安装");
		case "meets-minimum": return trLocale(locale, `Version ${status.version} · meets minimum`, `版本 ${status.version} · 满足最低要求`);
		case "update-required": return trLocale(locale, `Version ${status.version} · update required`, `版本 ${status.version} · 需要升级`);
		default: return trLocale(locale, "Version could not be checked", "无法检查版本");
	}
}

function validAuthStatus(value: unknown): value is AntigravityCliAuthStatus {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	return typeof v.loggedIn === "boolean" && typeof v.authMethod === "string";
}

function authDetailLabel(auth: AntigravityCliAuthStatus, modelCount: number | undefined, locale: UiLocale): string {
	const parts: string[] = [];
	if (auth.authMethod === "google-oauth") parts.push(trLocale(locale, "Google OAuth (agy)", "Google 账号登录 (agy)"));
	else if (auth.authMethod === "api-key") parts.push(trLocale(locale, "API key", "API 密钥"));
	if (auth.quotaSummary) parts.push(auth.quotaSummary);
	if (typeof modelCount === "number" && modelCount > 0) {
		parts.push(trLocale(locale, `${modelCount} models`, `${modelCount} 个模型`));
	}
	return parts.length > 0 ? parts.join(" · ") : trLocale(locale, "Using local agy sign-in", "正在复用本机 agy 登录");
}

export function AntigravityCliInstallationStatus() {
	const { locale, t } = useLocale();
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<AntigravityCliStatus | null>(null);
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
				setEnabled(body.settings?.antigravityCli?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load Antigravity CLI settings.");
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
		if (section === "antigravityCli") void read();
	});

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/antigravity-cli", {
				method: "PUT",
				headers: { "Content-Type": "application/json", "x-learnharness-antigravity-cli": "1" },
				body: JSON.stringify({ enabled: next }),
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.antigravityCli?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.antigravityCli.enabled);
				notifySettingsSaved("antigravityCli");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save Antigravity CLI settings.");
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
			const response = await fetch("/api/antigravity-cli", {
				cache: "no-store",
				signal: controller.signal,
				headers: { "x-learnharness-antigravity-cli": "1" },
			});
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as AntigravityCliStatus;
			if (
				!["not-found", "meets-minimum", "update-required", "version-unchecked"].includes(value.state)
				|| value.minimumVersion !== ANTIGRAVITY_CLI_MINIMUM_VERSION
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+$/.test(value.version)))
				|| (value.auth !== undefined && !validAuthStatus(value.auth))
			) {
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
			setAuthBusy(false);
			setAuthMessage(null);
		}
		return () => request.current?.abort();
	}, [enabled, refresh]);

	const runAuth = async (action: "login" | "logout", force = false) => {
		setAuthBusy(true);
		setAuthMessage(null);
		try {
			const response = await fetch("/api/antigravity-cli/auth", {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-learnharness-antigravity-cli": "1" },
				body: JSON.stringify(action === "login" && force ? { action, force: true } : { action }),
			});
			const body = await response.json().catch(() => ({})) as {
				ok?: boolean;
				alreadyLoggedIn?: boolean;
				launched?: boolean;
				error?: string;
			};
			if (body.ok) {
				if (action === "logout") {
					setAuthMessage(t("Signed out of Antigravity CLI.", "已退出 Antigravity CLI (agy) 登录。"));
				} else if (body.alreadyLoggedIn) {
					setAuthMessage(t("Connected using existing local agy login.", "已检测到本机 agy 登录状态，直接复用连接。"));
				} else {
					setAuthMessage(t(
						"Opened Antigravity CLI Google login terminal. Finish sign-in, then click Check again.",
						"已打开 Antigravity CLI 登录终端：请按提示在浏览器中完成 Google 授权，然后点击「重新检查」。",
					));
				}
				await refresh();
				notifySettingsSaved("antigravityCli");
			} else {
				setAuthMessage(body.error ?? t("Antigravity CLI authentication failed.", "Antigravity CLI 认证未成功。"));
			}
		} catch {
			setAuthMessage(t("Antigravity CLI authentication request failed.", "Antigravity CLI 认证请求失败。"));
		} finally {
			setAuthBusy(false);
		}
	};

	const auth = status?.state === "meets-minimum" ? status.auth : undefined;

	return <div className="space-y-2" data-testid="antigravity-cli-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Antigravity CLI (agy)</span>
			<Toggle
				label="Antigravity CLI (agy)"
				testid="toggle-antigravity-cli"
				checked={enabled}
				disabled={!loaded || saving}
				onChange={(next) => void save(next)}
			/>
		</div>
		{error && <p role="alert" className="text-xs text-error">{error === "Could not load Antigravity CLI settings." ? t(error, "无法加载 Antigravity CLI 设置。") : error === "Could not save Antigravity CLI settings." ? t(error, "无法保存 Antigravity CLI 设置。") : error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? t("Checking…", "正在检查…") : antigravityCliStatusLabel(status, locale)}</span>
				<Button
					type="button"
					size="xs"
					variant="outline"
					className="cursor-pointer disabled:cursor-not-allowed"
					disabled={busy}
					onClick={() => void refresh()}
					data-testid="antigravity-cli-check-again"
				>
					{t("Check again", "重新检查")}
				</Button>
			</div>
			{auth && <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="antigravity-cli-auth-row">
				<span className={auth.loggedIn ? "text-success font-medium" : "text-muted-foreground"}>
					{auth.loggedIn ? t("Signed in", "已登录（可直接使用）") : t("Not signed in", "未登录")}
				</span>
				{auth.loggedIn && <span className="text-muted-foreground">· {authDetailLabel(auth, status?.modelCount, locale)}</span>}
				{!auth.loggedIn && (
					<Button
						type="button"
						size="xs"
						variant="outline"
						className="cursor-pointer"
						disabled={busy || authBusy}
						onClick={() => void runAuth("login")}
						data-testid="antigravity-cli-sign-in"
					>
						{t("Sign in via agy", "登录 agy 账号")}
					</Button>
				)}
				{auth.loggedIn && <>
					<Button
						type="button"
						size="xs"
						variant="outline"
						className="cursor-pointer"
						disabled={busy || authBusy}
						onClick={() => void runAuth("login", true)}
						data-testid="antigravity-cli-reauth"
					>
						{t("Switch account", "重新检查 / 切换账号")}
					</Button>
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className="cursor-pointer text-muted-foreground hover:text-error"
						disabled={busy || authBusy}
						onClick={() => void runAuth("logout")}
						data-testid="antigravity-cli-sign-out"
					>
						{t("Sign out", "退出登录")}
					</Button>
				</>}
			</div>}
			{authMessage && <p className="text-xs text-muted-foreground" data-testid="antigravity-cli-auth-message">{authMessage}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">
				<strong className="font-medium">
					{t(
						"Connect your local Google Antigravity CLI (`agy`) via official ACP + MCP tools, reusing your existing `agy` Google sign-in.",
						"通过官方 ACP 协议连接本机 Antigravity CLI (`agy`)，自动复用本机 `agy` Google 账号登录与配额（支持 Gemini 4 与 Claude 5.5）。",
					)}
				</strong>{" "}
				{t(
					"LearnHarness starts `agy acp` automatically when a turn runs.",
					"LearnHarness 会在需要时自动拉起 `agy acp`，无需手动配置反代。",
				)}
			</p>
			<p className="text-xs leading-relaxed text-muted-foreground">
				{t(
					<>Requires Antigravity CLI v{ANTIGRAVITY_CLI_MINIMUM_VERSION}+. </>,
					<>版本最低要求 v{ANTIGRAVITY_CLI_MINIMUM_VERSION}+，额度由 Antigravity 账号自行控制。</>,
				)}
				<a href="https://antigravity.google/docs/cli/acp" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
					{t("ACP Docs ↗", "ACP 文档 ↗")}
				</a>
			</p>
		</>}
	</div>;
}
