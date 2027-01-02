#!/bin/zsh
# Builds "Earshot.app" (the desktop app in app/desktop, on Electron)
# and installs it to ~/Applications.
#
# The bundle is Electron's own app with our name, icon and permissions; it
# loads the app code from this repository, so code updates need no rebuild.
# A rebuild is only needed when the Electron version changes.
set -e
cd "$(dirname "$0")"
MAC="$PWD"
REPO="$(cd ../.. && pwd)"
DESKTOP="$REPO/app/desktop"

# One build at a time: quitting Earshot during an update lets the build finish, and the next start can ask for another.
zmodload zsh/system
: >> build.lock
zsystem flock -t 900 build.lock || { echo "Another build is still running. Try again when it is done."; exit 1; }

# 1. Electron (pinned in app/desktop/package.json)
want=$(node -e "console.log(require(process.argv[1]).devDependencies.electron)" "$DESKTOP/package.json")
have=$(cat "$DESKTOP/node_modules/electron/dist/version" 2>/dev/null || true)
# (path.txt is written last: without it, Electron was only partly unpacked)
if [[ "$have" != "$want" || ! -f "$DESKTOP/node_modules/electron/path.txt" ]]; then
  echo "Installing Electron $want…"
  (cd "$DESKTOP" && npm ci --no-audit --no-fund --loglevel=error && node node_modules/electron/install.js)
fi

# 2. Bundle
APP="build/Earshot.app"
rm -rf build && mkdir -p build/icon.iconset
cp -R "$DESKTOP/node_modules/electron/dist/Electron.app" "$APP"
cp icon-1024.png build/icon-1024.png      # the Earshot logo on Apple's icon grid
for s in 16 32 128 256 512; do
  sips -z $s $s build/icon-1024.png --out build/icon.iconset/icon_${s}x${s}.png >/dev/null
  sips -z $((s*2)) $((s*2)) build/icon-1024.png --out build/icon.iconset/icon_${s}x${s}@2x.png >/dev/null
done
iconutil -c icns build/icon.iconset -o "$APP/Contents/Resources/electron.icns"

PL="$APP/Contents/Info.plist"
pb() { /usr/libexec/PlistBuddy -c "$1" "$PL" 2>/dev/null || true; }
VERSION=$(cat "$REPO/VERSION")
pb "Set :CFBundleName Earshot"
pb "Add :CFBundleDisplayName string Earshot"; pb "Set :CFBundleDisplayName Earshot"
pb "Set :CFBundleIdentifier local.calltranscriber"
pb "Set :CFBundleShortVersionString $VERSION"
pb "Set :CFBundleVersion $VERSION"
pb "Add :NSMicrophoneUsageDescription string Discord voice calls use your microphone."
pb "Set :NSMicrophoneUsageDescription Discord voice calls use your microphone."
pb "Add :NSCameraUsageDescription string Discord video calls use your camera."
pb "Set :NSCameraUsageDescription Discord video calls use your camera."

# 3. The app code: a stub that loads app/desktop from this repository.
RES="$APP/Contents/Resources"
rm -f "$RES/default_app.asar"
mkdir -p "$RES/app"
cat > "$RES/app/package.json" <<JSON
{ "name": "call-transcriber", "productName": "Earshot", "version": "$VERSION", "main": "index.js" }
JSON
# (JSON-quoted path, so spaces and quotes in it are safe)
node -e "require('fs').writeFileSync(process.argv[1], 'require(' + JSON.stringify(process.argv[2]) + ');\n')" "$RES/app/index.js" "$DESKTOP/main.js"

codesign --force --deep -s - "$APP"
DEST="${CT_INSTALL_DIR:-$HOME/Applications}"     # (tests install elsewhere)
DEST="${DEST:a}"                                 # (whole, so a name that starts with a dash isn't taken for an option)
mkdir -p "$DEST"
# The old app stays until the new one is there whole (the disk can be full, or the build be broken off).
NEW="$DEST/.Earshot.new" OLD="$DEST/.Earshot.old"
# (zsh's own rename, not the mv program: the two moves below are then as close together as they can be)
zmodload -F zsh/files b:zf_mv
move() { zf_mv -f "$1" "$2"; }
failed() {
  local left=''; rm -rf "$NEW" build || left=1       # (first: what rm says doesn't belong between the lines below, which the app shows)
  echo "Couldn't put the new app in $DEST."
  if [[ -d "$DEST/Earshot.app" ]]; then echo "The one you had is still there."
  elif [[ -d "$OLD" ]]; then echo "The one you had is in $OLD. The next build puts it back, or rename it to Earshot.app yourself."; fi
  if [[ -d "$OLD" && -d "$DEST/Earshot.app" ]]; then echo "An older copy is in the way and couldn't be deleted: $OLD. Delete it yourself, then try again."; fi
  if [[ -n "$left" ]]; then echo "Some files of the new one couldn't be deleted either. They are in $NEW or $MAC/build."; fi
  exit 1
}
if [[ -d "$OLD" && ! -d "$DEST/Earshot.app" ]]; then move "$OLD" "$DEST/Earshot.app" || failed; fi      # (broken off between two moves)
rm -rf "$NEW" "$OLD" || failed
cp -R "$APP" "$NEW" || failed
# Old and new change places in one step (macOS's renameatx_np with RENAME_SWAP), so Earshot.app is never missing.
swap() { /usr/bin/perl -e 'exit(syscall(488, -2, $ARGV[0], -2, $ARGV[1], 2) == 0 ? 0 : 1)' -- "$1" "$2" 2>/dev/null; }
if [[ ! -d "$DEST/Earshot.app" ]]; then move "$NEW" "$DEST/Earshot.app" || failed
elif ! swap "$NEW" "$DEST/Earshot.app"; then      # (a disk that can't do that: two moves, not to be interrupted)
  trap '' INT TERM HUP
  move "$DEST/Earshot.app" "$OLD" || failed
  move "$NEW" "$DEST/Earshot.app" || { move "$OLD" "$DEST/Earshot.app" || true; failed; }
  trap - INT TERM HUP
fi
# The new app is in: what can't be tidied up now goes at the next build. ("Call Transcriber" is its name before Earshot.)
rm -rf "$NEW" "$OLD" "$DEST/Call Transcriber.app" || true
rm -rf build || true                              # (250 MB; made afresh every time)
# "Update now" notes what is still to be installed: this was the app's part of it (the server's Python packages may be left)
NOTE="$REPO/update-parts.json"
if [ -f "$NOTE" ] && [ -z "${CT_INSTALL_DIR:-}" ]; then
  if grep -qE '"deps"[[:space:]]*:[[:space:]]*true' "$NOTE"; then
    printf '{"rebuild": false, "app": false, "deps": true}\n' > "$NOTE.tmp" && mv -f "$NOTE.tmp" "$NOTE"
  else
    rm -f "$NOTE"
  fi
fi
echo "Installed: $DEST/Earshot.app"
