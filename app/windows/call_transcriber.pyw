"""Earshot for Windows: starts the desktop app (app/desktop, Electron).

Kept so that shortcuts and updates from older versions (which ran this file
with pythonw) still open the app. Installs the app's Electron runtime with npm
the first time if it's missing.
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DESKTOP = ROOT / "app" / "desktop"
ELECTRON = DESKTOP / "node_modules" / "electron" / "dist" / "electron.exe"
NO_WINDOW = 0x08000000


def _alert(msg: str):
    import ctypes
    ctypes.windll.user32.MessageBoxW(None, msg, "Earshot", 0x10)


def main():
    path_txt = DESKTOP / "node_modules" / "electron" / "path.txt"
    if not (ELECTRON.exists() and path_txt.exists()):
        npm = shutil.which("npm.cmd") or shutil.which("npm")
        node = shutil.which("node.exe") or shutil.which("node")
        if not npm or not node:
            _alert("Earshot needs Node.js to finish updating.\n\n"
                   "Install it from https://nodejs.org, then run install.cmd again.")
            return
        try:
            r1 = subprocess.run([npm, "ci", "--no-audit", "--no-fund"], cwd=DESKTOP, creationflags=NO_WINDOW)
            r2 = subprocess.run([node, "node_modules/electron/install.js"], cwd=DESKTOP, creationflags=NO_WINDOW) if r1.returncode == 0 else r1
        except OSError:
            r2 = None
        if not r2 or r2.returncode != 0 or not (ELECTRON.exists() and path_txt.exists()):
            _alert("Earshot couldn't finish installing its app runtime.\n\n"
                   "Run install.cmd in the Earshot folder to see why.")
            return
    try:
        subprocess.Popen([str(ELECTRON), str(DESKTOP)], cwd=ROOT, creationflags=0x00000008 | 0x00000200)  # detached
    except OSError:
        _alert("Earshot couldn't start.\n\nRun install.cmd in the Earshot folder to repair the installation.")
        return
    if os.environ.get("CT_FIX_SHORTCUTS", "1") == "1":
        fix_shortcuts()


def _ps_quote(s) -> str:
    return str(s).replace("'", "''")


def fix_shortcuts():
    """Point the Start-menu/desktop shortcuts straight at the app (no Python in between)."""
    ps = ("$s = New-Object -ComObject WScript.Shell; "
          "foreach ($d in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) { "
          "if (-not $d -or -not (Test-Path $d)) { continue }; "
          "$old = Join-Path $d 'Call Transcriber.lnk'; $p = Join-Path $d 'Earshot.lnk'; "
          "if ((Test-Path $old) -or (Test-Path $p)) { Remove-Item $old -ErrorAction SilentlyContinue; $l = $s.CreateShortcut($p); "
          f"$l.TargetPath = '{_ps_quote(ELECTRON)}'; $l.Arguments = '\"{_ps_quote(DESKTOP)}\"'; $l.WorkingDirectory = '{_ps_quote(ROOT)}'; "
          f"$l.IconLocation = '{_ps_quote(ROOT / 'app' / 'windows' / 'icon.ico')}'; $l.Save() }} }}")
    try:
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], creationflags=NO_WINDOW)
    except OSError:
        pass


if __name__ == "__main__":
    main()
