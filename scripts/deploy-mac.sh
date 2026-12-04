#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

BUILD_ONLY=false
SKIP_INSTALL_DEPS=false
OPEN_AFTER=false
ARCH=""

usage() {
	cat <<'EOF'
Usage: bash scripts/deploy-mac.sh [options]

Build and install LearnHarness locally on macOS (unsigned ad-hoc build, no Apple Developer cert or Xcode 26 required).

Options:
  --build-only          Build .app and .dmg in dist/ without copying into Applications
  --skip-install-deps   Skip `npm ci` and `npm run plugins:setup`
  --arch <arm64|x64>    Override auto-detected architecture (arm64 or x64)
  --open                Launch LearnHarness.app after installation
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--build-only)
			BUILD_ONLY=true
			shift
			;;
		--skip-install-deps)
			SKIP_INSTALL_DEPS=true
			shift
			;;
		--open)
			OPEN_AFTER=true
			shift
			;;
		--arch)
			if [[ $# -lt 2 ]]; then
				echo "[deploy-mac] Missing value for --arch (expected arm64 or x64)" >&2
				exit 1
			fi
			ARCH="$2"
			shift 2
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "[deploy-mac] Unknown option: $1" >&2
			usage >&2
			exit 1
			;;
	esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
	echo "[deploy-mac] Error: this script must run on macOS (detected $(uname -s))." >&2
	exit 1
fi

for cmd in node npm; do
	if ! command -v "$cmd" >/dev/null 2>&1; then
		echo "[deploy-mac] Error: '$cmd' is not on PATH. Install Node.js >= 20 (recommended 22/24/26) first." >&2
		exit 1
	fi
done

NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
if [[ -z "$NODE_MAJOR" || "$NODE_MAJOR" -lt 20 ]]; then
	echo "[deploy-mac] Error: Node.js >= 20 is required (found $(node -v)); recommended Node 22/24/26." >&2
	exit 1
fi

if [[ -z "$ARCH" ]]; then
	RAW_MACHINE="$(uname -m)"
	if [[ "$RAW_MACHINE" == "arm64" ]]; then
		ARCH="arm64"
	elif [[ "$RAW_MACHINE" == "x86_64" ]]; then
		if [[ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" == "1" ]]; then
			ARCH="arm64"
		else
			ARCH="x64"
		fi
	else
		echo "[deploy-mac] Error: unsupported macOS architecture '$RAW_MACHINE'. Use --arch arm64 or --arch x64." >&2
		exit 1
	fi
fi

if [[ "$ARCH" != "arm64" && "$ARCH" != "x64" ]]; then
	echo "[deploy-mac] Error: invalid --arch '$ARCH' (expected arm64 or x64)." >&2
	exit 1
fi

echo "[deploy-mac] Host: macOS ($(uname -m)), target arch: $ARCH, Node: $(node -v)"

if [[ "$SKIP_INSTALL_DEPS" == "false" ]]; then
	echo "[deploy-mac] Installing root dependencies (npm ci)..."
	npm ci
	echo "[deploy-mac] Installing plugin dependencies (npm run plugins:setup)..."
	npm run plugins:setup
else
	echo "[deploy-mac] Skipping dependency installation (--skip-install-deps)."
fi

echo "[deploy-mac] Cleaning previous build outputs..."
rm -rf dist .next/standalone

echo "[deploy-mac] Building Next.js production bundle..."
npm run build

echo "[deploy-mac] Verifying offline provider runtime trace..."
node scripts/smoke-provider-runtime.mjs

echo "[deploy-mac] Curating standalone server payload..."
node scripts/build-server.mjs

echo "[deploy-mac] Verifying standalone server under Electron Node..."
node scripts/smoke-server.mjs --electron

echo "[deploy-mac] Packaging unsigned macOS .app and .dmg ($ARCH)..."
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dmg "--${ARCH}" --publish never -c.mac.notarize=false -c.mac.icon=build/icon.icns

BUILT_APP=""
for candidate in "dist/mac-${ARCH}/LearnHarness.app" "dist/mac/LearnHarness.app"; do
	if [[ -d "$candidate" ]]; then
		BUILT_APP="$candidate"
		break
	fi
done

if [[ -z "$BUILT_APP" ]]; then
	echo "[deploy-mac] Error: built LearnHarness.app not found under dist/mac-${ARCH}/ or dist/mac/." >&2
	exit 1
fi

DMG_PATH="$(find dist -maxdepth 1 -name '*.dmg' | head -n 1 || true)"
echo "[deploy-mac] Built app bundle: $BUILT_APP"
if [[ -n "$DMG_PATH" ]]; then
	echo "[deploy-mac] Built DMG installer: $DMG_PATH"
fi

if [[ "$BUILD_ONLY" == "true" ]]; then
	echo "[deploy-mac] --build-only enabled; skipping installation to Applications."
	exit 0
fi

if [[ -w /Applications ]]; then
	INSTALL_DIR="/Applications"
else
	INSTALL_DIR="$HOME/Applications"
	mkdir -p "$INSTALL_DIR"
fi
INSTALL_APP="$INSTALL_DIR/LearnHarness.app"

echo "[deploy-mac] Stopping any running LearnHarness instance..."
if pkill -x LearnHarness 2>/dev/null; then
	sleep 1
fi

echo "[deploy-mac] Installing to $INSTALL_APP..."
rm -rf "$INSTALL_APP"
ditto "$BUILT_APP" "$INSTALL_APP"
xattr -cr "$INSTALL_APP" 2>/dev/null || true

USER_DATA_DIR="$HOME/Library/Application Support/LearnHarness"
echo "[deploy-mac] Done!"
echo "  Installed App: $INSTALL_APP"
if [[ -n "$DMG_PATH" ]]; then
	echo "  DMG Package:   $ROOT_DIR/$DMG_PATH"
fi
echo "  User Data Dir: $USER_DATA_DIR (preserved across upgrades)"
echo "  Launch Cmd:    open \"$INSTALL_APP\""

if [[ "$OPEN_AFTER" == "true" ]]; then
	open "$INSTALL_APP"
fi
