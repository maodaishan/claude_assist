#!/usr/bin/env bash
# Build a portable Windows x64 package (no installer, no wine needed):
#   official Electron win32 zip + this app in resources/app.
# Output: dist/CCDeck-win-x64.zip  -> unzip anywhere on Windows, run CCDeck.exe
set -euo pipefail
cd "$(dirname "$0")"
EV=$(node -p "require('./node_modules/electron/package.json').version")
APPV=$(node -p "require('./package.json').version")
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/ccdeck"
ZIP="$CACHE/electron-v$EV-win32-x64.zip"
mkdir -p "$CACHE"
if [ ! -f "$ZIP" ]; then
  echo "downloading electron $EV for win32-x64…"
  curl -fL --retry 3 -o "$ZIP.part" "https://github.com/electron/electron/releases/download/v$EV/electron-v$EV-win32-x64.zip"
  mv "$ZIP.part" "$ZIP"
fi

OUT=dist/CCDeck-win-x64
rm -rf dist && mkdir -p "$OUT"
unzip -q "$ZIP" -d "$OUT"
mv "$OUT/electron.exe" "$OUT/CCDeck.exe"
rm -f "$OUT/resources/default_app.asar"

APP="$OUT/resources/app"
mkdir -p "$APP"
cp -r main.js preload.js renderer package.json package-lock.json "$APP/"
# production deps only, pure JS (ssh2 falls back from its optional native crypto)
(cd "$APP" && npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund --loglevel=error)
rm -f "$APP/package-lock.json"
find "$APP/node_modules" -type d -empty -delete
cp README.md "$OUT/README.md" 2>/dev/null || true

# Windows Explorer is picky: no unix extra fields, sane timestamps
find "$OUT" -exec touch {} +
(cd dist && zip -qrX -9 "CCDeck-$APPV-win-x64.zip" CCDeck-win-x64)
ls -lh dist/*.zip
