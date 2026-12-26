#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo "Build on macOS with Xcode Command Line Tools."; exit 1; }
if ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "请先通过 xcode-select --install 安装 Apple 命令行工具，然后重新运行。"
  exit 1
fi
node=""
if [[ -f node.txt ]]; then
  node="$(<node.txt)"
  node="${node%/}"
  [[ "$node" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || exit 3
fi
work="$(mktemp -d "${TMPDIR:-/tmp}/cordis-apps.XXXXXXXX")"
out="${CLIENT_OUTPUT:-$PWD/../../.artifacts/apps/release}"
mkdir -p "$out"
products=(RTeam)
if [[ -f ../../src/server/standalone.ts || -f ./RHarness.distribution ]]; then products+=(RHarness); fi
export MACOSX_DEPLOYMENT_TARGET=13.0
xcrun swiftc -swift-version 5 -O Client.swift -framework AppKit -framework WebKit -o "$work/Client"
xcrun swiftc -swift-version 5 Icon.swift -framework AppKit -o "$work/Icon"
install_dir="$HOME/Applications"
if [[ "${1:-}" == --install-system ]]; then install_dir=/Applications; fi
for name in "${products[@]}"; do
  id="app.cordis.$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
  app="$work/$name.app"
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$work/$name.iconset"
  "$work/Icon" "$name" "$work/$name.iconset"
  iconutil -c icns "$work/$name.iconset" -o "$app/Contents/Resources/AppIcon.icns"
  cp "$work/Client" "$app/Contents/MacOS/$name"
  cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleName</key><string>$name</string>
<key>CFBundleExecutable</key><string>$name</string>
<key>CFBundleIconFile</key><string>AppIcon.icns</string>
<key>CFBundleIdentifier</key><string>$id</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>3</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoadsInWebContent</key><true/></dict>
</dict></plist>
PLIST
  plutil -lint "$app/Contents/Info.plist"
  codesign --force --sign - --timestamp=none "$app"
  codesign --verify --strict "$app"
  ditto -c -k --keepParent "$app" "$out/$name-macOS-$(uname -m).zip"
  if [[ "${1:-}" == --install || "${1:-}" == --install-system ]]; then
    dest="$install_dir/$name.app"
    mkdir -p "$install_dir"
    pending="$(mktemp -d "$install_dir/.cordis-install.XXXXXXXX")"
    ditto "$app" "$pending/$name.app"
    codesign --verify --strict "$pending/$name.app"
    backup=""
    if [[ -e "$dest" || -L "$dest" ]]; then
      [[ ! -L "$dest" && "$(plutil -extract CFBundleIdentifier raw "$dest/Contents/Info.plist")" == "$id" ]] || exit 2
      backup="$(mktemp -d "$install_dir/.cordis-backup.XXXXXXXX")"
      mv "$dest" "$backup/"
      echo "上一版保存在 $backup"
    fi
    if ! mv "$pending/$name.app" "$dest"; then
      if [[ -n "$backup" ]]; then mv "$backup/$name.app" "$dest"; fi
      exit 4
    fi
    rmdir "$pending"
    codesign --verify --strict "$dest"
    if [[ -n "$node" ]] && ! defaults read "$id" node >/dev/null 2>&1; then
      defaults write "$id" node -string "$node"
    fi
    echo "已安装 $dest"
  fi
done
