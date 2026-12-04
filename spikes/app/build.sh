#!/bin/bash
# Spike 2/6: build, sign and package a tiny TaskboxSpike.app (Swift main + bun-compiled engine),
# a setuid stand-in for Softnet, and a /usr/local/bin link, in one pkg. Writes only into OUT.
# Usage: build.sh OUT BUN APP_IDENTITY [VERSION]
#   APP_IDENTITY: SHA-1 of a "Developer ID Application" identity (security find-identity -v -p codesigning)
#   The pkg is signed if a "Developer ID Installer" identity exists, else left unsigned.
set -euo pipefail
out=${1:?out dir}; bun=${2:?path to bun}; id=${3:?Developer ID Application SHA-1}; ver=${4:-1.0}
here=$(cd "$(dirname "$0")" && pwd)
rm -rf "$out"; mkdir -p "$out/root/Applications" "$out/root/Library/Application Support/TaskboxSpike" "$out/root/usr/local/bin" "$out/scripts"
app="$out/root/Applications/TaskboxSpike.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Helpers"

"$bun" build --compile "$here/helper.ts" --outfile "$app/Contents/Helpers/taskbox" >/dev/null
/usr/bin/xcrun swiftc -O -o "$app/Contents/MacOS/TaskboxSpike" "$here/main.swift"
/usr/bin/xcrun clang -O -o "$out/root/Library/Application Support/TaskboxSpike/softnet" "$here/setuid.c"
cat > "$app/Contents/Info.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>is.seams.taskbox.spike</string>
<key>CFBundleName</key><string>TaskboxSpike</string>
<key>CFBundleExecutable</key><string>TaskboxSpike</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$ver</string>
<key>CFBundleVersion</key><string>$ver</string>
<key>LSMinimumSystemVersion</key><string>26.0</string>
<key>LSUIElement</key><true/>
<key>NSLocalNetworkUsageDescription</key><string>Spike: reach other Macs on the local network.</string>
</dict></plist>
PL
ln -s /Applications/TaskboxSpike.app/Contents/Helpers/taskbox "$out/root/usr/local/bin/taskbox-spike"

# Sign inside out: engine, then the setuid stand-in, then the app. Hardened runtime, secure timestamp.
cs() { /usr/bin/codesign --force --timestamp --options runtime --sign "$id" "$@"; }
cs --entitlements "$here/entitlements.plist" "$app/Contents/Helpers/taskbox"
cs "$out/root/Library/Application Support/TaskboxSpike/softnet"
cs "$app"
/usr/bin/codesign --verify --deep --strict --verbose=2 "$app"
# After signing: codesign writes a new file, which drops the setuid bit.
chmod 4755 "$out/root/Library/Application Support/TaskboxSpike/softnet"
# Extended attributes would ride along as ._ files in the payload.
/usr/bin/xattr -crs "$out/root"

# One component pkg, not relocatable (Installer must not "find" an older copy elsewhere and update that).
cp "$here/postinstall" "$out/scripts/postinstall"
/usr/bin/pkgbuild --analyze --root "$out/root" "$out/component.plist" >/dev/null
/usr/bin/plutil -replace 0.BundleIsRelocatable -bool NO "$out/component.plist"
/usr/bin/pkgbuild --root "$out/root" --component-plist "$out/component.plist" --scripts "$out/scripts" \
  --identifier is.seams.taskbox.spike.pkg --version "$ver" --ownership recommended "$out/component.pkg"
inst=$(/usr/bin/security find-identity -v | /usr/bin/awk -F'"' '/Developer ID Installer/{print $2; exit}')
if [ -n "$inst" ]; then
  /usr/bin/productbuild --package "$out/component.pkg" --sign "$inst" --timestamp "$out/TaskboxSpike.pkg"
else
  echo "NOTE: no Developer ID Installer identity; pkg left unsigned" >&2
  /usr/bin/productbuild --package "$out/component.pkg" "$out/TaskboxSpike.pkg"
fi
echo "built $out/TaskboxSpike.pkg"
