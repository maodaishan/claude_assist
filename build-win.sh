#!/usr/bin/env bash
# Build the Windows installer folder: dist/ccdeck-setup/{install.cmd, install.ps1, app.zip} (~1 MB)
# install.ps1 downloads the Electron runtime on the Windows side (npmmirror, GitHub fallback),
# verifies its SHA256, and installs to %LOCALAPPDATA%\CCDeck. Re-running only replaces app.zip.
set -euo pipefail
cd "$(dirname "$0")"
EV=$(node -p "require('./node_modules/electron/package.json').version")
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/ccdeck"
EZIP="$CACHE/electron-v$EV-win32-x64.zip"
mkdir -p "$CACHE"
if [ ! -f "$EZIP" ]; then
  echo "downloading electron $EV for win32-x64 (to pin its sha256)…"
  curl -fL --retry 3 -o "$EZIP.part" "https://github.com/electron/electron/releases/download/v$EV/electron-v$EV-win32-x64.zip"
  mv "$EZIP.part" "$EZIP"
fi
ESHA=$(sha256sum "$EZIP" | awk '{print toupper($1)}')

rm -rf dist && mkdir -p dist/stage/app dist/ccdeck-setup
APP=dist/stage/app
cp -r main.js preload.js renderer package.json package-lock.json "$APP/"
# production deps only, pure JS (ssh2 falls back from its optional native crypto)
(cd "$APP" && npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund --loglevel=error)
rm -f "$APP/package-lock.json"
find "$APP/node_modules" -type d -empty -delete
find dist/stage -exec touch {} +
(cd dist/stage && zip -qrX -9 ../ccdeck-setup/app.zip app)

# PowerShell 5.1 needs a UTF-8 BOM to read non-ASCII scripts correctly
{ printf '\xEF\xBB\xBF'; sed -e "s/__ELECTRON_VERSION__/$EV/" -e "s/__ELECTRON_SHA256__/$ESHA/" install/install.ps1; } > dist/ccdeck-setup/install.ps1
cp install/install.cmd dist/ccdeck-setup/
rm -rf dist/stage
ls -lh dist/ccdeck-setup
