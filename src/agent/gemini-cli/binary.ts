import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type GeminiLaunchSpec = {
	command: string;
	prefixArgs: string[];
	env?: Record<string, string>;
	displayPath: string;
};

type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	nodeExecPath?: string;
	isExecutable?: (filePath: string) => boolean;
	isFile?: (filePath: string) => boolean;
	readText?: (filePath: string) => string;
};

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function isRegularFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function resolveNpmPackageEntry(
	pkgDir: string,
	paths: path.PlatformPath,
	isFile: (filePath: string) => boolean,
	readText: (filePath: string) => string,
): string | null {
	const pkgJsonPath = paths.join(/* turbopackIgnore: true */ pkgDir, "package.json");
	if (isFile(pkgJsonPath)) {
		try {
			const pkg = JSON.parse(readText(pkgJsonPath)) as { bin?: string | Record<string, string> };
			const relBin = typeof pkg.bin === "string"
				? pkg.bin
				: pkg.bin && typeof pkg.bin === "object"
					? (pkg.bin.gemini ?? Object.values(pkg.bin)[0])
					: undefined;
			if (typeof relBin === "string" && /\.[cm]?js$/i.test(relBin.trim())) {
				const candidate = paths.resolve(/* turbopackIgnore: true */ pkgDir, relBin.trim());
				if (isFile(candidate)) return candidate;
			}
		} catch {
			/* ignore malformed package.json */
		}
	}
	for (const rel of ["dist/index.js", "bundle/gemini.js", "bin/gemini.js"]) {
		const candidate = paths.join(/* turbopackIgnore: true */ pkgDir, rel);
		if (isFile(candidate)) return candidate;
	}
	return null;
}

function findWindowsNodeCommand(
	env: Record<string, string | undefined>,
	isExecutable: (filePath: string) => boolean,
	nodeExecPath: string,
): { command: string; env?: Record<string, string> } {
	const paths = path.win32;
	const pathDirs = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);
	const candidates = [
		...pathDirs.map((dir) => paths.join(/* turbopackIgnore: true */ dir, "node.exe")),
		"C:\\Program Files\\nodejs\\node.exe",
		"C:\\Program Files (x86)\\nodejs\\node.exe",
	];
	for (const candidate of candidates) {
		if (isExecutable(candidate)) return { command: candidate };
	}
	if (/electron(?:\.exe)?$/i.test(nodeExecPath)) {
		return { command: nodeExecPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
	}
	return { command: nodeExecPath };
}

export function resolveGeminiLaunch({
	env,
	platform,
	homeDir,
	cwd = process.cwd(),
	nodeExecPath = process.execPath,
	isExecutable = isExecutableFile,
	isFile = isRegularFile,
	readText = (filePath) => fs.readFileSync(filePath, "utf8"),
}: BinaryLookup): GeminiLaunchSpec | null {
	if (platform === "win32") {
		const paths = path.win32;
		const appData = env.APPDATA ?? paths.join(homeDir, "AppData", "Roaming");
		const localAppData = env.LOCALAPPDATA ?? paths.join(homeDir, "AppData", "Local");
		const npmPrefix = env.npm_config_prefix ?? paths.join(appData, "npm");
		const pathDirs = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);
		const exeDirs = [
			...pathDirs,
			paths.join(homeDir, ".local", "bin"),
			npmPrefix,
			paths.join(npmPrefix, "node_modules", "@google", "gemini-cli", "bin"),
		];
		for (const dir of exeDirs) {
			const exeCandidate = paths.resolve(/* turbopackIgnore: true */ cwd, dir, "gemini.exe");
			if (isExecutable(exeCandidate)) {
				return { command: exeCandidate, prefixArgs: [], displayPath: exeCandidate };
			}
		}

		// Launch npm-installed @google/gemini-cli JS entry directly via node without shell.
		const pkgDirs = new Set<string>([
			paths.join(/* turbopackIgnore: true */ npmPrefix, "node_modules", "@google", "gemini-cli"),
			paths.join(/* turbopackIgnore: true */ appData, "npm", "node_modules", "@google", "gemini-cli"),
			paths.join(/* turbopackIgnore: true */ localAppData, "npm", "node_modules", "@google", "gemini-cli"),
		]);
		for (const dir of pathDirs) {
			pkgDirs.add(paths.resolve(/* turbopackIgnore: true */ cwd, dir, "node_modules", "@google", "gemini-cli"));
		}
		for (const pkgDir of pkgDirs) {
			const entry = resolveNpmPackageEntry(pkgDir, paths, isFile, readText);
			if (entry) {
				const runtime = findWindowsNodeCommand(env, isExecutable, nodeExecPath);
				return {
					command: runtime.command,
					prefixArgs: [entry],
					...(runtime.env ? { env: runtime.env } : {}),
					displayPath: entry,
				};
			}
		}
		return null;
	}

	const paths = path.posix;
	const npmBin = env.npm_config_prefix
		? paths.join(/* turbopackIgnore: true */ env.npm_config_prefix, "bin")
		: paths.join(/* turbopackIgnore: true */ homeDir, ".npm-global", "bin");
	const knownDirs = [
		paths.join(homeDir, ".local", "bin"),
		npmBin,
		"/opt/homebrew/bin",
		"/usr/local/bin",
		...(env.USER ? [paths.join("/etc/profiles/per-user", env.USER, "bin")] : []),
		paths.join(homeDir, ".nix-profile", "bin"),
		"/run/current-system/sw/bin",
	];
	const pathDirs = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);
	for (const dir of [...pathDirs, ...knownDirs]) {
		const candidate = paths.resolve(/* turbopackIgnore: true */ cwd, dir, "gemini");
		if (isExecutable(candidate)) {
			return { command: candidate, prefixArgs: [], displayPath: candidate };
		}
	}
	return null;
}

export function getGeminiLaunch(): GeminiLaunchSpec | null {
	return resolveGeminiLaunch({
		env: process.env,
		platform: process.platform,
		homeDir: os.homedir(),
	});
}
