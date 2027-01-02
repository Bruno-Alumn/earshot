# Earshot - Windows installer.
# Double-click install.cmd (it runs this script). Safe to run again to update.
#   1. installs uv (Python manager) if missing
#   2. installs Python 3.12 + the server's packages into server\.venv
#   3. with an NVIDIA GPU: adds the GPU speech engine (PyTorch + CUDA)
#   4. downloads the speech model
#   5. installs the desktop app (Electron, with Discord built in)
#   6. creates Start-menu and desktop shortcuts

param([switch]$NoPrompt)   # -NoPrompt: unattended (no questions, no windows opened)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Py   = Join-Path $Root 'server\.venv\Scripts\python.exe'
$Desk = Join-Path $Root 'app\desktop'
$Exe  = Join-Path $Desk 'node_modules\electron\dist\electron.exe'
$Icon = Join-Path $Root 'app\windows\icon.ico'

function Step($text) { Write-Host ''; Write-Host "==> $text" -ForegroundColor Cyan }

Step "Installing Earshot in $Root"

# 1. uv --------------------------------------------------------------------
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Step 'Installing uv (Python package manager from astral.sh)'
    powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://astral.sh/uv/install.ps1 | iex'
    $env:Path = (Join-Path $env:USERPROFILE '.local\bin') + ';' + $env:Path
    if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
        throw 'uv did not install. Open a new terminal and run install.cmd again.'
    }
}

# 2. Python + packages -----------------------------------------------------
Step 'Installing Python 3.12 and the transcription server (first time: a few minutes)'
Push-Location (Join-Path $Root 'server')
try {
    $env:UV_PYTHON_PREFERENCE = 'only-managed'   # our own Python, not whatever else is installed (conda etc.)
    $ErrorActionPreference = 'Continue'
    uv sync --inexact   # --inexact: keep the GPU engine (torch) installed below, not in the lock file
    $rc = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($rc -ne 0) { throw 'Installing the server packages failed (see the messages above).' }
} finally { Pop-Location }

# 3. NVIDIA GPU (optional) -------------------------------------------------
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) {
    $ErrorActionPreference = 'Continue'
    # Pick the PyTorch CUDA build the driver supports (CUDA 12.8 needs driver >= 570).
    # (all of it is read first: stopping at the first line can end the tool early, with an exit code that isn't 0)
    $drivers = @(& nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>$null)
    $smiRc = $LASTEXITCODE
    $driver = $drivers | Select-Object -First 1
    $major = 0
    if ($smiRc -eq 0 -and $driver -match '^(\d+)') { $major = [int]$Matches[1] }
    if ($major -gt 0) {
        Step 'NVIDIA GPU found: adding the GPU speech engine (about 3 GB download)'
        $index = 'https://download.pytorch.org/whl/cu128'
        if ($major -lt 570) { $index = 'https://download.pytorch.org/whl/cu126' }
        Write-Host "NVIDIA driver $driver - using $index"
        $gpuErr = 0
        uv pip install --python $Py torch torchaudio --index-url $index
        if ($LASTEXITCODE -ne 0) {
            $gpuErr = $LASTEXITCODE
        } else {
            uv pip install --python $Py 'transformers>=5'
            if ($LASTEXITCODE -ne 0) {
                $gpuErr = $LASTEXITCODE
                uv pip uninstall --python $Py torch torchaudio 2>$null
            }
        }
        if ($gpuErr -ne 0) {
            Write-Host 'GPU engine could not be installed; the CPU engine will be used instead (still fast).' -ForegroundColor Yellow
        }
    }
    $ErrorActionPreference = 'Stop'
}

# 4. Speech model ----------------------------------------------------------
Step 'Downloading the speech model'
$env:PYTHONUTF8 = '1'
$env:CT_SERVER_DIR = Join-Path $Root 'server'
# (the one the app starts with on this PC)
$load = "import os, sys; sys.argv=['x']; sys.path.insert(0, os.environ['CT_SERVER_DIR']); import server as s; " +
        "m = s.model_plan()['live']; print('Speech model:', m['name']); " +
        "s.load_engine(m['engine'], m['repo'], 'en'); print('Model ready.')"
$ErrorActionPreference = 'Continue'
& $Py -c $load
$loadRc = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($loadRc -ne 0) {
    Write-Host 'The model will be downloaded the first time the app starts instead.' -ForegroundColor Yellow
}

# 5. Desktop app ----------------------------------------------------------
Step 'Installing the app (with Discord built in)'
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Host 'Installing Node.js (needed once to set up the app)'
        $ErrorActionPreference = 'Continue'
        winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements
        $ErrorActionPreference = 'Stop'
        $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    }
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw 'Node.js is needed: install it from https://nodejs.org and run install.cmd again.' }
}
$want = (Get-Content (Join-Path $Desk 'package.json') -Raw | ConvertFrom-Json).devDependencies.electron
$verFile = Join-Path $Desk 'node_modules\electron\dist\version'
$pathTxt = Join-Path $Desk 'node_modules\electron\path.txt'
$have = if (Test-Path $verFile) { ([string](Get-Content $verFile -Raw)).Trim() } else { '' }
if ($have -eq $want -and (Test-Path $Exe) -and (Test-Path $pathTxt)) {
    Write-Host "App runtime (Electron $want) already installed."
} else {
    if (Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe }) {
        throw 'Quit Earshot first (tray icon > Quit), then run install.cmd again.'
    }
    Push-Location $Desk
    try {
        $ErrorActionPreference = 'Continue'
        npm ci --no-audit --no-fund --loglevel=error
        $rc = $LASTEXITCODE
        if ($rc -eq 0) {
            node node_modules\electron\install.js   # (Electron fetches its binary on demand)
            $rc = $LASTEXITCODE
        }
        $ErrorActionPreference = 'Stop'
        $have = if (Test-Path $verFile) { ([string](Get-Content $verFile -Raw)).Trim() } else { '' }
        if ($rc -ne 0 -or $have -ne $want -or -not (Test-Path $Exe) -or -not (Test-Path $pathTxt)) {
            throw 'Installing the app failed (see the messages above).'
        }
    } finally { Pop-Location }
}

Remove-Item (Join-Path $Root 'update-parts.json') -ErrorAction SilentlyContinue   # ("Update now" notes what is still to be installed: all of it is now)

# 6. Shortcuts -------------------------------------------------------------
Step 'Creating Start menu and desktop shortcuts'
$shell = New-Object -ComObject WScript.Shell
$places = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')) | Where-Object { $_ -and (Test-Path $_) }
foreach ($dir in $places) {
    Remove-Item (Join-Path $dir 'Call Transcriber.lnk') -ErrorAction SilentlyContinue
    $lnk = $shell.CreateShortcut((Join-Path $dir 'Earshot.lnk'))
    $lnk.TargetPath = $Exe
    $lnk.Arguments = '"' + $Desk + '"'
    $lnk.WorkingDirectory = $Root
    $lnk.IconLocation = $Icon
    $lnk.Description = 'Live transcripts of Discord voice calls'
    $lnk.Save()
}

Write-Host ''
Write-Host 'Done. Start "Earshot" from the Start menu or desktop, sign in to Discord in its Discord window (once), and join a voice channel.' -ForegroundColor Green
if ($NoPrompt) { return }
$answer = Read-Host 'Start Earshot now? (Y/n)'
if ($answer -ne 'n' -and $answer -ne 'N') { Start-Process $Exe -ArgumentList ('"' + $Desk + '"') -WorkingDirectory $Root }
