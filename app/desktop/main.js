// Earshot desktop app (macOS + Windows, one codebase).
//
//  - Owns the local transcription server: starts it on launch, stops it on
//    quit (the server also watches our pid via --parent-pid).
//  - Dashboard window: the server's live dashboard.
//  - Discord window: discord.com in a built-in Chromium. page-hook.js is
//    injected before Discord's scripts run and each person's audio is relayed
//    to the server here.
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, Notification, powerMonitor, powerSaveBlocker,
  session, shell, desktopCapturer, systemPreferences, safeStorage } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { parseProxy, redactProxy, pickProxyLogin } = require('./proxy');
const { writeJson, readJson, isObject } = require('./store');
const webshare = require('./webshare');
const { startRelay, needsRelay } = require('./socks-relay');
const { createSync } = require('./sync');
const { candidates, isIdle, connectedChannelId, isAlone, busiestFirst, classifyLeave, guildOf, flagFor, withLobby,
  isManaged, justLeft, withoutStops, goBackTo, onChannelPage } = require('./autojoin');

// Auto-join: a free account hops into an open, flagged voice channel and moves
// on after a stretch of silence. Timings are overridable for the test harness.
const AUTOJOIN_IDLE = Number(process.env.CT_AUTOJOIN_IDLE) || 180;          // seconds of silence before moving on
const AUTOJOIN_COOLDOWN = Number(process.env.CT_AUTOJOIN_COOLDOWN) || 120000; // ms to avoid a channel we just left or failed to join
const AUTOJOIN_MIN = Number(process.env.CT_AUTOJOIN_MIN) || 2;            // real people a channel needs (not counting your accounts)
const AUTOJOIN_ALONE = Number(process.env.CT_AUTOJOIN_ALONE) || 60;         // seconds alone in a channel before moving on
const AUTOJOIN_BLIP = Number(process.env.CT_AUTOJOIN_BLIP) || 10000;        // ms out of voice before it counts as left (Discord may be reconnecting)
const AUTOJOIN_SETTLE = 8000;       // ms a page just loaded may still report a channel as empty: Discord fills in who is where a little later
const AUTOJOIN_TICK = Number(process.env.CT_AUTOJOIN_TICK) || 8000;         // how often the controller re-evaluates

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER_DIR = path.join(ROOT, 'server');
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const TEST = process.env.CT_TEST === '1';                        // test harness only
// Tests run in the background: windows count as shown (pages load and render), but they
// are see-through, never take the focus, and there is no Dock icon. CT_SHOW=1 shows them.
const HIDDEN = TEST && process.env.CT_SHOW !== '1';
if (HIDDEN) {
  if (process.platform === 'darwin') { app.setActivationPolicy('accessory'); app.dock?.hide(); }
  const P = BrowserWindow.prototype, showInactive = P.showInactive;
  P.showInactive = P.show = function () { this.setOpacity(0); this.setIgnoreMouseEvents(true); showInactive.call(this); };
  P.focus = P.moveTop = function () {};
  app.focus = () => {};
}
const PORT = Number(process.env.CT_PORT || 8765);
const BASE = `http://127.0.0.1:${PORT}/`;
const LOG = path.join((TEST && process.env.CT_USER_DATA) || ROOT, TEST ? `server-test-${PORT}.log` : 'server.log');
const CRASH_LOG = LOG.replace(/\.log$/, '-crash.log');       // the log of the last server that crashed (each start begins a new server.log)
const ICON_PNG = path.join(ROOT, 'app', 'windows', 'icon.png');
const ICON_ICO = path.join(ROOT, 'app', 'windows', 'icon.ico');
const BG = { dark: '#111110', light: '#f4f4f2' };

app.setName('Earshot');
// Keep using the data folder from before the rename (sign-ins, accounts, settings).
{ const old = path.join(app.getPath('appData'), 'Call Transcriber');
  if (!TEST && fs.existsSync(old)) app.setPath('userData', old); }
// Everything in one folder: a checkout with an app-data folder keeps the app's
// settings, accounts and Discord sign-ins there instead of the system's app data.
{ const here = path.join(ROOT, 'app-data');
  if (!TEST && fs.existsSync(here)) app.setPath('userData', here); }
if (TEST && process.env.CT_USER_DATA) app.setPath('userData', process.env.CT_USER_DATA);
if (IS_WIN) app.setAppUserModelId('local.calltranscriber');
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let dash = null, tray = null, psbId = null;
let server = null, stopping = null, updating = false, stoppedByUser = false, quitting = false, paused = false;

// ----------------------------------------------------------------- helpers
const isDiscordUrl = (u) => {
  try {
    const x = new URL(u);
    if (TEST && process.env.CT_DISCORD_URL && x.origin === new URL(process.env.CT_DISCORD_URL).origin) return true;
    return x.protocol === 'https:' && /(^|\.)(discord\.com|discordapp\.com)$/.test(x.hostname);
  } catch { return false; }
};
const isDashUrl = (u) => typeof u === 'string' && (u.startsWith(BASE) || u.startsWith('data:text/html'));

function request(pathname, { method = 'GET', timeout = 1000, app: appHeader = false } = {}) {
  return new Promise((resolve) => {
    const req = http.request(BASE + pathname.replace(/^\//, ''), { method, timeout, agent: false, headers: { ...(appHeader ? { 'X-CT': '1' } : {}), ...(method === 'POST' ? { 'Content-Length': 0 } : {}) } }, (res) => {
      let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}
const serverUp = async () => { const r = await request('api/state'); return !!r && r.status === 200 && r.body.startsWith('{'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: 'ignore', ...opts });
    p.on('error', () => resolve(-1)); p.on('exit', (code) => resolve(code ?? -1));
  });
}

function killTree(pid) {
  if (!pid || !alive(pid)) return Promise.resolve();
  if (IS_WIN) return run('taskkill', ['/PID', String(pid), '/T', '/F']);   // venv python.exe is a stub + child
  return (async () => {
    try { process.kill(pid, 'SIGINT'); } catch {}                    // lets the server flush pending lines
    for (let i = 0; i < 40 && alive(pid); i++) await sleep(100);
    if (alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch {}
  })();
}

function listeningPids() {
  return new Promise((resolve) => {
    if (IS_WIN) {
      execFile('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true }, (_e, out = '') => resolve([...new Set(out.split('\n')
        .map((l) => l.trim().split(/\s+/)).filter((c) => c[1]?.endsWith(':' + PORT) && (c[2] === '0.0.0.0:0' || c[2] === '[::]:0' || c[3] === 'LISTENING')).map((c) => Number(c[4])).filter(Boolean))]));
    } else {
      execFile('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${PORT}`, '-sTCP:LISTEN'], (_e, out = '') =>
        resolve(out.split('\n').map(Number).filter(Boolean)));
    }
  });
}

// ----------------------------------------------------------------- server
function serverPython() {
  return IS_WIN ? path.join(SERVER_DIR, '.venv', 'Scripts', 'python.exe') : path.join(SERVER_DIR, '.venv', 'bin', 'python');
}

async function stopStrays() {
  // Our own server already on the port (started from a terminal, or left over): stop it.
  if (!(await serverUp())) return;
  await request('api/shutdown', { method: 'POST', app: true });
  for (let i = 0; i < 50 && (await serverUp()); i++) await sleep(100);
  if (await serverUp()) for (const pid of await listeningPids()) if (pid !== server?.pid) await killTree(pid);
}

let startGen = 0;                  // the latest start or stop asked for: an older start still waiting gives way
const noServer = () => (updating ? splash('Installing the update…') : splash('The server is stopped. Nothing is being transcribed.', { offerStart: true }));
let starting = null, slowStart = false;      // the server that hasn't answered yet, and whether it has taken minutes
let launching = 0;                 // the start that waits for an earlier server to go, before it has one of its own
const startingSplash = () => (slowStart ? splash('The server is taking longer than usual to start. The dashboard opens as soon as it is ready.', { offerLog: true }) : splash('Starting the transcription server…'));
async function startServer() {
  if (quitting) return;
  if (updating) return noServer();   // the update starts it again itself
  retry = null;                      // (you go on without the update that failed)
  const gen = ++startGen;
  if (server && stopping === server) {      // Start pressed while it is still stopping: wait for it to go
    launching = gen; slowStart = false; splash('Starting the transcription server…');
    for (const old = server; server === old && gen === startGen;) await sleep(100);
    if (launching === gen) launching = 0;
    if (gen !== startGen || updating) return;
  }
  stoppedByUser = false;
  if (server && server.exitCode === null) { if (starting !== server) showDashboard(); return; }      // (still starting: the dashboard opens by itself)
  launching = gen; slowStart = false; splash('Starting the transcription server…');
  await stopStrays();
  if (launching === gen) launching = 0;
  if (gen !== startGen || (server && server.exitCode === null)) return;   // started again, or stopped, meanwhile
  const py = serverPython();
  if (!fs.existsSync(py) || !fs.existsSync(path.join(SERVER_DIR, 'server.py'))) {
    splash(IS_WIN ? "Couldn't find the server. Run install.cmd again." : "Couldn't find the server. See README.md (Setup).", { error: true, offerStart: true });
    if (serverCrashes.length) notify('Transcription could not start again', 'Nothing is being transcribed. Open Earshot to see why.');
    return;
  }
  const extra = TEST && process.env.CT_SERVER_ARGS ? process.env.CT_SERVER_ARGS.split(' ').filter(Boolean) : [];
  let log = null, p;
  const failed = (e) => { console.log('server: could not start:', e && e.message); try { fs.closeSync(log); } catch {} if (!quitting && !updating) serverCrashed('it could not start'); updateTray(); };
  try {
  log = fs.openSync(LOG, 'w');
  p = spawn(py, ['-u', 'server.py', '--port', String(PORT), '--parent-pid', String(process.pid), ...extra], {
    cwd: SERVER_DIR, stdio: ['ignore', log, log], windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  } catch (e) { return failed(e); }      // (the log is in use by something else, say)
  server = starting = p; slowStart = false;
  p.on('error', (e) => {                 // it couldn't start at all (no 'exit' follows)
    if (server !== p) return;
    server = null; failed(e);
  });
  p.on('exit', (code, sig) => {
    try { fs.closeSync(log); } catch {}
    if (server !== p) return;
    server = null;
    if (quitting || updating) return;
    if (stoppedByUser || code === 0) splash('The server is stopped. Nothing is being transcribed.', { offerStart: true });
    else serverCrashed(code ?? sig);
    updateTray();
  });
  for (let i = 0; ; i++) {                                // a busy computer can take minutes: it is asked until it answers or ends
    const up = await serverUp();
    // (asked after the answer: it can have been stopped, or an update or quitting begun, while it was on its way)
    if (server !== p || stopping === p || p.exitCode !== null || updating || quitting) return;
    if (up) { starting = null; showDashboard(); updateTray(); return; }
    if (i === 480) { slowStart = true; startingSplash(); }
    await sleep(i < 480 ? 500 : 2000);
  }
}

// The server crashed: a call may be going on, and the dashboard is often hidden. Say so, and start it
// again after 3 s, 6 s, 12 s… The sixth time in 10 minutes it stays down until you press Start.
let serverCrashes = [];
function serverCrashed(why) {
  // (moved, which needs no room on a full disk; until the next start openLog finds it there)
  try { fs.renameSync(LOG, CRASH_LOG); } catch { try { fs.copyFileSync(LOG, CRASH_LOG); } catch {} }
  const t = Date.now(); serverCrashes = serverCrashes.filter((x) => t - x < 600000).concat(t);
  const n = serverCrashes.length, again = n < 6, wait = 3000 * 2 ** (n - 1), gen = startGen;
  console.log(`server: crashed (${why})${again ? `; starting it again in ${wait / 1000} s` : '; it keeps crashing, so it stays stopped'}`);
  splash(again ? `Transcription stopped because of an error. Starting it again in ${wait / 1000} seconds.`
    : 'Transcription keeps stopping because of an error, so Earshot has stopped trying. Nothing is being transcribed.', { error: true, offerStart: true, offerLog: true });
  if (n === 1) finishUpdate().catch(() => {});       // (new code that is still missing its parts: offer to install them)
  if (n === 1) notify('Transcription stopped', 'Earshot is starting it again. What is said until then won\'t be in the transcript.');
  if (!again) return notify('Transcription keeps stopping', 'Nothing is being transcribed. Open Earshot to start it again or see the log.');
  setTimeout(() => {      // (you pressed Start or Stop meanwhile, or quit: that goes first)
    if (gen === startGen && !server && !stoppedByUser && !quitting && !updating) startServer();
  }, wait);
}
const openLog = () => shell.openPath(fs.existsSync(LOG) ? LOG : CRASH_LOG);
let notice = null;                 // (kept, or a click on it could be lost)
function notify(title, body) {
  if (HIDDEN) return;
  if (tray) return tray.displayBalloon({ title, content: body, iconType: 'warning' });       // Windows
  if (!Notification.isSupported()) return;
  notice = new Notification({ title, body });
  notice.on('click', showMain);
  notice.show();
}

async function stopServer({ quiet = false } = {}) {
  if (updating && !quiet) return noServer();
  startGen++;
  const p = server;
  if (!p || p.exitCode !== null) { if (!quiet) noServer(); return; }
  stoppedByUser = true; stopping = p;
  if (!quiet) splash('Stopping the server…');
  const r = await request('api/shutdown', { method: 'POST', app: true, timeout: 1500 });   // clean stop: flushes pending lines
  if (r !== null && (!r || r.status < 500)) {
    for (let i = 0; i < 50 && p.exitCode === null; i++) await sleep(100);
  }
  if (p.exitCode === null) await killTree(p.pid);
}

async function restartServer() {
  if (quitting) return;
  if (updating) return noServer();
  const old = server;
  // (only the server this restart stopped is let go: a second press must not lose track of the new one)
  if (old && old.exitCode === null) { splash('Restarting the server…'); await stopServer({ quiet: true }); if (server === old) server = null; }
  return startServer();
}

// The dashboard, or what there is to say while it can't be shown.
function openDashboard() {
  if (!updating && launching && launching === startGen) return startingSplash();
  if (!server || updating) return noServer();
  if (stopping === server) return splash('Stopping the server…');
  if (starting === server) return startingSplash();
  showDashboard();
}
// Its page didn't load though the server runs (a very busy computer): asked for until the server answers.
let lost = null;                   // the search that goes on; over as soon as the dashboard is there, whoever opened it
async function dashboardLost() {
  if (quitting) return;
  const p = server, me = { p }, gone = () => lost !== me || server !== p || stopping === p || updating || quitting;
  const say = () => splash("The server isn't answering. The dashboard comes back as soon as it does.", { offerLog: true });
  if (!p || stopping === p || updating || starting === p) return openDashboard();
  if (lost?.p === p) return say();
  lost = me;
  for (let i = 0; !gone(); i++) {
    await sleep(i < 60 ? 1000 : 3000);
    if (gone()) break;
    const up = await serverUp();
    if (gone()) break;
    if (up) { lost = null; showDashboard(); return; }
    if (!i) say();
  }
  if (lost === me) lost = null;
}

// ----------------------------------------------------------------- accounts
// Each Discord account has its own window, sign-in (session partition) and
// connection to the server. "main" uses your real microphone and speakers;
// "listener" accounts get a silent microphone and start with sound off.
// A small file that couldn't be written (a full disk) is tried again every 30 seconds: a
// stop or a channel you unflagged must not be forgotten at the next start.
const unsaved = new Set();
const keepTrying = (save, ok) => {
  const n = unsaved.size; if (ok) unsaved.delete(save); else unsaved.add(save);
  if (unsaved.size !== n) setTimeout(broadcast, 0);            // (the dashboard says so)
  return ok;
};
const UNSAVED = { saveAccounts: 'your accounts', saveChannelFlags: 'the channels you flagged', saveAutoStops: 'where auto-join stopped', saveSettings: 'the app settings' };
const accountsWait = () => accountsHeld && unsaved.has(saveAccounts);      // only opening Earshot again helps, so it isn't one of these
const unsavedNames = () => [...unsaved].filter((save) => save !== saveAccounts || !accountsHeld).map((save) => UNSAVED[save.name]);
// (the settings first: where auto-join stopped waits for "Auto is off" to be saved)
const saveAgain = () => { for (const save of [...unsaved].sort((a, b) => (b === saveSettings) - (a === saveSettings))) try { save(); } catch {} };
setInterval(saveAgain, 30000);
const accountsFile = () => path.join(app.getPath('userData'), 'accounts.json');
let accountsLost = false;          // accounts.json couldn't be read at start (a copy is kept as accounts.json.damaged)
let accountsHeld = false;          // it couldn't be opened at start, and what is in it is needed: nothing is saved until the next start
let accountsCopy = null;           // it couldn't be opened, and this is the copy used instead
let proxiesReady = false;          // every account's proxy is in place: Discord windows may open
let accounts = [];                 // persisted: { id, role, partition, label, userId, muted, directory, directoryAt }
const rt = new Map();              // runtime per account id: { win, ws, wsOpen, capturing, status, statusAt, hint }

function loadAccounts() {
  const got = readJson(accountsFile(), Array.isArray);
  if (got.locked) { if (got.data) accountsCopy = JSON.stringify(got.data); else accountsHeld = true; }
  const seen = new Set();
  let list = (got.data || []).filter((a) => isObject(a) && typeof a.id === 'string' && a.id && typeof a.partition === 'string' && a.partition
    && !seen.has(a.id) && seen.add(a.id));
  if (!list.length) {
    list = [{ id: 'main', role: 'main', partition: 'persist:discord', muted: !!loadSettings().muted }];
    // The list was there but can't be read, so whether this account had a proxy isn't known:
    // keep it offline (Accounts shows its proxy needs attention) instead of on your own address.
    if (got.state === 'damaged' || (got.data || []).length) { list[0].proxyEnc = 'lost'; accountsLost = true; }
  }
  if (!list.some((a) => a.role === 'main')) list[0].role = 'main';
  for (const a of list) {                 // proxy credentials are encrypted at rest when the OS can
    if (!a.proxyEnc) continue;
    try { const v = safeStorage.decryptString(Buffer.from(a.proxyEnc, 'base64')); if (v) { a.proxy = v; delete a.proxyEnc; } }
    catch {}                              // keep it: the account shows a proxy that needs attention
  }
  for (const a of list) {                 // saved sign-in details (email, username, display name, password), encrypted the same way
    if (!a.credsEnc) continue;
    try { const v = JSON.parse(safeStorage.decryptString(Buffer.from(a.credsEnc, 'base64'))); if (v && typeof v === 'object') { a.creds = v; delete a.credsEnc; } }
    catch {}
  }
  return list;
}
// Returns whether it was saved.
function saveAccounts() {
  let ok = false;
  try {
    const enc = (() => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } })();
    const seal = (v) => { try { return safeStorage.encryptString(v).toString('base64'); } catch { return null; } };
    const out = accounts.map(({ proxy, proxyEnc, creds, credsEnc, ...rest }) => {
      const o = { ...rest };
      if (proxy) { const e = enc && seal(proxy); if (e) o.proxyEnc = e; else o.proxy = proxy; } else if (proxyEnc) o.proxyEnc = proxyEnc;
      if (creds && Object.values(creds).some(Boolean)) { const e = enc && seal(JSON.stringify(creds)); if (e) o.credsEnc = e; else o.creds = creds; }
      else if (credsEnc) o.credsEnc = credsEnc;
      return o;
    });
    ok = writeJson(accountsFile(), out, { indent: 1, valid: Array.isArray, join: (saved) => (JSON.stringify(saved) === accountsCopy ? out : (accountsHeld = true, setTimeout(broadcast, 0), null)) });
    if (!ok) console.log('accounts: could not save the list');
  } catch (e) { console.log('accounts: could not save the list:', e && e.message); }
  return keepTrying(saveAccounts, ok);
}
const notSaved = (what) => (accountsHeld ? `${what} Another program was using Earshot's list of accounts when it started. Quit Earshot and open it again, then try once more.` : `${what} Is the disk full?`);
const acct = (id) => accounts.find((a) => a.id === id);
const mainAccount = () => accounts.find((a) => a.role === 'main') || accounts[0];

// Per-channel flags for auto-join, keyed by channel id: { auto, fav }.
//   auto — a free account may automatically join this channel while it is open
//          (someone is in it) and not full (the blue icon).
//   fav  — a favourite; it sorts to the top of the channel list (the yellow star).
let channelFlags = {};
const channelsFile = () => path.join(app.getPath('userData'), 'channels.json');
function loadChannelFlags() {
  channelFlags = {};
  const got = readJson(channelsFile(), isObject);
  if (got.locked) keepTrying(saveChannelFlags, false);          // read again until it opens (the copy could still flag a channel you unflagged)
  else takeFlags(got.data || {});
}
const flagsSet = new Set();        // channels you flagged or unflagged since the start: that counts, not the file
function takeFlags(saved) {
  for (const [id, f] of Object.entries(saved || {})) if (f && (f.auto || f.fav) && !flagsSet.has(id)) channelFlags[id] = { auto: !!f.auto, fav: !!f.fav };
  return channelFlags;
}
function saveChannelFlags() {
  const join = (saved) => { takeFlags(saved); for (const a of accounts) sendWatchList(a); setTimeout(broadcast, 0); return channelFlags; };
  keepTrying(saveChannelFlags, writeJson(channelsFile(), channelFlags, { join }));
}
function setChannelFlag(id, key, on) {
  if (key !== 'auto' && key !== 'fav') return channelFlags;
  if (id.startsWith('guild:') && key !== 'auto') return channelFlags;   // a whole server: auto-join only
  if (!/^(guild:)?\d{15,22}$/.test(id)) return channelFlags;
  const f = channelFlags[id] || { auto: false, fav: false };
  f[key] = !!on; flagsSet.add(id);
  if (!f.auto && !f.fav) delete channelFlags[id]; else channelFlags[id] = f;
  saveChannelFlags();
  for (const a of accounts) sendWatchList(a);   // the hook only reports occupancy for flagged channels
  broadcast();
  return channelFlags;
}
// Where auto-join stopped after an account was taken out of voice (a kick, a
// moderator's disconnect, your own Leave), per account. Kept on disk, so a restart
// or an update doesn't send an account back in; only turning Auto off and on clears it.
const autoStopsFile = () => path.join(app.getPath('userData'), 'autojoin-stops.json');
function loadAutoStops() {
  const got = readJson(autoStopsFile(), isObject);
  for (const a of accounts) R(a.id).autoStop = {};
  if (got.locked) { stopsUnread = true; keepTrying(saveAutoStops, false); console.log("auto-join: the list of where it stopped can't be opened; Auto waits for it"); return; }
  takeStops(got.data || {});
  if (got.state === 'damaged') stopsLost();
}
let stopsUnread = false;           // another program holds the list (its copy could miss a kick): Auto is off until it opens
let stopsGone = false;             // nothing in the list makes sense: it is replaced once "Auto is off" is saved, not before
function stopsLost() {
  stopsGone = true;
  console.log("auto-join: the list of where it stopped can't be read, so Auto is turned off");
  setAppSetting('autoJoin', false);            // else accounts could go back where they were taken out
}
let stopsElsewhere = {};           // of accounts missing from the list because it couldn't be read: they are back at the next start
function takeStops(saved) {
  for (const [id, s] of Object.entries(saved)) {
    if (!isObject(s)) continue;
    const stops = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, isObject(v) ? v : { guildName: '', channelName: '' }]));   // (a stop with its details lost is still a stop)
    if (accounts.some((a) => a.id === id)) R(id).autoStop = { ...stops, ...R(id).autoStop };
    else if (accountsLost || accountsCopy) stopsElsewhere[id] = stops;
  }
}
function allStops() {
  const out = { ...stopsElsewhere };
  for (const a of accounts) { const s = rt.get(a.id)?.autoStop; if (s && Object.keys(s).length) out[a.id] = s; }
  return out;
}
function saveAutoStops() {
  // ("Auto is off" first: with the old stops gone and Auto still on in the file, the next start would go back in)
  if (settingsWaiting && (stopsGone || settingsWaiting.autoJoin === false)) { keepTrying(saveAutoStops, false); return; }
  let read = false, bad = false;
  const ok = writeJson(autoStopsFile(), allStops(), { join: (saved) => {
    if (saved) { takeStops(saved); read = true; } else if (!stopsGone) { bad = true; return null; }
    return allStops();
  } });
  keepTrying(saveAutoStops, ok);
  if (ok) stopsGone = false;
  if (!stopsUnread || !(ok || read || bad)) return;
  stopsUnread = false; setTimeout(broadcast, 0);
  if (!read) stopsLost();                      // (it opened, but there was nothing in it to read)

}
const R = (id) => { if (!rt.has(id)) rt.set(id, { win: null, ws: null, wsOpen: false, capturing: true, status: null, statusAt: 0 }); return rt.get(id); };
const winOf = (id) => { const w = rt.get(id)?.win; return w && !w.isDestroyed() ? w : null; };
const nameOf = (a) => a.label || (a.role === 'main' ? 'Main account' : 'Listener (not signed in)');

function accountOfSender(e) {
  for (const a of accounts) {
    const w = winOf(a.id);
    if (w && e.sender === w.webContents && e.senderFrame === w.webContents.mainFrame && isDiscordUrl(e.senderFrame.url)) return a;
  }
  return null;
}

function accountOfWebContents(wc) {
  if (!wc) return null;
  for (const a of accounts) {
    const w = winOf(a.id);
    if (w && w.webContents === wc) return a;
  }
  return null;
}

function connect(a) {
  const r = R(a.id);
  if (quitting || r.ws || !winOf(a.id)) return;
  let sock;
  try { sock = new WebSocket(`ws://127.0.0.1:${PORT}`); } catch { setTimeout(() => connect(a), 2000); return; }
  r.ws = sock;
  // (a new connection starts out transcribing on the server's side too; it says so when this one should stand by)
  sock.onopen = () => { r.wsOpen = true; r.capturing = true; hello(a); broadcast(); };
  sock.onclose = () => {
    if (r.ws === sock) { r.ws = null; r.wsOpen = false; if (!quitting) broadcast(); }
    if (!quitting && winOf(a.id) && acct(a.id)) setTimeout(() => connect(a), 2000);
  };
  sock.onerror = () => {};
  sock.onmessage = (m) => {
    try { const msg = JSON.parse(m.data); if (msg.type === 'capture') { r.capturing = !!msg.on; broadcast(); } } catch {}
  };
}
const sendTo = (a, obj) => { const r = rt.get(a.id); if (r?.wsOpen && r.ws?.readyState === 1) try { r.ws.send(JSON.stringify(obj)); } catch {} };
const hello = (a) => sendTo(a, { type: 'hello', account: a.id, role: a.role, userId: a.userId || null, label: a.label || null });

function broadcast() {
  for (const a of accounts) {
    const r = rt.get(a.id), w = winOf(a.id);
    if (w) w.webContents.send('ct:status', !!(r?.wsOpen && !paused && r.capturing !== false));
  }
  if (dash && !dash.isDestroyed()) dash.webContents.send('ct:app-state', appState());
  updateTray();
}
// In a voice call right now, as its page last said.
const inCallOf = (s) => !!s && (!!connectedChannelId(s) || !!(s.pcs && s.tracks));
// The page has loaded far enough to know who is signed in, and says nobody is.
const signedOut = (s) => !!s && s.me === null && s.storeDiag?.result === 'ok';
function accountSummary(a) {
  const r = rt.get(a.id) || {}, s = r.status || {}, fresh = Date.now() - (r.statusAt || 0) < 15000;
  const self = fresh ? s.me?.self : null;
  const px = a.proxyEnc ? { ok: false } : parseProxy(a.proxy);
  return { id: a.id, role: a.role, label: nameOf(a), signedIn: !!a.userId && !(fresh && signedOut(s)), userId: a.userId || null,
    open: !!winOf(a.id), visible: !!winOf(a.id)?.isVisible(), connected: !!r.wsOpen, muted: !!a.muted,
    inCall: fresh && inCallOf(s), channel: fresh ? s.channel || null : null, capturing: r.capturing !== false,
    deafened: !!(self && (self.deaf || self.selfDeaf)), hint: r.hint || null,
    autoStopped: Object.values(r.autoStop || {}),
    guilds: (a.directory || []).length,
    proxy: px.ok && (px.proxy || px.pac) ? redactProxy(a.proxy) : '',
    proxyMode: !px.ok ? 'invalid' : px.proxy ? 'proxy' : px.pac ? 'pac' : px.direct ? 'direct' : 'system',
    hasDetails: !!(a.creds || a.credsEnc) };
}
const appState = () => {
  const m = mainAccount();
  return { discordOpen: !!winOf(m.id)?.isVisible(), paused, muted: !!m.muted, autoJoin: appSettings().autoJoin,
    connected: accounts.some((a) => rt.get(a.id)?.wsOpen), accounts: accounts.map(accountSummary), unsaved: unsavedNames(), reopen: accountsWait(), stayed };
};

// App settings that persist (userData/settings.json).
const APP_DEFAULTS = { openAtLogin: false, showCallWindowOnStart: true, autoJoin: false };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settingsWaiting = null;            // what you changed, but the disk refused: used as it is, and saved again later
let settingsSeen = null;               // as last read: used while another program holds the file
let settingsUnread = true;             // not read at all yet: whether Auto is on isn't known
function loadSettings() {
  const got = readJson(settingsFile(), isObject);
  if (!got.locked) settingsSeen = got.data || {};
  settingsUnread = !settingsSeen;
  // (at the start there is only the copy, and that can be from before you turned Auto off)
  return { ...(got.locked ? settingsSeen || { ...got.data, autoJoin: false } : settingsSeen), ...settingsWaiting };
}
function saveSettings() {
  let s = loadSettings();
  const ok = writeJson(settingsFile(), s, { join: (saved) => (s = { ...(saved || settingsSeen), ...settingsWaiting }) });
  if (ok) { settingsSeen = s; settingsWaiting = null; settingsUnread = false; }
  return keepTrying(saveSettings, ok);
}
function appSettings() { const s = loadSettings(); return Object.fromEntries(Object.entries(APP_DEFAULTS).map(([k, v]) => [k, k === 'autoJoin' && stopsUnread ? false : k in s ? !!s[k] : v])); }
function setAppSetting(key, value) {
  if (!(key in APP_DEFAULTS)) return appSettings();
  settingsWaiting = { ...settingsWaiting, [key]: !!value }; saveSettings();
  if (key === 'autoJoin') { for (const r of rt.values()) { r.autoStop = {}; r.lastIn = null; r.noShow = []; } saveAutoStops(); setTimeout(broadcast, 0); }
  if (key === 'openAtLogin' && !TEST) {
    // Windows runs the app as electron.exe <app folder>; the Mac bundle starts itself.
    app.setLoginItemSettings(IS_WIN ? { openAtLogin: !!value, path: process.execPath, args: [__dirname] } : { openAtLogin: !!value });
  }
  return appSettings();
}

// An account is in a call while Auto waits for a file that is held: a kick now couldn't be told from
// before, so Auto doesn't go on by itself afterwards. You turn it on again.
function inVoiceWhileWaiting() {
  if (!stopsUnread && !settingsUnread || settingsWaiting?.autoJoin === false) return;
  const on = loadSettings().autoJoin;
  // (on while the settings are held: you just turned it on yourself)
  if ((settingsUnread && !on) || (stopsUnread && on)) { console.log('auto-join: an account is in a call while Earshot\'s files are held, so Auto is turned off'); setAppSetting('autoJoin', false); }
}

// Sound on/off for you, per account. The hook reads each person's audio before
// it reaches the speakers, so a muted account is still transcribed.
function setMuted(on, id = mainAccount().id) {
  const a = acct(id); if (!a) return;
  a.muted = !!on; saveAccounts();
  winOf(a.id)?.webContents.setAudioMuted(a.muted);
  broadcast(); buildMenu();
}

// Names learned in earlier calls (kept by the app between sessions).
const namesFile = () => path.join(app.getPath('userData'), 'names.json');
const loadNames = () => readJson(namesFile(), isObject).data || {};

const fromDash = (e) => dash && !dash.isDestroyed() && e.sender === dash.webContents &&
  e.senderFrame === dash.webContents.mainFrame && isDashUrl(e.senderFrame.url);

// Every account's microphone is silent (below), so Discord's Krisp noise cancellation and Krisp voice
// detection would only ever filter silence, at ~5-9% of a core per window. Turn both off in the
// account's stored voice settings before Discord reads them (local to Earshot's copy of the account;
// nothing is synced). Discord removes window.localStorage later, so this runs first. A brand-new account
// has no stored settings yet: Krisp goes off from its second page load (after Discord saves them).
const KRISP_OFF = `try {
  const s = JSON.parse(localStorage.getItem('MediaEngineStore') || 'null'); let ch = false;
  if (s && typeof s === 'object') for (const k of ['default', 'stream']) {
    const c = s[k]; if (!c || typeof c !== 'object') continue;
    if (c.noiseCancellation !== false) { c.noiseCancellation = false; ch = true; }
    if (c.modeOptions && typeof c.modeOptions === 'object' && c.modeOptions.vadUseKrisp !== false) { c.modeOptions.vadUseKrisp = false; ch = true; }
  }
  if (ch) localStorage.setItem('MediaEngineStore', JSON.stringify(s));
} catch (e) {}`;
// Listener accounts: replace the page's camera/microphone access with a silent
// microphone, before Discord's own code runs. The real devices are never opened
// (their session also refuses media permission, so a bypass fails closed).
const LISTENER_PRELUDE = `(() => { ${KRISP_OFF} try {
  const deny = () => Promise.reject(new DOMException('Listener accounts have no camera or microphone', 'NotAllowedError'));
  let ctx; const silent = () => { const C = window.AudioContext || window.webkitAudioContext; if (!ctx) { try { ctx = new C({ sinkId: { type: 'none' } }); } catch { ctx = new C(); } } return ctx.createMediaStreamDestination().stream; };   // one context, reused; it plays nowhere (no output device to keep running)
  const md = MediaDevices.prototype;
  md.getUserMedia = function (c) { return c && c.audio ? Promise.resolve(silent()) : deny(); };
  md.getDisplayMedia = function () { return deny(); };
  window.__ctListener = true;
} catch (e) {} })();`;
// No account ever gets your microphone: Discord gets a silent one instead of the
// real one, before its own code runs, so nothing you say can reach a call even
// if Discord shows you unmuted. Camera and screen sharing still work on your own
// account. (Every session also refuses real-microphone requests, so a bypass fails closed.)
const MIC_OFF_PRELUDE = `(() => { ${KRISP_OFF} try {
  let ctx; const silent = () => { const C = window.AudioContext || window.webkitAudioContext; if (!ctx) { try { ctx = new C({ sinkId: { type: 'none' } }); } catch { ctx = new C(); } } return ctx.createMediaStreamDestination().stream; };   // one context, reused; it plays nowhere (no output device to keep running)
  const md = MediaDevices.prototype, real = md.getUserMedia;
  // Chromium's old way to capture the screen: Discord on the web doesn't use it, and it would
  // take whatever the page names instead of what you pick.
  const grabs = (c) => { try { return /chromeMediaSource/.test(JSON.stringify(c)); } catch { return true; } };
  md.getUserMedia = function (c) {
    if (grabs(c)) return Promise.reject(new DOMException('Use getDisplayMedia to share a screen', 'NotAllowedError'));
    if (!c || !c.audio) return real.call(this, c);
    if (!c.video) return Promise.resolve(silent());
    return real.call(this, { video: c.video }).then((v) => { const s = silent(); v.getVideoTracks().forEach((t) => s.addTrack(t)); return s; });
  };
  // the older name for the same thing goes the same way
  if (typeof Navigator === 'function' && Navigator.prototype.webkitGetUserMedia) Navigator.prototype.webkitGetUserMedia = function (c, yes, no) { this.mediaDevices.getUserMedia(c).then(yes, no); };
  window.__ctMicOff = true;
} catch (e) {} })();`;
let hookSource = '';
ipcMain.on('ct:hook-source', (e) => {
  const a = accountOfSender(e);
  if (!a) { e.returnValue = {}; return; }
  hookSource ||= fs.readFileSync(path.join(__dirname, 'page-hook.js'), 'utf8');
  const prelude = a.role === 'listener' ? LISTENER_PRELUDE : MIC_OFF_PRELUDE;
  e.returnValue = { role: a.role, src: (prelude ? prelude + '\n' : '') + hookSource };
});
ipcMain.on('ct:hello', (e) => {
  const a = accountOfSender(e); if (!a) return;
  const r = R(a.id);
  e.sender.send('ct:status', !!(r.wsOpen && !paused && r.capturing !== false));
  e.sender.send('ct:names-init', loadNames());
  setTimeout(() => winOf(a.id)?.webContents.send('ct:want-directory'), 8000);
});
ipcMain.on('ct:audio', (e, m) => {
  const a = accountOfSender(e);
  if (!a || paused || !(m?.pcm instanceof ArrayBuffer || ArrayBuffer.isView(m?.pcm)) || R(a.id).capturing === false) return;
  if (m.pcm.byteLength > 512 * 1024) return;
  const pcm = m.pcm instanceof ArrayBuffer ? Buffer.from(m.pcm) : Buffer.from(m.pcm.buffer, m.pcm.byteOffset, m.pcm.byteLength);
  if ((R(a.id).ws?.bufferedAmount || 0) > 32 * 1024 * 1024) return;    // the server stopped reading: don't pile audio up in memory
  sendTo(a, { type: 'track-audio', user: String(m.user), name: m.name ?? null, ch: m.ch ?? null, t: m.t, pcm: pcm.toString('base64') });
});
ipcMain.on('ct:hook-status', (e, s) => {
  const a = accountOfSender(e); if (!a || !s || typeof s !== 'object') return;
  const r = R(a.id);
  const wasIn = inCallOf(r.status);
  if (s.occ && !Array.isArray(s.occ)) s = { ...s, occ: undefined };
  r.status = s; r.statusAt = Date.now();
  // Where it was last seen in voice, noted on every report (auto-join's own check runs less
  // often, and not while paused): a kick right after joining must still read as one.
  const here = s.me ? connectedChannelId(s) : null;
  if (here) {
    inVoiceWhileWaiting();
    const gid = guildOf(a.directory || [], here)?.guildId || (s.channel?.id === here ? s.channel.guild : null) || (r.lastIn?.channelId === here ? r.lastIn.guildId : null) || null;
    // Taken out of one channel and in another before auto-join's next check: the first still counts.
    if (r.lastIn?.outAt && r.lastIn.channelId !== here) noteKick(a);
    r.lastIn = { channelId: here, guildId: gid, at: r.statusAt };
  } else if (s.me && r.lastIn && !r.lastIn.outAt && (r.pageAt || 0) <= r.lastIn.at) {
    // Out of voice, said by the same page that was in it: a reload before auto-join's next check must not make this look like the reload's doing.
    r.lastIn.outAt = r.statusAt;
    if ((r.navAt || 0) > (r.pageAt || 0)) console.log(`auto-join: ${nameOf(a)} was out of voice while its page was being replaced; counted as taken out`);
  }
  const me = s.me;
  // Signed in but no server list: the page was read while signed out (the list is
  // otherwise only re-read every 10 minutes). Ask again, at most every 30 seconds.
  if (me?.id && !(a.directory || []).length && Date.now() - (r.dirAskedAt || 0) > 30000) {
    r.dirAskedAt = Date.now(); winOf(a.id)?.webContents.send('ct:want-directory');
  }
  if (me?.id && (me.id !== a.userId || (me.name && me.name !== a.label))) {
    a.userId = me.id; a.label = me.name || a.label; saveAccounts(); hello(a); buildMenu(); broadcast();
    if (!r.hint) winOf(a.id)?.setTitle(`Discord · ${nameOf(a)}${a.role === 'listener' ? ' (listener)' : ''}`);
  }
  const inCall = inCallOf(s);
  if (inCall && r.hint) { r.hint = null; clearJoinHint(a); }
  const deaf = !!(me?.self && (me.self.deaf || me.self.selfDeaf));
  if (inCall !== wasIn || deaf !== !!r.deaf) { r.deaf = deaf; broadcast(); }
  sendTo(a, { type: 'hook-status', s: { ...s, client: 'app', account: a.id, role: a.role }, paused });
});
ipcMain.on('ct:directory', (e, dir) => {
  const a = accountOfSender(e); if (!a || !Array.isArray(dir)) return;
  const okId = (x) => /^\d{15,22}$/.test(String(x || ''));
  a.directory = dir.filter((g) => isObject(g) && okId(g.id)).slice(0, 200).map((g) => ({ id: String(g.id), name: String(g.name || '').slice(0, 120),
    channels: (Array.isArray(g.channels) ? g.channels : []).filter((c) => isObject(c) && okId(c.id)).slice(0, 100).map((c) => ({ id: String(c.id), name: String(c.name || '').slice(0, 120) })) }));
  a.directoryAt = Date.now(); saveAccounts();
});
ipcMain.on('ct:names', (e, names) => {
  if (!accountOfSender(e) || !isObject(names)) return;
  const good = Object.entries(names).filter(([id, n]) => /^\d{15,22}$/.test(id) && typeof n === 'string' && n).slice(0, 5000).map(([id, n]) => [id, n.slice(0, 100)]);
  if (good.length) writeJson(namesFile(), { ...loadNames(), ...Object.fromEntries(good) });
});
setInterval(() => { for (const a of accounts) winOf(a.id)?.webContents.send('ct:want-directory'); }, 10 * 60000);
setInterval(autoJoinTick, AUTOJOIN_TICK);

// ----------------------------------------------------------------- dashboard bridge
ipcMain.on('ct:server', (e, action) => {
  if (!fromDash(e)) return;
  ({ start: startServer, stop: stopServer, restart: restartServer, log: openLog, 'try-update': retryUpdate, 'build-log': () => shell.openPath(buildLog()) })[action]?.();
});
ipcMain.handle('ct:save', async (e, name, content) => {
  if (!fromDash(e)) return false;
  const { canceled, filePath } = await dialog.showSaveDialog(dash, { defaultPath: path.join(app.getPath('downloads'), path.basename(name)) });
  if (canceled || !filePath) return false;
  // Written next to it first: a full disk must not leave half of it, or cut short the file it replaces.
  const part = `${filePath}.${process.pid}.part`;
  try { fs.writeFileSync(part, content, 'utf8'); fs.renameSync(part, filePath); return true; }
  catch (e) {
    console.log('save: failed:', e && e.code);
    try { fs.rmSync(part, { force: true }); } catch {}
    return { failed: true };
  }
});
ipcMain.on('ct:relaunch', (e, opts) => { if (fromDash(e)) relaunchAfterUpdate(opts || {}); });
ipcMain.on('ct:open-discord', (e, id) => { if (fromDash(e)) showDiscord(typeof id === 'string' ? id : undefined); });
ipcMain.on('ct:pause', (e, on) => { if (fromDash(e)) setPaused(!!on); });
ipcMain.on('ct:mute', (e, on, id) => { if (fromDash(e)) setMuted(!!on, typeof id === 'string' ? id : undefined); });
ipcMain.handle('ct:accounts', (e) => {
  if (!fromDash(e)) return null;
  // Every server/voice channel your accounts can see, with which accounts are in that server.
  const guilds = new Map();
  for (const a of accounts) for (const g of a.directory || []) {
    const cur = guilds.get(g.id) || { id: g.id, name: g.name, channels: new Map(), accounts: [] };
    cur.accounts.push(a.id);
    for (const c of g.channels) cur.channels.set(c.id, c);
    guilds.set(g.id, cur);
  }
  return { accounts: accounts.map(accountSummary),
    guilds: [...guilds.values()].map((g) => ({ ...g, channels: [...g.channels.values()] })).sort((x, y) => x.name.localeCompare(y.name)) };
});
ipcMain.on('ct:open-plugins', (e) => { if (fromDash(e)) { const d = path.join(ROOT, 'plugins'); fs.mkdirSync(d, { recursive: true }); shell.openPath(d); } });
ipcMain.handle('ct:app-settings', (e) => (fromDash(e) ? appSettings() : null));
ipcMain.handle('ct:set-app-setting', (e, key, value) => (fromDash(e) ? setAppSetting(String(key), !!value) : null));
ipcMain.handle('ct:transcribe', (e, guildId, channelId) => (fromDash(e) ? transcribeChannel(String(guildId), String(channelId)) : null));
ipcMain.handle('ct:add-account', (e, mode, proxy, creds) => (fromDash(e) ? addAccount(mode === 'create' ? 'create' : 'signin', proxy, creds) : null));
ipcMain.handle('ct:account-details', (e, id) => (fromDash(e) ? accountDetails(String(id)) : null));
ipcMain.handle('ct:set-account-details', (e, id, c) => (fromDash(e) ? setAccountDetails(String(id), c) : null));
ipcMain.handle('ct:webshare', (e) => (fromDash(e) ? { hasKey: !!webshareKey() } : null));
ipcMain.handle('ct:webshare-key', (e, key) => (fromDash(e) ? setWebshareKey(String(key == null ? '' : key)) : null));
ipcMain.handle('ct:webshare-list', (e, fresh) => (fromDash(e) ? webshareList(!!fresh) : null));
ipcMain.handle('ct:webshare-use', (e, id, proxyId) => (fromDash(e) ? useWebshare(String(id), String(proxyId)) : null));
ipcMain.handle('ct:remove-account', (e, id) => (fromDash(e) ? removeAccount(String(id)) : null));
ipcMain.handle('ct:set-role', (e, id, role) => (fromDash(e) ? setRole(String(id), role === 'main' ? 'main' : 'listener') : null));
ipcMain.handle('ct:set-proxy', (e, id, value) => (fromDash(e) ? setAccountProxy(String(id), String(value == null ? '' : value)) : null));
ipcMain.handle('ct:channel-flags', (e) => (fromDash(e) ? channelFlags : null));
ipcMain.handle('ct:set-channel-flag', (e, id, key, on) => (fromDash(e) ? setChannelFlag(String(id), String(key), !!on) : null));

function setPaused(on) { paused = on; broadcast(); buildMenu(); }
// Nothing is transcribed "until you resume", and a restart for an update isn't you resuming: it is noted for
// the next start. (Opened again after you quit it, Earshot transcribes.)
const keepPause = (on) => { settingsWaiting = { ...settingsWaiting, stayPaused: on }; saveSettings(); };
function stillPaused() { if (loadSettings().stayPaused) { paused = true; keepPause(false); } }

// ----------------------------------------------------------------- windows
const SPLASH = ({ text, spin, error, offerStart, offerLog, offerUpdate }) => `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>
html,body{margin:0;height:100%;overflow:hidden}
body{display:grid;place-items:center;font:14px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif;background:${BG.light};color:#52514e}
@media (prefers-color-scheme:dark){body{background:${BG.dark};color:#c3c2b7}}
.t{max-width:52ch;padding:0 24px;text-wrap:balance}
.s{width:22px;height:22px;border-radius:50%;border:2px solid #3987e544;border-top-color:#3987e5;animation:r 1s linear infinite;margin:0 auto 16px}
@keyframes r{to{transform:rotate(360deg)}} .e{color:#c93534} @media (prefers-color-scheme:dark){.e{color:#e66767}} @media (prefers-reduced-motion:reduce){.s{animation-duration:4s}}
button{margin:16px 4px 0;font:inherit;font-size:12.5px;min-height:30px;padding:5px 12px;border-radius:5px;border:1px solid #8886;background:none;color:inherit;cursor:pointer}
button.p{background:#2672cf;border-color:#2672cf;color:#fff} button:focus-visible{outline:2px solid #3987e5;outline-offset:2px}
</style></head><body><div style="text-align:center">${spin ? '<div class="s"></div>' : ''}<div class="t${error ? ' e' : ''}" role="status">${text}</div>
${offerUpdate ? '<button class="p" onclick="ctApp.server(\'try-update\')">Try the update again</button>' : ''}${offerStart ? `<button${offerUpdate ? '' : ' class="p"'} onclick="ctApp.server('start')">Start server</button>` : ''}${offerLog ? `<button onclick="ctApp.server('${offerLog === 'build' ? 'build-log' : 'log'}')">Open the log</button>` : ''}</div></body></html>`;

function splash(text, { error = false, offerStart = false, offerLog = false, offerUpdate = false } = {}) {
  if (quitting || !dash || dash.isDestroyed()) return;      // (nothing changes any more in a window that is closing)
  const html = SPLASH({ text, error, offerStart, offerLog, offerUpdate, spin: !error && !offerStart });
  dash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
}
function showDashboard() { if (!quitting && dash && !dash.isDestroyed()) dash.loadURL(BASE).catch(() => {}); }

// Every window comes up through here: one that finishes loading while Earshot quits must not pop up again.
function reveal(w, how = 'show') { if (!quitting && w && !w.isDestroyed()) w[how](); }

function windowBg() { return require('electron').nativeTheme.shouldUseDarkColors ? BG.dark : BG.light; }
const icon = () => (IS_WIN && fs.existsSync(ICON_ICO) ? ICON_ICO : fs.existsSync(ICON_PNG) ? ICON_PNG : undefined);

function createDashboard() {
  const w = dash = new BrowserWindow({
    width: 1320, height: 860, minWidth: 760, minHeight: 540, title: 'Earshot', show: false,   // the dashboard adapts down to this
    backgroundColor: windowBg(), icon: icon(), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'dashboard-preload.js'), contextIsolation: true, sandbox: true, backgroundThrottling: true },
  });
  w.once('ready-to-show', () => reveal(w));
  w.webContents.on('did-finish-load', () => w.webContents.send('ct:app-state', appState()));
  w.on('close', (e) => { if (!quitting) { e.preventDefault(); w.hide(); } });   // keeps transcribing
  dash.webContents.on('will-navigate', (e, url) => { if (!isDashUrl(url)) { e.preventDefault(); openExternal(url); } });
  dash.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  dash.webContents.on('did-fail-load', (_e, code, _d, url, isMain) => {
    if (!isMain || code === -3 || !url.startsWith(BASE)) return;      // -3: aborted by our own navigation
    if (quitting) return;
    if (updating || (launching && launching === startGen)) openDashboard();
    else if (!server) splash(stoppedByUser ? 'The server is stopped. Nothing is being transcribed.' : 'Server not running.', { offerStart: true, error: !stoppedByUser });
    else dashboardLost();
  });
  dash.webContents.on('did-navigate', (_e, url) => { if (url.startsWith(BASE)) lost = null; });       // (an error page doesn't count: that is did-fail-load)
  // The dashboard's page crashed (out of memory, say): bring it back, waiting longer each time.
  let crashes = [];
  dash.webContents.on('render-process-gone', (_e, det) => {
    if (quitting || det?.reason === 'clean-exit') return;
    const t = Date.now(); crashes = crashes.filter((x) => t - x < 600000).concat(t);
    setTimeout(() => {
      if (quitting || !dash || dash.isDestroyed()) return;
      openDashboard();
    }, Math.min(1000 * 2 ** (crashes.length - 1), 60000));
  });
  splash('Starting…');
}

function chromeUserAgent() {
  // Look like plain Chrome (Discord shows an "unsupported browser" notice otherwise).
  return app.userAgentFallback.split(' ').filter((t) => !/^(Electron|CallTranscriber|call-transcriber)\//i.test(t)).join(' ');
}

// ----------------------------------------------------------------- proxy
// Each account's Discord window has its own session, so a proxy set here
// applies to that account only (sign-in, pages, API, gateway). Chromium's
// proxy rules cannot carry credentials, so app.on('login') answers the
// proxy's challenge with the credentials from the same account.
const relays = new Map();          // account id -> its SOCKS5 relay
const pendingRelays = new Map();   // account id -> relay activating during setProxy
const useRelay = (id, relay) => { relays.get(id)?.close(); if (relay) relays.set(id, relay); else relays.delete(id); };
const proxyApplied = new Set();    // partitions we changed (so clearing one goes back to the system)
// Offline: everything goes to a proxy that isn't there (addresses on this computer too, which skip a proxy otherwise).
const BLOCKED = { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:9', proxyBypassRules: '<-loopback>' };
async function applyProxy(a) {
  const existed = !!acct(a.id);
  const p = a.proxyEnc ? { ok: false, error: 'The saved proxy could not be unlocked.' } : parseProxy(a.proxy);
  if (!p.ok) {
    // This account was set to use a proxy we can't use now (it couldn't be unlocked,
    // or it no longer reads right): block its network rather than let its Discord
    // window go out on your own address. Setting a new proxy for it lifts this.
    if (a.proxyEnc || a.proxy) {
      try { const ses = session.fromPartition(a.partition); await ses.setProxy(BLOCKED); proxyApplied.add(a.partition); } catch {}
    }
    return p;
  }
  // Accounts that never had a proxy keep Electron's own default (the system
  // network, or a command-line --proxy-server), so we don't override it.
  if (!p.proxy && !p.direct && !p.pac && !proxyApplied.has(a.partition)) return { ok: true, direct: false };
  const ses = session.fromPartition(a.partition);
  let relay = null;
  try {
    if (needsRelay(p.proxy)) relay = await startRelay(p.proxy);      // Chromium can't sign in to SOCKS5: see socks-relay.js
    if (quitting || (existed && !acct(a.id))) { relay?.close(); return { ok: false, error: quitting ? 'Earshot is quitting.' : 'That account no longer exists.' }; }
    if (relay) pendingRelays.set(a.id, relay);
    await ses.setProxy(relay ? { mode: 'fixed_servers', proxyRules: `http://${relay.host}:${relay.port}` } : p.config);
    if (relay && pendingRelays.get(a.id) === relay) pendingRelays.delete(a.id);
    if (quitting || (existed && !acct(a.id))) { relay?.close(); return { ok: false, error: quitting ? 'Earshot is quitting.' : 'That account no longer exists.' }; }
    proxyApplied.add(a.partition);
    useRelay(a.id, relay);
    // The browser keeps the login it last gave a proxy address. Webshare's proxies share one
    // address, so without this a new pick would go on with the old login (and exit).
    try { await ses.clearAuthCache(); } catch {}
    try { await ses.closeAllConnections(); } catch {}   // don't reuse sockets from the old proxy
    return { ok: true, proxy: p.proxy || null, direct: !!p.direct };
  } catch {
    if (relay && pendingRelays.get(a.id) === relay) pendingRelays.delete(a.id);
    relay?.close();
    if (p.proxy || p.pac) try { await ses.setProxy(BLOCKED); proxyApplied.add(a.partition); } catch {}   // offline, not your own address
    return { ok: false, error: 'Chromium could not use that proxy.' };
  }
}

// One change at a time per account: two at once could leave it on the first one's proxy while showing the second.
const proxyTurn = new Map();
function setAccountProxy(id, value) {
  const run = (proxyTurn.get(id) || Promise.resolve()).then(() => changeProxy(id, value));
  proxyTurn.set(id, run.catch(() => {}));
  return run;
}
async function changeProxy(id, value) {
  const a = acct(id); if (!a) return { error: 'That account no longer exists.' };
  const raw = String(value == null ? '' : value).trim();
  const p = parseProxy(raw);
  if (!p.ok) return { error: p.error };
  const before = a.proxy, beforeEnc = a.proxyEnc;
  if (raw) { a.proxy = raw; delete a.proxyEnc; } else { delete a.proxy; delete a.proxyEnc; }
  const putBack = () => {             // keep the old, working setting
    if (before) a.proxy = before; else delete a.proxy;
    if (beforeEnc) a.proxyEnc = beforeEnc; else delete a.proxyEnc;
    saveAccounts();
  };
  // Not saved: after a restart the account would load without it, on your own address.
  if (!saveAccounts()) { putBack(); return { error: notSaved('Couldn\'t save the proxy, so nothing was changed.') }; }
  const r = await applyProxy(a);
  if (!r.ok) {
    if ((typeof quitting !== 'undefined' && quitting) || !acct(id)) return { error: r.error };
    putBack();
    await applyProxy(a);
    return { error: r.error };
  }
  const w = winOf(id);
  if (w) w.webContents.reload();      // every new connection uses the new proxy
  broadcast(); buildMenu();
  return { ok: true, account: accountSummary(a) };
}

// ----------------------------------------------------------------- Webshare
// Your Webshare API key (encrypted at rest when the OS can) lists your proxies
// to pick one for an account. The key and the proxies' passwords stay here;
// the dashboard gets addresses, places and which account uses each.
const webshareFile = () => path.join(app.getPath('userData'), 'webshare.json');
function webshareKey() {
  try {
    const d = readJson(webshareFile(), isObject).data || {};
    if (d.keyEnc) return safeStorage.decryptString(Buffer.from(d.keyEnc, 'base64'));
    return d.key || '';
  } catch { return ''; }
}
let webshareCache = null;                 // { at, key, list }: five minutes, so picking doesn't hit the API each time
async function setWebshareKey(key) {
  key = key.trim();
  webshareCache = null;
  if (!key) { for (const f of [webshareFile(), webshareFile() + '.bak']) try { fs.unlinkSync(f); } catch {} try { readJson(webshareFile(), isObject); } catch {} return { ok: true, hasKey: false }; }
  if (!/^[A-Za-z0-9_.-]{8,200}$/.test(key)) return { error: 'That doesn\'t look like a Webshare API key. Copy it from Webshare\'s API keys page.' };
  let list;
  try { list = await webshare.listProxies(key, webshareFetch); }      // check it works before saving it
  catch (err) { return { error: err.message || 'Couldn\'t check that key with Webshare.' }; }
  let data = { key };
  try { if (safeStorage.isEncryptionAvailable()) data = { keyEnc: safeStorage.encryptString(key).toString('base64') }; } catch {}
  if (!writeJson(webshareFile(), data, { join: () => data })) return { error: 'Couldn\'t save the key.' };
  webshareCache = { at: Date.now(), key, list };
  return { ok: true, hasKey: true, count: list.length };
}
const webshareFetch = (url, opts) => (require('electron').net?.fetch || fetch)(url, opts);
async function webshareAll(fresh) {
  const key = webshareKey();
  if (!key) return { needKey: true };
  if (!fresh && webshareCache && webshareCache.key === key && Date.now() - webshareCache.at < 300000) return { list: webshareCache.list };
  try {
    const list = await webshare.listProxies(key, webshareFetch);
    webshareCache = { at: Date.now(), key, list };
    return { list };
  } catch (err) { return { error: err.message || 'Couldn\'t list your Webshare proxies.' }; }
}
// which of your accounts already use a proxy (same host, port and username)
function proxyUsers(p) {
  return accounts.filter((a) => {
    const q = !a.proxyEnc && parseProxy(a.proxy);
    return q && q.ok && q.proxy && q.proxy.host === p.host.toLowerCase() && q.proxy.port === p.port && (q.proxy.username || '') === p.username;
  }).map((a) => ({ id: a.id, label: nameOf(a) }));
}
async function webshareList(fresh) {
  const r = await webshareAll(fresh);
  if (!r.list) return r;
  return { proxies: r.list.map((p) => ({ ...webshare.publicView(p), usedBy: proxyUsers(p) })) };
}
async function websharePick(proxyId) {
  const r = await webshareAll(false);
  if (!r.list) return { error: r.error || 'Add your Webshare API key first.' };
  let p = r.list.find((x) => x.id === proxyId);
  if (!p) { const r2 = await webshareAll(true); p = r2.list?.find((x) => x.id === proxyId); }   // the list may have changed
  return p ? { proxy: p } : { error: 'That proxy is no longer on your Webshare account. Refresh the list.' };
}
async function useWebshare(id, proxyId) {
  const p = await websharePick(proxyId);
  if (p.error) return { error: p.error };
  return setAccountProxy(id, webshare.proxyString(p.proxy));
}

// The credentials Chromium asks for when a proxy wants a username and
// password. Matched to the account by its window, or failing that by the
// proxy host and port (some requests start outside the page).
function proxyDetailsFor(wc, authInfo) {
  if (!authInfo || !authInfo.isProxy) return null;
  const owner = accountOfWebContents(wc);
  // One of our own SOCKS5 relays (active or activating): its login, and only for the account it belongs to.
  for (const map of [relays, pendingRelays]) {
    for (const [id, y] of map) if (authInfo.host === y.host && Number(authInfo.port) === y.port) return !owner || owner.id === id ? { username: y.username, password: y.password } : null;
  }
  return pickProxyLogin(accounts, owner, authInfo.host, authInfo.port);
}

function setupDiscordSession(a) {
  const ses = session.fromPartition(a.partition);
  if (ses.__ctReady) return ses;
  ses.__ctReady = true;
  ses.setUserAgent(chromeUserAgent());
  const listener = () => acct(a.id)?.role === 'listener';
  const allowed = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'clipboard-read', 'fullscreen', 'speaker-selection', 'display-capture']);
  // No account gets the real microphone; listener accounts get no camera either.
  const input = (types) => types.some((t) => t === 'audio' || t === 'video');
  const ok = (perm, url, types = []) => allowed.has(perm) && isDiscordUrl(url || '')
    && !(listener() && (perm === 'display-capture' || (perm === 'media' && input(types))))
    && !(perm === 'media' && types.includes('audio'));                   // never the microphone
  const log = TEST && process.env.CT_PERMLOG ? (...x) => console.log('PERM', a.role, ...x) : () => {};
  // Screen sharing asks here first, both the normal way (getDisplayMedia) and Chromium's old one
  // (getUserMedia with chromeMediaSource: "desktop"), and the two look the same. The old one never
  // reaches the handler below, so saying yes at once would give the page your screen without asking.
  // So the picker opens here, and what you pick is kept for the handler below, once.
  let picked = null;
  ses.setPermissionRequestHandler(async (_wc, perm, cb, details) => {
    let r = ok(perm, details.requestingUrl, details.mediaTypes || []);
    if (r && perm === 'display-capture') {
      picked = null;
      const src = await Promise.resolve().then(() => pickShareSource(a)).catch(() => null);
      if (src) { const p = picked = { src }; setTimeout(() => { if (picked === p) picked = null; }, 5000); }
      r = !!src;
    }
    log('request', perm, JSON.stringify(details.mediaTypes || []), r); cb(r);
  });
  // Checks only report state (and Chromium also checks before playing audio on a machine
  // without speakers), so they stay allowed; actual camera/microphone requests are refused.
  ses.setPermissionCheckHandler((_wc, perm, origin, details) => { const r = allowed.has(perm) && isDiscordUrl(origin || ''); log('check', perm, details?.mediaType, r); return r; });
  // Screen share ("Share Your Screen" / Go Live): our own picker, which also
  // offers the transcriber itself — a clean compact view of this account's call.
  ses.setDisplayMediaRequestHandler((_req, cb) => {
    const p = picked; picked = null;
    try { cb(listener() || !p ? {} : p.src); } catch { try { cb({}); } catch {} }
  });
  return ses;
}

// ----------------------------------------------------------------- screen share
const shareWins = new Map();     // channel id ('' = whatever is live) -> window
let picker = null, pickerSources = new Map(), pickerDone = null;

function openShareView(ch = '') {
  if (quitting) return Promise.resolve(null);      // (a window opened while the others close would hold up quitting)
  return new Promise((resolve) => {
    const have = shareWins.get(ch);
    if (have && !have.isDestroyed()) { reveal(have, 'showInactive'); resolve(have); return; }
    const w = new BrowserWindow({
      width: 1280, height: 720, minWidth: 800, minHeight: 450, title: 'Earshot shared view',
      backgroundColor: windowBg(), icon: icon(), autoHideMenuBar: true, show: false,
      webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    shareWins.set(ch, w);
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.on('closed', () => { if (shareWins.get(ch) === w) shareWins.delete(ch); resolve(null); });
    // Didn't load (the server is down) or crashed: close it, so the next try gets a new one instead of a blank page.
    const gone = () => { resolve(null); if (!w.isDestroyed()) w.destroy(); };
    w.webContents.on('render-process-gone', gone);
    w.webContents.once('did-finish-load', () => { if (w.isDestroyed()) return resolve(null); reveal(w, 'showInactive'); setTimeout(() => resolve(w.isDestroyed() ? null : w), 400); });
    w.loadURL(BASE + '?view=share' + (ch ? '&ch=' + encodeURIComponent(ch) : '')).catch(gone);
  });
}

async function sourceFor(id, ch = '') {
  if (id === 'app:share') { const w = await openShareView(ch); return w && { video: w.webContents.mainFrame }; }
  if (id === 'app:dash') { if (!dash || dash.isDestroyed()) return null; return { video: dash.webContents.mainFrame }; }
  const src = pickerSources.get(id);
  if (!src) return null;
  return { video: src, ...(IS_WIN && id.startsWith('screen:') ? { audio: 'loopback' } : {}) };
}

function pickShareSource(a) {
  if (quitting) return Promise.resolve(null);
  const ch = rt.get(a?.id)?.status?.channel?.id || '';
  if (TEST && process.env.CT_SHARE_PICK) return sourceFor(process.env.CT_SHARE_PICK, ch);   // harness: no dialog
  if (picker && !picker.isDestroyed()) { picker.focus(); return Promise.resolve(null); }
  return new Promise((resolve) => {
    picker = new BrowserWindow({
      width: 760, height: 560, minWidth: 520, minHeight: 380, title: 'Share in Discord', parent: (a && winOf(a.id)) || undefined, modal: IS_MAC,
      backgroundColor: windowBg(), autoHideMenuBar: true, show: false,
      webPreferences: { preload: path.join(__dirname, 'picker-preload.js'), contextIsolation: true, sandbox: true },
    });
    picker.webContents.on('will-navigate', (e) => e.preventDefault());
    picker.once('ready-to-show', () => reveal(picker));
    pickerDone = async (id) => {
      pickerDone = null;
      const w = picker; picker = null;
      if (w && !w.isDestroyed()) w.destroy();
      try { resolve(id ? await sourceFor(id, ch).catch(() => null) : null); }
      finally { pickerSources.clear(); }
    };
    picker.on('closed', () => { if (pickerDone) pickerDone(null); });
    picker.loadFile(path.join(__dirname, 'picker.html'));
  });
}

const fromPicker = (e) => picker && !picker.isDestroyed() && e.sender === picker.webContents;
ipcMain.handle('ct:picker-sources', async (e) => {
  if (!fromPicker(e)) return null;
  const app_ = [
    { id: 'app:share', name: 'Earshot compact view', note: 'A 1280×720 window for sharing, with the live transcript and stats', placeholder: 'Compact view' },
    { id: 'app:dash', name: 'Earshot dashboard', note: 'The dashboard as you see it', placeholder: 'Dashboard' },
  ];
  // live previews of our own views
  try {
    const img = dash && !dash.isDestroyed() ? await dash.webContents.capturePage() : null;
    if (img && !img.isEmpty()) app_[1].thumb = img.resize({ width: 320 }).toDataURL();
    const sw = [...shareWins.values()].find((w) => !w.isDestroyed());
    const simg = sw ? await sw.webContents.capturePage() : img;
    if (simg && !simg.isEmpty()) app_[0].thumb = simg.resize({ width: 320 }).toDataURL();
  } catch {}
  let screens = [], windows = [], note = '';
  try {
    const all = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false });
    pickerSources = new Map(all.map((x) => [x.id, x]));
    const own = new Set([picker, dash, ...shareWins.values(), ...accounts.map((x) => winOf(x.id))].filter((w) => w && !w.isDestroyed()).map((w) => w.getMediaSourceId()));
    const item = (x) => ({ id: x.id, name: x.name, thumb: x.thumbnail.isEmpty() ? null : x.thumbnail.toDataURL() });
    screens = all.filter((x) => x.id.startsWith('screen:')).map((x, i) => ({ ...item(x), name: all.filter((y) => y.id.startsWith('screen:')).length > 1 ? `Screen ${i + 1}` : 'Entire screen' }));
    windows = all.filter((x) => x.id.startsWith('window:') && !own.has(x.id) && x.name).map(item);
  } catch {}
  if (IS_MAC && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    note = 'To share a screen or another app, allow Earshot in System Settings › Privacy & Security › Screen & System Audio Recording, then reopen it. The two Earshot views work without that.';
  }
  return { app: app_, screens, windows, note };
});
ipcMain.on('ct:picker-choose', (e, id) => { if (fromPicker(e) && pickerDone) pickerDone(id); });

function discordUrl(a, path_ = '/app') {
  if (TEST && process.env.CT_DISCORD_URL) {      // harness: fake Discord, account and channel in the query
    const u = new URL(process.env.CT_DISCORD_URL);
    if (a.testQuery) for (const [k, v] of new URLSearchParams(a.testQuery)) u.searchParams.set(k, v);
    const m = /^\/channels\/(\d+)\/(\d+)/.exec(path_); if (m) u.searchParams.set('ch', m[2]);
    if (path_ === '/register' || path_ === '/login') u.searchParams.set('page', path_.slice(1));
    return u.href;
  }
  return 'https://discord.com' + path_;
}

function createDiscord(a, { show = true, url } = {}) {
  const r = R(a.id);
  if (winOf(a.id)) return winOf(a.id);
  const w = new BrowserWindow({
    width: 1240, height: 820, minWidth: 940, minHeight: 500, show: false,
    title: `Discord · ${nameOf(a)}${a.role === 'listener' ? ' (listener)' : ''}`,
    backgroundColor: '#313338', icon: icon(), autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'discord-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false,
      session: setupDiscordSession(a),
      backgroundThrottling: false,          // keep capturing at full rate behind other windows
      spellcheck: a.role === 'main',
    },
  });
  r.win = w; r.capturing = true;
  const wc = w.webContents;
  wc.setAudioMuted(!!a.muted);
  wc.on('will-navigate', (e, u) => { if (!isDiscordUrl(u)) { e.preventDefault(); openExternal(u); } });
  wc.on('will-redirect', (e, u) => { if (e.isMainFrame === false) return; if (!isDiscordUrl(u)) { e.preventDefault(); openExternal(u); } });
  wc.setWindowOpenHandler(({ url: u }) => { openExternal(u); return { action: 'deny' }; });
  // Auto-join: note every reload, so a voice drop it caused reads as ours and not as
  // a kick; and bring a crashed page back (auto-join then rejoins its channel).
  let reloadTimer = 0, loadFails = 0;        // one waiting reload at most; any navigation since makes it moot
  const reloadIn = (ms, u) => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      if (w.isDestroyed() || quitting) return;
      R(a.id).navAt = Date.now();
      w.loadURL(u || discordUrl(a)).catch(() => {});
    }, ms);
  };
  wc.on('did-start-navigation', (d) => {
    if (d?.isMainFrame === false || d?.isSameDocument) return;
    clearTimeout(reloadTimer); R(a.id).navAt = Date.now();
  });
  // The page couldn't load (no network yet at login, a proxy that is down for a moment):
  // try again after 5 s, 10 s, 20 s… up to 5 min. -3 is a load cut off by a newer one.
  wc.on('did-fail-load', (_e, code, desc, u, isMainFrame) => {
    if (isMainFrame === false || code === -3) return;
    const wait = Math.min(5000 * 2 ** loadFails++, 300000);
    console.log(`page for ${nameOf(a)} didn't load (${desc || code}); trying again in ${Math.round(wait / 1000)} s`);
    reloadIn(wait, isDiscordUrl(u) ? u : null);
  });
  // The new page is here. (Until now the old one was still up and reporting, so noted again: its last
  // report must not make this reload look like a kick.) An error answer, like a proxy that refused
  // the login, isn't a page that loaded: the waits go on growing.
  wc.on('did-navigate', (_e, u, code) => {
    if ((!code || (code >= 200 && code < 400)) && (!u || isDiscordUrl(u))) loadFails = 0;
    else if (!quitting && (code >= 500 || code === 429)) {
      const wait = Math.min(5000 * 2 ** loadFails++, 300000);
      console.log(`page for ${nameOf(a)} returned HTTP ${code}; trying again in ${Math.round(wait / 1000)} s`);
      reloadIn(wait, isDiscordUrl(u) ? u : null);
    }
    R(a.id).navAt = R(a.id).pageAt = Date.now();
  });
  wc.on('render-process-gone', (_e, det) => {
    R(a.id).navAt = R(a.id).pageAt = Date.now();
    // Waits longer after each crash in the last 10 minutes (3 s, 6 s, 12 s… up to 5 min),
    // so a page that keeps crashing doesn't reload in a tight loop.
    const rr = R(a.id), t = Date.now();
    rr.crashes = (rr.crashes || []).filter((x) => t - x < 600000).concat(t);
    const wait = Math.min(3000 * 2 ** (rr.crashes.length - 1), 300000);
    console.log(`page for ${nameOf(a)} went away (${det?.reason}); reloading it in ${Math.round(wait / 1000)} s`);
    if (det?.reason !== 'clean-exit' && !quitting) reloadIn(wait, isDiscordUrl(wc.getURL()) ? wc.getURL() : null);
  });
  w.on('page-title-updated', (e) => e.preventDefault());      // keep "Discord · <account>"
  wc.on('did-finish-load', () => { if (acct(a.id)?.role === 'listener') wc.insertCSS('*,*::before,*::after{animation-duration:0s!important;transition-duration:0s!important}').catch(() => {}); });
  w.on('close', (e) => { if (!quitting && acct(a.id)) { e.preventDefault(); w.hide(); broadcast(); } });   // stay in the call
  w.on('closed', () => { clearTimeout(reloadTimer); const rr = rt.get(a.id); if (rr && rr.win === w) { rr.win = null; try { rr.ws?.close(); } catch {} } });
  w.on('show', broadcast); w.on('hide', broadcast);
  w.once('ready-to-show', () => { if (show && (!TEST || process.env.CT_SHOW === '1')) reveal(w); });
  w.loadURL(url || discordUrl(a)).catch(() => {});
  connect(a);                          // (retries every 2 s while the server is down, so a window opened then still connects)
  return w;
}

async function showDiscord(id) {
  if (quitting) return;
  const a = (id && acct(id)) || mainAccount();
  const w = winOf(a.id);
  if (!w) { createDiscord(a); return; }
  reveal(w); w.focus();
}

// ---- adding, removing and assigning accounts
// 'signin' opens Discord's sign-in page for an account you already have; 'create' opens
// its sign-up page in the new account's own window, so the new account is signed in
// there as soon as it's made. You fill in the form, the captcha and the email check yourself.
// Sign-in details you keep for an account: only these fields, trimmed, and never sent with the account list.
const CRED_KEYS = ['email', 'username', 'displayName', 'password'];
function cleanCreds(c) {
  if (!c || typeof c !== 'object') return null;
  const o = {};
  for (const k of CRED_KEYS) { const v = typeof c[k] === 'string' ? (k === 'password' ? c[k] : c[k].trim()) : ''; if (v) o[k] = v.slice(0, 200); }
  return Object.keys(o).length ? o : null;
}
function accountDetails(id) {
  const a = acct(id); if (!a) return { error: 'That account no longer exists.' };
  if (a.credsEnc) return { error: 'The saved details could not be unlocked on this computer.' };
  return { ok: true, label: nameOf(a), creds: { email: '', username: '', displayName: '', password: '', ...(a.creds || {}) } };
}
function setAccountDetails(id, c) {
  const a = acct(id); if (!a) return { error: 'That account no longer exists.' };
  const v = cleanCreds(c);
  if (v) a.creds = v; else delete a.creds;
  delete a.credsEnc;
  const saved = saveAccounts(); broadcast();
  return saved ? { ok: true } : { error: notSaved('Couldn\'t save the details.') };
}

// proxy (optional), chosen before the window opens so Discord never sees the account without it:
// { webshare: '<proxy id>' } or { value: 'host:port:user:pass' / a URL }.
// From the menu: the dashboard asks how the new account connects first (its proxy), then opens it.
function askNewAccount(mode) {
  if (quitting) return;
  if (dash && !dash.isDestroyed() && !dash.webContents.isLoading() && dash.webContents.getURL().startsWith(BASE)) {
    reveal(dash); dash.focus(); dash.webContents.send('ct:command', 'new-account:' + mode);
  } else addAccount(mode);          // no dashboard yet: open it without a proxy, as before
}
async function addAccount(mode = 'signin', proxy = null, creds = null) {
  if (quitting) return { error: 'Earshot is quitting.' };
  let id = 'acct-' + Date.now().toString(36);
  while (accounts.some((x) => x.id === id)) id += '1';
  const a = { id, role: accounts.some((x) => x.role === 'main') ? 'listener' : 'main', partition: 'persist:discord-' + id, muted: true };
  if (proxy && typeof proxy === 'object') {
    let raw = '';
    if (proxy.webshare) {
      const p = await websharePick(String(proxy.webshare));
      if (p.error) return { error: p.error };
      raw = webshare.proxyString(p.proxy);
    } else raw = String(proxy.value || '').trim();
    if (raw) {
      const px = parseProxy(raw);
      if (!px.ok) return { error: px.error };
      a.proxy = raw;
      const r = await applyProxy(a);
      if (!r.ok) { await session.fromPartition(a.partition).setProxy({ mode: 'system' }).catch(() => {}); proxyApplied.delete(a.partition); return { error: r.error }; }
    }
  }
  if (quitting) { useRelay(id, null); return { error: 'Earshot is quitting.' }; }      // (meanwhile: it isn't added, and no window opens for it)
  const c = cleanCreds(creds); if (c) a.creds = c;
  accounts.push(a);
  if (!saveAccounts() && (a.proxy || accountsHeld)) {    // it would come back after a restart without its proxy, or not at all
    accounts = accounts.filter((x) => x !== a); saveAccounts(); useRelay(id, null);
    await session.fromPartition(a.partition).setProxy({ mode: 'system' }).catch(() => {}); proxyApplied.delete(a.partition);
    return { error: notSaved(a.proxy ? 'Couldn\'t save the new account and its proxy.' : 'Couldn\'t save the new account.') };
  }
  buildMenu();
  const w = createDiscord(a, { show: true, url: discordUrl(a, mode === 'create' ? '/register' : '/login') });
  if (mode === 'create') {
    w.setTitle('New Discord account: sign up here, then confirm the email Discord sends you');
    const done = (_e, u) => {                       // signed up and into the app: back to the usual title
      if (/\/register\b|[?&]page=register/.test(u || '') || w.isDestroyed()) return;   // (page=register: the test harness)
      w.setTitle(`Discord · ${nameOf(a)}${a.role === 'listener' ? ' (listener)' : ''}`);
      w.webContents.off('did-navigate', done); w.webContents.off('did-navigate-in-page', done);
    };
    w.webContents.on('did-navigate', done); w.webContents.on('did-navigate-in-page', done);
  }
  broadcast();
  return accountSummary(a);
}

async function removeAccount(id) {
  const a = acct(id); if (!a || a.role === 'main') return { error: 'The main account can\'t be removed.' };
  const { response } = await dialog.showMessageBox(dash, { type: 'warning', buttons: ['Remove', 'Cancel'], defaultId: 1, cancelId: 1,
    message: `Remove ${nameOf(a)}?`, detail: 'Its Discord window closes and it is signed out on this computer. Your transcripts are kept.' });
  if (response !== 0 || quitting) return { cancelled: true };
  while (proxyTurn.get(id)) { const wait = proxyTurn.get(id); await wait.catch(() => {}); if (proxyTurn.get(id) === wait) break; }
  if (quitting) return { cancelled: true };
  const cur = acct(id);
  if (!cur || cur.role === 'main') return { error: 'The main account can\'t be removed.' };
  const before = accounts;
  accounts = accounts.filter((x) => x.id !== id);
  if (!saveAccounts()) { accounts = before; return { error: notSaved('Couldn\'t remove that account.') }; }
  const w = winOf(id); const r = rt.get(id);
  try { r?.cancelJoin?.(); } catch {}
  try { r?.ws?.close(); } catch {}
  if (w) w.destroy();
  rt.delete(id); useRelay(id, null); proxyApplied.delete(cur.partition); proxyTurn.delete(id);
  saveAutoStops();
  await session.fromPartition(cur.partition).clearStorageData().catch(() => {});
  buildMenu(); broadcast();
  return { ok: true };
}

function setRole(id, role) {
  const a = acct(id); if (!a || a.role === role) return accountSummary(a || {});
  if (a.role === 'main' && role !== 'main') return accountSummary(a);   // never leave zero main accounts
  if (role === 'main') { const m = mainAccount(); if (m && m !== a) { m.role = 'listener'; m.muted = true; reloadAccount(m); } }
  a.role = role;
  saveAccounts(); reloadAccount(a); buildMenu(); broadcast();
  return accountSummary(a);
}
function reloadAccount(a) {       // a role change takes effect in a fresh page (mic access is set up before Discord loads)
  const w = winOf(a.id); if (!w) return;
  w.setTitle(`Discord · ${nameOf(a)}${a.role === 'listener' ? ' (listener)' : ''}`);
  w.webContents.setAudioMuted(!!a.muted);
  w.webContents.reload();
  hello(a);
}

// "Transcribe a channel": the next free account in that server opens the
// channel with Join Voice highlighted and you click Join — this manual flow
// never joins, leaves or mutes for you. (Auto-join, off by default, is the one
// place the app joins on its own; see autoJoinTick.)
function transcribeChannel(guildId, channelId) {
  if (quitting) return { error: 'Earshot is quitting.' };
  if (!/^\d{15,22}$/.test(String(channelId || ''))) return { error: 'That channel doesn\'t look right.' };
  const inServer = accounts.filter((a) => (a.directory || []).some((g) => g.id === guildId));
  if (!inServer.length) return { error: 'None of your accounts is in that server.' };
  const busy = (a) => { const s = accountSummary(a); return s.inCall || !!rt.get(a.id)?.hint; };
  const already = inServer.find((a) => { const s = accountSummary(a); return s.inCall && s.channel?.id === channelId; });
  if (already) { showDiscord(already.id); return { account: already.id, label: nameOf(already), already: true }; }
  const free = inServer.filter((a) => !busy(a)).sort((x, y) => (x.role === 'listener' ? 0 : 1) - (y.role === 'listener' ? 0 : 1));
  const a = free[0];
  if (!a) return { error: 'Every account in that server is already in a call. Add another account, or leave a call first.' };
  const r = R(a.id);
  r.cancelJoin?.(); r.autoTarget = null;
  const url = discordUrl(a, `/channels/${guildId}/${channelId}`);
  r.hint = { guildId, channelId, at: Date.now() };
  if (r.lastIn?.outAt) noteKick(a);              // taken out a moment ago: auto-join stays out, also of this one if you never click Join
  r.lastIn = null;                               // you picked a channel: don't rejoin the old one
  const w = winOf(a.id);
  if (w) w.loadURL(url).catch(() => {}); else createDiscord(a, { url });
  const ww = winOf(a.id);
  ww.webContents.once('did-finish-load', () => setTimeout(() => showJoinHint(a), 2500));
  reveal(ww); ww.focus();
  broadcast();
  return { account: a.id, label: nameOf(a) };
}
const JOIN_CSS = `button[aria-label*="Join Voice" i], button[aria-label*="Join Call" i], [class*="joinButton"], [class*="joinButton"] button, #join {
  outline: 3px solid #f0b232 !important; outline-offset: 3px !important; box-shadow: 0 0 0 7px rgba(240,178,50,.35) !important; }`;
async function showJoinHint(a) {
  const w = winOf(a.id); if (!w || !R(a.id).hint) return;              // (you joined before it was shown)
  try { R(a.id).hintCss = await w.webContents.insertCSS(JOIN_CSS); } catch {}
  if (!R(a.id).hint) return clearJoinHint(a);
  w.setTitle(`${nameOf(a)}: click Join Voice to start transcribing`);
}
function clearJoinHint(a) {
  const w = winOf(a.id), r = R(a.id); if (!w) return;
  if (r.hintCss) w.webContents.removeInsertedCSS(r.hintCss).catch(() => {});
  r.hintCss = null;
  w.setTitle(`Discord · ${nameOf(a)}${a.role === 'listener' ? ' (listener)' : ''}`);
}

// ----------------------------------------------------------------- auto-join
// Tell an account's page which channels to report occupancy for (the flagged
// ones in its own servers), so the controller can see which are open and full.
function flaggedChannelIds(a) {
  const own = [], viaServer = [];               // channels flagged one by one first: the page watches at most 50
  for (const g of a.directory || []) for (const c of g.channels || []) {
    const f = flagFor(channelFlags, g.id, c);
    if (f?.auto) (f.viaServer ? viaServer : own).push(c.id);
  }
  return [...own, ...viaServer].slice(0, 150);
}
function sendWatchList(a, connected = null) {      // plus the channel it sits in, to tell when it is left alone
  const ids = flaggedChannelIds(a);
  winOf(a.id)?.webContents.send('ct:watch-channels', connected ? [connected, ...ids.filter((id) => id !== connected)] : ids);
}
function occOf(status) {
  const m = {};
  for (const o of status?.occ || []) if (o && o.id) m[o.id] = { count: o.count | 0, limit: o.limit | 0 };
  return m;
}
// Click the voice-channel's Join button in the page (the same control
// "Transcribe a channel" highlights). true = a user gesture, so the browser
// lets the audio context start; without it the capture stays suspended and the
// channel would look silent for ever.
// Discord's real Join Voice button has no aria-label (just the text) and sits inside
// a div whose class has "joinButton"; clicking that div does nothing, so find the
// button itself by its text first.
const CLICK_JOIN_JS = (channelId) => `(() => {
  // Only on the channel auto-join opened: never a Join button on some other page.
  const want = ${JSON.stringify(String(channelId))};
  const here = location.pathname.split('/').filter(Boolean).pop() === want || new URLSearchParams(location.search).get('ch') === want;
  if (!here) return false;
  // Not a button inside the chat: a bot or an invite there can carry any label.
  const inChat = (e) => !!e.closest?.('[id^="chat-messages"], [id^="message-"], [class*="messageListItem"]');
  const label = (e) => (e.getAttribute('aria-label') || e.textContent || '').trim();
  const pick = (q, ok) => [...document.querySelectorAll(q)].find((e) => !inChat(e) && ok(label(e)));
  const el = pick('button, [role="button"]', (t) => /^join voice$/i.test(t))      // (not "Join Call": that is someone's private call)
    || pick('button[aria-label*="Join Voice" i], [class*="joinButton"] button, #join', (t) => !/join call|mute|deafen/i.test(t));   // Discord in another language
  if (el) { el.click(); return true; } return false; })()`;
// May auto-join still go to this channel: flagged, and not stopped there since?
const mayJoin = (a, cand) => !!flagFor(channelFlags, cand.guildId, { id: cand.channelId, name: cand.name })?.auto
  && !(rt.get(a.id)?.autoStop || {})[cand.guildId] && !(rt.get(a.id)?.autoStop || {})['ch:' + cand.channelId];
// `from`: the channel the account was in when this was decided (null = none).
async function autoJoinChannel(a, cand, from = null) {
  const r = R(a.id), w = winOf(a.id); if (!w) return;
  r.cancelJoin?.();
  const at = Date.now();
  r.autoTarget = cand.channelId; r.autoTargetAt = at; r.autoGuild = cand.guildId; r.clickedDelay = 0;
  // Reports are a few seconds old: ask the page where it is right now, and leave it alone
  // if you put it in a call (or moved it) meanwhile.
  const here = await Promise.race([sleep(3000), w.webContents.executeJavaScript('window.__dtHook?.here ? { ch: window.__dtHook.here() } : null').catch(() => null)]);
  if (r.autoTarget !== cand.channelId || r.autoTargetAt !== at || winOf(a.id) !== w) return;
  if (!here || (here.ch || null) !== (from || null) || !appSettings().autoJoin || paused || quitting || !mayJoin(a, cand)) { r.autoTarget = null; return; }
  r.autoJoined = null;
  if (from) (r.cooldowns ||= {})[from] = Date.now() + AUTOJOIN_COOLDOWN;
  const url = discordUrl(a, `/channels/${cand.guildId}/${cand.channelId}`);
  const wc = w.webContents;
  // One load, one click: the listeners go as soon as this load ends either way, so a
  // failed or replaced load can't leave a click waiting for whatever page loads next.
  let clickTimer = null;
  const unlisten = () => { wc.removeListener('did-finish-load', onLoad); wc.removeListener('did-fail-load', onFail); };
  const done = () => { clearTimeout(clickTimer); clickTimer = null; unlisten(); if (r.cancelJoin === done) r.cancelJoin = null; };
  r.cancelJoin = done;
  const onLoad = () => {
    unlisten();
    clickTimer = setTimeout(() => {
      done();
      const ww = winOf(a.id), rr = R(a.id);
      if (!ww || ww.webContents !== wc || rr.autoTarget !== cand.channelId || rr.autoTargetAt !== at) return;   // moved on since
      if (!appSettings().autoJoin || paused || quitting || !mayJoin(a, cand)) { rr.autoTarget = null; return; }  // Auto or the channel's flag turned off meanwhile
      if (rr.lastIn?.outAt) { rr.autoTarget = null; return; }                              // taken out of the last channel as it left: the next check stops auto-join there
      if (!onChannelPage(wc.getURL(), cand.channelId)) { (rr.cooldowns ||= {})[cand.channelId] = Date.now() + AUTOJOIN_COOLDOWN; rr.autoTarget = null; return; }   // ended up on another page
      sendWatchList(a);
      wc.executeJavaScript(CLICK_JOIN_JS(cand.channelId), true).then((hit) => { if (hit === true && rr.autoTargetAt === at) { rr.clickedAt = at; rr.clickedDelay = Math.max(0, Date.now() - at); } }).catch(() => {});
    }, 2500);
  };
  // (-3: the page that was still loading got cut off by this one; this load is still coming)
  const onFail = (_e, code, _desc, _url, isMainFrame) => { if (isMainFrame !== false && code !== -3) done(); };
  wc.on('did-finish-load', onLoad);
  wc.on('did-fail-load', onFail);
  w.loadURL(url).catch(() => {});
  broadcast();
}
const HINT_MS = 10 * 60000;        // how long "click Join Voice" waits for you before auto-join may use that account again
// Runs on a timer. For each free account, join the best open flagged channel;
// for a channel that has gone quiet, move on to the next one.
// An account left alone in any channel (fewer than AUTOJOIN_MIN real people) for
// AUTOJOIN_ALONE seconds, or in a channel silent for AUTOJOIN_IDLE, moves to the
// best open flagged channel none of your other accounts is in. One that drops out
// because its page reloaded or crashed goes back; one taken out of voice any other
// way (a kick, a moderator's disconnect, your own Leave) stops auto-joining in that
// server until Auto is turned off and on again.
// Taken out of voice: stop auto-join in that server (and never straight back into that channel).
function stopAfterLeaving(a, r, back, directory, now) {
  const g = guildOf(directory, back.channelId);
  const gid = back.guildId || g?.guildId;
  const gName = g?.guildName || (a.directory || []).find((x) => x.id === gid)?.name || '';
  (r.cooldowns ||= {})[back.channelId] = now + AUTOJOIN_COOLDOWN;
  r.autoStop ||= {};
  // The server when it is known; else that channel, for good (until Auto goes off and on),
  // if it is one auto-join could join (leaving a private call yourself stops nothing).
  if (gid) r.autoStop[gid] = { guildId: gid, guildName: gName, channelName: g?.name || '', at: now };
  else if (channelFlags[back.channelId]?.auto || isManaged({ directory, flags: channelFlags, channelId: back.channelId })) r.autoStop['ch:' + back.channelId] = { channelId: back.channelId, guildName: '', channelName: g?.name || '', at: now };
  saveAutoStops();
  console.log(`auto-join: ${nameOf(a)} left voice in ${gName || gid || back.channelId} without the app moving it; stopped there`);
}
// Closing the app (or its server going away) before the next check must not lose a kick either.
function noteKick(a) {
  const r = rt.get(a.id), back = r?.lastIn;
  if (!back?.outAt || !appSettings().autoJoin) return;
  r.lastIn = null; stopAfterLeaving(a, r, back, a.directory || [], Date.now());
}
function noteKicksNow() { for (const a of accounts) noteKick(a); }
// The computer slept: that time wasn't silence, and nobody was alone in a channel for it.
function afterSleep() {
  const now = Date.now();
  for (const r of rt.values()) { if (r.inSince) r.inSince = now; if (r.aloneSince) r.aloneSince = now; }
}
function autoJoinTick() {
  if (quitting || !proxiesReady || !appSettings().autoJoin || paused) return;      // (a window opened while the others close would keep the app from ever quitting)
  const now = Date.now();
  // Only the main account's window opens at start; Auto needs the others too, so
  // open every signed-in account's window in the background.
  for (const a of accounts) if (a.userId && !winOf(a.id)) { console.log(`auto-join: opening ${nameOf(a)} in the background`); createDiscord(a, { show: false }); }
  const connectedNow = new Map();                 // channel id -> which account holds it
  const ownCount = new Map();                     // channel id -> how many of your accounts are in it
  for (const a of accounts) {
    const r = rt.get(a.id);
    if (!r?.status || !r.status.me || now - (r.statusAt || 0) > 15000) continue;   // a signed-out page holds no channel
    const ch = connectedChannelId(r.status);
    if (ch) { connectedNow.set(ch, a.id); ownCount.set(ch, (ownCount.get(ch) || 0) + 1); }
  }
  // A join still on its way (or "Transcribe a channel" waiting for you to click Join) holds its channel too.
  for (const a of accounts) {
    const r = rt.get(a.id);
    const waitFrom = (r?.autoTargetAt || 0) + (r?.clickedAt && r.clickedAt === r.autoTargetAt ? (r.clickedDelay || 0) : 0);
    if (r?.autoTarget && now - waitFrom <= 20000 && !connectedNow.has(r.autoTarget)) connectedNow.set(r.autoTarget, a.id);
    if (r?.hint?.channelId && now - (r.hint.at || 0) <= HINT_MS && !connectedNow.has(r.hint.channelId)) connectedNow.set(r.hint.channelId, a.id);
  }
  for (const a of accounts) try {           // (something odd from one account's page must not stop the others)
    const r = rt.get(a.id), w = winOf(a.id);
    if (r?.hint && now - (r.hint.at || 0) > HINT_MS) { r.hint = null; clearJoinHint(a); }   // "Transcribe a channel" asked for, never joined
    if (!w || !r || !r.wsOpen || r.capturing === false || r.hint) continue;
    if (now - (r.statusAt || 0) > 15000 || !r.status) continue;
    const status = r.status;
    if (!status.me) continue;                     // signed out of Discord: it can't join anything (Accounts shows it)
    const connected = connectedChannelId(status);
    sendWatchList(a, connected || r.lastIn?.channelId || null);                  // keep the page's watch list current across reloads
    r.cooldowns = r.cooldowns || {};
    for (const id of Object.keys(r.cooldowns)) if (r.cooldowns[id] <= now) delete r.cooldowns[id];
    if (connected && r.noShow) r.noShow = r.noShow.filter((x) => x.ch !== connected);      // it does get in there
    // Resolve a join we started: confirm it, or give up and cool the channel down.
    if (r.autoTarget) {
      const waitFrom = (r.autoTargetAt || 0) + (r.clickedAt && r.clickedAt === r.autoTargetAt ? (r.clickedDelay || 0) : 0);
      if (connected === r.autoTarget) { r.cancelJoin?.(); r.autoJoined = r.autoTarget; r.autoTarget = null; r.autoJoinAt = now; }
      else if (!connected && r.lastIn?.channelId === r.autoTarget && r.lastIn.at > (r.autoTargetAt || 0)) { r.cancelJoin?.(); r.autoTarget = null; }   // it got in and is out again already: handled below
      else if (now - waitFrom > 20000) {
        const ch = r.autoTarget;
        r.cancelJoin?.(); r.cooldowns[ch] = now + AUTOJOIN_COOLDOWN; r.autoTarget = null;
        // Join was clicked, yet its page never said it got in. That happens twice when something throws it
        // out within a second (a bot, too quick for the page's reports): stop there instead of trying for ever.
        // (However long ago the first was: a wrong stop is seen and undone, a rejoin after a kick is not.)
        // A third time anywhere in that server within an hour stops the whole server. (In another
        // channel now: it was moved, which is not being thrown out.)
        if (!connected && r.clickedAt && r.clickedAt === r.autoTargetAt) {
          const g = guildOf(a.directory || [], ch), gid = g?.guildId || r.autoGuild || '';     // (a channel made a moment ago isn't in the directory)
          (r.noShow ||= []).push({ ch, gid, at: now });
          const all = !!gid && r.noShow.filter((x) => x.gid === gid && now - x.at < 3600000).length >= 3;
          if (all || r.noShow.filter((x) => x.ch === ch).length >= 2) {
            (r.autoStop ||= {})[all ? gid : 'ch:' + ch] = { ...(all ? { guildId: gid } : { channelId: ch }), guildName: g?.guildName || (a.directory || []).find((x) => x.id === gid)?.name || '', channelName: g?.name || '', at: now };
            saveAutoStops(); broadcast();
            console.log(`auto-join: ${nameOf(a)} clicked Join in ${g?.name || ch} and never got in, again; stopped in ${all ? 'that server' : 'that channel'}`);
          }
        }
      }
      else continue;                              // still connecting; give it a moment
    }
    if (!connected) r.autoJoined = null;
    if (!connected && justLeft(r.lastIn, now, AUTOJOIN_BLIP)) continue;      // it may be back in a moment; nothing is joined until that is clear
    r.autoStop = r.autoStop || {};
    // The page's own occupancy, plus what its voice lobby shows (channels made since
    // the directory was read, in servers flagged as a whole).
    const live = withLobby({ directory: a.directory || [], lobby: status.lobby, flags: channelFlags, occ: occOf(status), selfId: status.me?.id || null });
    // Left voice without the app moving it: a reload or crash goes back (to a flagged
    // channel only); a kick, a moderator's disconnect or your own Leave stops auto-join
    // in that server, and that is remembered across restarts.
    if (!connected && r.lastIn) {
      const why = classifyLeave({ lastIn: r.lastIn, navAt: r.navAt || 0 }), back = r.lastIn;
      // Back from a reload, and its channel looks empty: too soon to tell. Look again before picking another one.
      const o = why === 'removed' ? null : live.occ[back.channelId];
      if (o && !(o.count >= AUTOJOIN_MIN) && r.pageAt && r.statusAt - r.pageAt < AUTOJOIN_SETTLE) continue;
      r.lastIn = null;
      if (why === 'removed') {
        stopAfterLeaving(a, r, back, live.directory, now);
        broadcast();
      } else {
        const held = connectedNow.has(back.channelId) && connectedNow.get(back.channelId) !== a.id;
        const to = goBackTo({ back, directory: live.directory, flags: channelFlags, stops: r.autoStop, held, occ: live.occ,
          cooldowns: r.cooldowns, now, minPeople: AUTOJOIN_MIN });
        if (to) {
          console.log(`auto-join: ${nameOf(a)} dropped out of ${to.name || back.channelId} when its page reloaded; going back`);
          autoJoinChannel(a, to, null);
          connectedNow.set(back.channelId, a.id);
          continue;
        }
      }
    }
    if (connected !== r.inCh) { r.inCh = connected; r.inSince = now; }   // when it got to this channel, however it got there
    if (connected) {
      // Which server it is in: from the directory (or the lobby, for a channel made since
      // it was read), else the page's own report. A kick needs this to stop in the right server.
      const g = guildOf(live.directory, connected);
      const gid = g?.guildId || (status.channel?.id === connected ? status.channel.guild : null) || (r.lastIn?.channelId === connected ? r.lastIn.guildId : null) || null;
      // at = when the page last said so (not now): a status sent before a reload must
      // not make the reload look older than the last sighting.
      r.lastIn = { channelId: connected, guildId: gid, at: r.statusAt || now };
    }
    const occ = live.occ;
    // How long this account has been alone where it is (restarts when it changes channel).
    const alone = isAlone({ occ, channelId: connected, ownHere: Math.max(0, (ownCount.get(connected) || 0) - 1), minPeople: AUTOJOIN_MIN });
    if (!alone || r.aloneIn !== connected) { r.aloneIn = alone ? connected : null; r.aloneSince = alone ? now : 0; }
    const ownChannels = new Set([...connectedNow.keys()].filter((ch) => connectedNow.get(ch) !== a.id));
    const cands = candidates({ directory: withoutStops(live.directory, r.autoStop), flags: channelFlags, occ,
      ownChannels, cooldowns: r.cooldowns, currentChannelId: connected, now, minPeople: AUTOJOIN_MIN });
    // Moving on (alone, or a quiet channel) only ever leaves a channel auto-join may
    // manage: one it joined, or a flagged one. A call you joined yourself stays put.
    const mayLeave = isManaged({ directory: live.directory, flags: channelFlags, channelId: connected, autoJoined: r.autoJoined });
    if (connected && !mayLeave) {
      // in a call auto-join doesn't manage: leave it be
    } else if (connected) {
      if (alone && cands.length && now - r.aloneSince >= AUTOJOIN_ALONE * 1000) {
        const to = busiestFirst(cands)[0];
        console.log(`auto-join: ${nameOf(a)} was alone in ${connected}, moving to ${to.name || to.channelId}`);
        r.aloneIn = null; r.aloneSince = 0;
        autoJoinChannel(a, to, connected);
        connectedNow.set(to.channelId, a.id);
      } else if (cands.length
          && isIdle({ status, joinedAt: Math.max(r.autoJoinAt || 0, r.inSince || 0), now, idleSec: AUTOJOIN_IDLE })) {
        const to = busiestFirst(cands)[0];
        console.log(`auto-join: ${nameOf(a)} heard nobody in ${connected} for ${AUTOJOIN_IDLE} s, moving to ${to.name || to.channelId}`);
        autoJoinChannel(a, to, connected);
        connectedNow.set(to.channelId, a.id);
      }
    } else if (cands.length) {
      const to = busiestFirst(cands)[0];             // the most people (favourites first)
      console.log(`auto-join: ${nameOf(a)} joining ${to.name || to.channelId} (${to.count} people)`);
      autoJoinChannel(a, to, null);
      connectedNow.set(to.channelId, a.id);
    }
  } catch (e) { console.log(`auto-join: skipped ${nameOf(a)} this time:`, e && e.message); }
}

function openExternal(url) {
  try { const u = new URL(url); if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.href); } catch {}
}

let opened = false;                // startup has made the dashboard: opening Earshot again before that must not make another
function showMain() { if (!opened || quitting) return; if (!dash || dash.isDestroyed()) createDashboard(); dash.show(); dash.focus(); }

// Opened again while it is still quitting (the server saves its last lines): it starts anew once this copy is gone.
let reopening = false;
function openAgain() {
  if (!quitting) return showMain();
  if (reopening) return;                 // (each call would start one more)
  reopening = true; app.relaunch();
}

// ----------------------------------------------------------------- update relaunch
async function relaunchAfterUpdate({ rebuild = false, deps = false, app: appDeps = false }) {
  if (updating || quitting) return;
  const stay = () => { stayed++; broadcast(); };                    // (the button can be pressed again)
  if (asking) return stay();                                        // (the open question counts, and so does a quit since)
  quitAsked = false;
  const yes = await mayQuit('Restart'), leave = quitAsked;
  if (!yes || updating || quitting) return stay();
  if (leave) { agreed = true; quit(); return; }                     // you quit while it asked: the update is finished at the next start
  updating = true; retry = null;
  noServer();
  const todo = { rebuild, deps, app: appDeps };                     // (each part is taken off once it is in)
  try { await installUpdate(todo); }
  catch (e) {
    console.log('update: failed:', e && e.message);
    updating = false;
    if (quitting) return;
    retry = todo; const why = String(e && e.message).replace(/[.\s]+$/, '');
    splash(`The update didn't finish: ${escaped(why)}${why.endsWith('?') ? '' : '.'} ${updateLeft() ? 'You can also start the server and finish the update later: Earshot asks the next time you open it.' : 'You can also start the server and go on without it.'}`, { error: true, offerStart: true, offerUpdate: true });
  }
}
let retry = null;                  // what the update that failed still has to install, for its "Try the update again" button
function retryUpdate() { if (retry) return relaunchAfterUpdate(retry); }
const escaped = (t) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const buildLog = () => path.join(ROOT, 'app-build.log');
const updateFile = () => path.join(app.getPath('userData'), 'update-unfinished.json');
const partsFile = () => path.join(ROOT, 'update-parts.json');     // the server's note, from when it put the new code in place
function noteUpdate(left) {
  if (Object.values(left).some(Boolean)) { if (!writeJson(updateFile(), left)) return; }
  else try { fs.rmSync(updateFile(), { force: true }); } catch {}
  try { fs.rmSync(partsFile(), { force: true }); } catch {}
}
// What is still to be installed. untouched: "Restart now" was never pressed, so nothing of it is in yet.
function updateLeft() {
  const a = readJson(updateFile(), isObject).data, b = readJson(partsFile(), isObject).data;
  const has = (k) => !!(a?.[k] || b?.[k]), left = { rebuild: IS_MAC && has('rebuild'), deps: has('deps'), app: has('app') };
  if (Object.values(left).some(Boolean)) return { ...left, untouched: !!b };
  if (a || b) noteUpdate({});
  return null;
}
// An update that broke off (no internet, or the app was quit during it): the new code would run with old parts.
let askingUpdate = false;           // (asked at the start and again when the server crashes: one question at a time)
async function finishUpdate() {
  const left = updateLeft();
  if (!left) return false;
  // Finished after the app had quit: the Mac app carries the version it was built for, Windows only gets a new Electron.
  const done = () => { try { return left.rebuild ? app.getVersion() === fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim() : left.app && process.versions.electron === require('./package.json').devDependencies.electron; } catch { return false; } };
  if (!left.deps && !left.untouched && done()) { noteUpdate({}); return false; }
  if (askingUpdate || quitting) return false;
  askingUpdate = true;
  const { response } = await dialog.showMessageBox(dash, { type: 'warning', buttons: ['Finish the update', 'Later'], defaultId: 0, cancelId: 1,
    message: "The last update didn't finish", detail: 'Some of its parts still have to be installed. Until then Earshot may not work properly.' })
    .finally(() => { askingUpdate = false; });
  if (response !== 0 || quitting || updating) return false;
  relaunchAfterUpdate({ rebuild: !!left.rebuild, deps: !!left.deps, app: !!left.app });
  return true;
}
// Windows: the new Electron is downloaded next to the old one and takes its place only once it is complete
// (without internet, the old one still opens). A folder in use can't be renamed: it waits up to 30 s for that.
// The folders come as environment variables: cmd reads a script in the computer's old code page, where a name with an accent isn't found.
const WIN_UPDATE = ['@echo off', 'ping -n 3 127.0.0.1 >nul', 'cd /d "%EARSHOT_DESKTOP%" || goto open',
  'if exist .update rmdir /s /q .update', 'mkdir .update', 'copy /y package.json .update >nul', 'copy /y package-lock.json .update >nul',
  'cd .update', 'call npm ci --no-audit --no-fund', 'node node_modules\\electron\\install.js', 'cd ..',
  'if not exist .update\\node_modules\\electron\\dist\\electron.exe goto done',
  'if not exist .update\\node_modules\\electron\\path.txt goto done',      // (written last, once everything is unpacked)
  'if exist node_modules if exist node_modules.old rmdir /s /q node_modules.old',
  'for /l %%i in (1,1,30) do if exist node_modules (ren node_modules node_modules.old 2>nul || ping -n 2 127.0.0.1 >nul)',
  'if exist node_modules goto done',
  'move .update\\node_modules node_modules >nul',
  'if not exist node_modules ren node_modules.old node_modules',
  'if exist node_modules.old rmdir /s /q node_modules.old',
  ':done', 'if exist .update rmdir /s /q .update', ':open', ''].join('\r\n');
// What the Mac build itself said went wrong (what its tools say is only in the log).
function buildSaid(file) {
  try {
    const l = fs.readFileSync(file, 'utf8').split('\n').map((x) => x.trim()).filter(Boolean), i = l.findLastIndex((x) => /^(Couldn't put the new app in |Another build is still running\.)/.test(x));
    return i < 0 ? '' : [...l.slice(i).join(' ')].slice(0, 2000).join('');
  } catch { return ''; }
}
async function installUpdate(todo) {
  // The new code is in place already. Until the rest has worked too, it is noted here, and the next start goes on with it.
  const left = updateLeft() || {};        // (also what an earlier update left undone)
  for (const k of ['rebuild', 'deps', 'app']) todo[k] ||= !!left[k];
  noteUpdate(todo);
  await stopServer({ quiet: true });
  if (quitting) return;                 // you quit meanwhile: it isn't opened again, and the next start goes on from the note
  if (todo.deps) {
    const uv = IS_WIN ? 'uv' : '/bin/zsh';
    const args = IS_WIN ? ['sync', '--inexact'] : ['-lc', 'uv sync --inexact'];
    const env = { ...(typeof process !== 'undefined' && process.env ? process.env : {}), UV_PYTHON_PREFERENCE: 'only-managed' };
    if (await run(uv, args, { cwd: SERVER_DIR, shell: IS_WIN, env }) !== 0) throw new Error("the server's new parts couldn't be installed. Is the internet connection working?");
    todo.deps = false; noteUpdate(todo);
    if (quitting) return;
  }
  const desktopDir = __dirname;
  // Save state before spawning the replacement app, so the new copy reads up-to-date files.
  const flushBeforeRestart = () => {
    try { noteKicksNow(); } catch {}      // (no checks ran while the server was stopped)
    if (paused) keepPause(true);
    saveAgain();
  };
  const stopBeforeExit = () => {
    try { syncer?.stop(); } catch {}
    try { for (const id of [...relays.keys()]) useRelay(id, null); } catch {}
    try { if (typeof pendingRelays !== 'undefined') { for (const r of pendingRelays.values()) r?.close(); pendingRelays.clear(); } } catch {}
    try { if (psbId !== null) { powerSaveBlocker.stop(psbId); psbId = null; } } catch {}
    try { tray?.destroy(); } catch {}
  };
  if (IS_MAC && (todo.rebuild || todo.app)) {
    // The app bundle embeds Electron: rebuild it, then open the new copy.
    // (what it says goes to a file, not to this app: the build goes on when Earshot quits)
    const said = buildLog(); let out = 'ignore'; try { out = fs.openSync(said, 'w'); } catch {}
    const code = await run('/bin/zsh', ['-lc', 'exec "$1"', '_', path.join(ROOT, 'app', 'mac', 'build.sh')], { stdio: ['ignore', out, out] });
    if (out !== 'ignore') try { fs.closeSync(out); } catch {}
    if (code !== 0) {
      updating = false; if (quitting) return;
      const kept = out !== 'ignore', why = kept ? escaped(buildSaid(said)) : '';
      retry = todo;
      splash(`The app rebuild failed. ${why ? `${why} The log has the details.` : kept ? 'The log says why.' : 'Run app/mac/build.sh in a terminal to see why.'}`, { error: true, offerStart: true, offerUpdate: true, offerLog: kept && 'build' }); return;
    }
    todo.rebuild = todo.app = false; noteUpdate(todo);
    if (quitting) return;
    const bundle = path.join(process.env.CT_INSTALL_DIR || path.join(app.getPath('home'), 'Applications'), 'Earshot.app');
    const envArgs = TEST ? Object.entries(process.env).filter(([k]) => k.startsWith('CT_')).flatMap(([k, v]) => ['--env', `${k}=${v}`]) : [];
    flushBeforeRestart();
    try { spawn('/usr/bin/open', ['-n', ...envArgs, bundle], { detached: true, stdio: 'ignore' }).unref(); }
    catch (e) { if (paused) keepPause(false); throw e; }
  } else if (IS_WIN && todo.app) {
    // electron.exe can't be replaced while it runs: refresh it after we exit, then start again.
    const exe = path.join(desktopDir, 'node_modules', 'electron', 'dist', 'electron.exe');
    const script = path.join(app.getPath('userData'), `ct-update-${Date.now().toString(36)}.cmd`);
    flushBeforeRestart();
    try {
      fs.writeFileSync(script, `${WIN_UPDATE}start "" /D "%EARSHOT_ROOT%" "%EARSHOT_EXE%" "%EARSHOT_DESKTOP%"\r\ndel /f /q "%~f0"\r\n`);
      spawn('cmd.exe', ['/d', '/c', 'call', script], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, EARSHOT_DESKTOP: desktopDir, EARSHOT_ROOT: ROOT, EARSHOT_EXE: exe } }).unref();
    } catch (e) { if (paused) keepPause(false); throw e; }
  } else {
    noteUpdate({});
    flushBeforeRestart();
    try { app.relaunch(); } catch (e) { if (paused) keepPause(false); throw e; }
  }
  quitting = true;
  stopBeforeExit();
  app.exit(0);
}

// ----------------------------------------------------------------- menu / tray
function buildMenu() {
  const t = [];
  if (IS_MAC) t.push({ label: 'Earshot', submenu: [
    { role: 'about' }, { type: 'separator' },
    { label: 'Settings…', accelerator: 'Cmd+,', click: openSettings },
    { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' },
    { label: 'Quit Earshot (stops transcribing)', accelerator: 'Cmd+Q', click: quit },
  ] });
  t.push({ label: 'Discord', submenu: [
    { label: 'Show Discord', accelerator: 'CmdOrCtrl+D', click: () => showDiscord() },
    ...accounts.filter((a) => a.role === 'listener').map((a) => ({ label: `Show ${nameOf(a)} (listener)`, click: () => showDiscord(a.id) })),
    { label: 'Show Dashboard', accelerator: 'CmdOrCtrl+1', click: () => {
      openAgain();
      if (!quitting && dash && !dash.isDestroyed()) {
        dash.webContents.executeJavaScript("if (!window.dialogOpen?.()) window.showView?.('calls', undefined, 'push')").catch(() => {});
      }
    } },
    { type: 'separator' },
    { label: 'Transcribe a Channel…', accelerator: 'CmdOrCtrl+Shift+T', click: inDash('window.openTranscribe?.()') },
    { label: 'Add Account…', click: () => askNewAccount('signin') },
    { label: 'Create a New Discord Account…', click: () => askNewAccount('create') },
    { label: 'Open Shared View (for screen sharing)', click: () => openShareView() },
    { type: 'separator' },
    { label: 'Mute Call Audio (keeps transcribing)', type: 'checkbox', checked: !!mainAccount()?.muted, accelerator: 'CmdOrCtrl+Shift+M', click: (i) => setMuted(i.checked) },
    { label: 'Pause Transcribing', type: 'checkbox', checked: paused, click: (i) => setPaused(i.checked) },
    { label: 'Reload Discord', click: () => winOf(mainAccount().id)?.webContents.reload() },
  ] });
  t.push({ label: 'Server', submenu: [
    { label: 'Start Server', click: startServer },
    { label: 'Restart Server', accelerator: 'CmdOrCtrl+Shift+R', click: restartServer },
    { label: 'Stop Server', click: () => stopServer() },
    { type: 'separator' },
    { label: 'Show Server Log', accelerator: 'CmdOrCtrl+L', click: openLog },
  ] });
  // (not behind an open question in the dashboard)
  const js = (code) => () => dash && !dash.isDestroyed() && dash.webContents.executeJavaScript(`if (!window.dialogOpen?.()) { ${code} }`).catch(() => {});
  t.push({ label: 'View', submenu: [
    { label: 'Reload Dashboard', accelerator: 'CmdOrCtrl+R', click: openDashboard },
    { label: 'Show/Hide Calls List', accelerator: 'CmdOrCtrl+\\', click: js("window.showView?.('calls'); document.getElementById('toggle-side')?.click()") },
    { label: 'Compact View (everything on one screen)', accelerator: 'CmdOrCtrl+Shift+K', click: js("window.showView?.('calls'); document.getElementById('toggle-compact')?.click()") },
    { label: 'Search All Calls…', accelerator: 'CmdOrCtrl+Shift+F', click: js("window.openSearchAll?.()") },
    { label: 'Find in Transcript…', accelerator: 'CmdOrCtrl+F', click: js("(()=>{window.showView?.('calls');requestAnimationFrame(()=>document.getElementById('q')?.focus())})()") },
    { type: 'separator' },
    { label: 'Open Transcripts Folder', accelerator: 'CmdOrCtrl+O', click: () => shell.openPath(path.join(ROOT, 'transcripts')) },
    { label: 'Open Dashboard in Browser', accelerator: 'CmdOrCtrl+B', click: () => shell.openExternal(BASE) },
    { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { role: 'toggleDevTools' },
  ] });
  t.push({ role: 'editMenu' });
  t.push({ label: 'Window', submenu: [{ role: 'minimize' }, { label: 'Close Window (keeps transcribing)', accelerator: 'CmdOrCtrl+W', role: 'close' },
    ...(IS_WIN ? [{ type: 'separator' }, { label: 'Settings…', accelerator: 'Ctrl+,', click: openSettings },
      { label: 'Quit (stops transcribing)', click: quit }] : [])] });
  Menu.setApplicationMenu(Menu.buildFromTemplate(t));
}
// (nothing while Earshot quits: its page is closing, or gone)
const inDash = (code) => () => { showMain(); if (!quitting && dash && !dash.isDestroyed()) dash.webContents.executeJavaScript(code).catch(() => {}); };
const openSettings = inDash('window.dialogOpen?.() || window.openSettings?.()');

function updateTray() {
  if (!tray) return;
  const calls = accounts.filter((a) => accountSummary(a).inCall).length;
  const state = !server ? 'server stopped' : paused ? 'paused' : calls ? `${calls} call${calls > 1 ? 's' : ''}` : 'ready';
  tray.setToolTip(`Earshot: ${state}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Earshot', click: openAgain },
    { label: 'Open Discord', click: () => showDiscord() },
    { type: 'separator' },
    { label: 'Mute call audio (keeps transcribing)', type: 'checkbox', checked: !!mainAccount()?.muted, click: (i) => setMuted(i.checked) },
    { label: 'Pause transcribing', type: 'checkbox', checked: paused, click: (i) => setPaused(i.checked) },
    { label: 'Restart server', click: restartServer },
    { label: server ? 'Stop server' : 'Start server', click: () => (server ? stopServer() : startServer()) },
    { label: 'Open transcripts folder', click: () => shell.openPath(path.join(ROOT, 'transcripts')) },
    { label: 'Settings…', click: openSettings },
    { type: 'separator' },
    { label: 'Quit (stops transcribing)', click: quit },
  ]));
}

// Something the disk still refuses is lost on quitting (a channel you unflagged would be flagged again). Asks
// until it is saved. No answer in a minute counts as yes: the computer may be shutting down. Everything goes on
// while it asks (`quitting` isn't set yet), so Keep Earshot open leaves nothing undone.
let asking = false;
let stayed = 0;                     // restarts asked for that didn't happen: the dashboard's button waits for this
async function mayQuit(word = 'Quit') {
  saveAgain();
  if (HIDDEN) return true;
  if (asking) return false;                    // (asked already: that answer counts)
  asking = true;
  try {
    while (unsavedNames().length) {
      showMain();                              // (on a Mac only a question that belongs to a window can end by itself)
      if (!dash || dash.isDestroyed()) return true;
      if (dash.isMinimized()) dash.restore();
      let late = false; const end = new AbortController(), timer = setTimeout(() => { late = true; end.abort(); }, 60000);
      const { response } = await dialog.showMessageBox(dash, { type: 'warning', buttons: ['Try again', `${word} anyway`, 'Keep Earshot open'], defaultId: 0, cancelId: 2, signal: end.signal,
        message: 'Your last changes aren\'t saved', detail: `Earshot can't save ${listed(unsavedNames())}. The disk may be full, or another program may be blocking it. If you ${word.toLowerCase()} now, the unsaved changes are lost.` })
        .catch(() => ({ response: 1 })).finally(() => clearTimeout(timer));
      if (late || response === 1) return true;       // (an ended question reads as cancelled)
      if (response === 2) return false;
      saveAgain();
    }
    return true;
  } finally { asking = false; }
}
const listed = (l) => (l.length < 2 ? l.join() : `${l.slice(0, -1).join(', ')} and ${l.at(-1)}`);
let quitAsked = false, agreed = false;          // quitting while "Restart anyway" is asked: the answer goes for both
let mayGo = false;                             // everything is stopped and saved: the app itself may quit
async function quit() {
  if (quitting) return;
  try { noteKicksNow(); } catch {}
  if (asking) { quitAsked = true; return; }
  if ((!agreed && !(await mayQuit())) || quitting) return;
  quitting = true;
  // Out of sight at once: what is left to do needs no window. (A full-screen one would leave an empty space.)
  try { pickerDone?.(null); } catch {}
  for (const w of BrowserWindow.getAllWindows()) try { if (!w.isFullScreen()) w.hide(); } catch {}
  try { syncer?.stop(); } catch {}
  try { for (const r of rt.values()) { r.cancelJoin?.(); r.ws?.close(); } } catch {}
  try { for (const id of [...relays.keys()]) useRelay(id, null); } catch {}
  try { if (typeof pendingRelays !== 'undefined') { for (const r of pendingRelays.values()) r?.close(); pendingRelays.clear(); } } catch {}
  try { await stopServer({ quiet: true }); } catch (e) { console.log('quit: the server:', e && e.message); }
  try { noteKicksNow(); } catch {}      // (the calls go on until the windows close)
  saveAgain();                          // (there may be room on the disk by now)
  try { if (psbId !== null) { powerSaveBlocker.stop(psbId); psbId = null; } } catch {}
  mayGo = true;
  app.quit();
  setTimeout(() => { console.log('quit: something kept a window open; ending anyway'); try { tray?.destroy(); } catch {} app.exit(0); }, 10000);      // (everything is saved by now)
}

// ----------------------------------------------------------------- lifecycle
app.on('second-instance', openAgain);
app.on('activate', openAgain);
app.on('window-all-closed', () => {});                    // closing windows keeps transcribing
app.on('before-quit', (e) => {
  if (mayGo) return;
  e.preventDefault(); quit();            // (also a second time while it asks or stops)
});
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-attach-webview', (ev) => ev.preventDefault());
  wc.on('will-prevent-unload', (ev) => { if (quitting) ev.preventDefault(); });
});
// A proxy that asks for a username and password gets the ones saved with the
// account whose window made the request. Anything else keeps Electron's
// default (cancel), as before.
app.on('login', (event, wc, details, authInfo, callback) => {
  if (details?.firstAuthAttempt === false) return;        // refused once: the same login again would loop for ever (the page's own retry waits longer each time)
  const cred = proxyDetailsFor(wc, authInfo);
  if (!cred) return;
  event.preventDefault();
  callback(cred.username, cred.password);
});

// ----------------------------------------------------------------- sync with another computer
// Data only (transcripts, people, reads...), straight between two Earshot installs. See sync.js.
let syncer = null;
function startSync() {
  const enc = () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } };
  syncer = createSync({
    stateFile: path.join(app.getPath('userData'), 'sync.json'),
    serverBase: BASE.replace(/\/$/, ''),
    port: Number(process.env.CT_SYNC_PORT) || 8767,
    name: (IS_MAC ? (() => { try { return require('child_process').execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim(); } catch { return ''; } })() : '') || os.hostname().replace(/\.local$/, ''),
    sealKey: (k) => { try { if (enc()) return { enc: safeStorage.encryptString(k).toString('base64') }; } catch {} return { key: k }; },
    unsealKey: (o) => (o?.enc ? safeStorage.decryptString(Buffer.from(o.enc, 'base64')) : o?.key),
    log: (m) => console.log(m),
    onChange: () => { if (dash && !dash.isDestroyed()) dash.webContents.send('ct:sync-changed', syncer.view()); },
  });
  syncer.start();
}
ipcMain.handle('ct:sync', (e) => (fromDash(e) && syncer ? syncer.view() : null));
ipcMain.handle('ct:sync-pair-start', (e) => (fromDash(e) && syncer ? syncer.startPairing() : null));
ipcMain.handle('ct:sync-pair-cancel', (e) => { if (fromDash(e) && syncer) syncer.cancelPairing(); return null; });
ipcMain.handle('ct:sync-join', (e, code) => (fromDash(e) && syncer ? syncer.join(String(code || '')) : null));
ipcMain.handle('ct:sync-now', async (e) => (fromDash(e) && syncer ? syncer.syncNow() : null));
ipcMain.handle('ct:sync-unpair', (e, id) => (fromDash(e) && syncer ? syncer.unpair(String(id)) : null));
ipcMain.handle('ct:sync-rename', (e, name) => (fromDash(e) && syncer ? syncer.rename(String(name || '')) : null));

app.whenReady().then(async () => {
  // The dashboard and shared view only need to copy text. (Electron says yes to everything unless told
  // otherwise, and a plugin runs in the dashboard's page.)
  const dashMay = (perm) => perm === 'clipboard-sanitized-write';
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(dashMay(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => dashMay(perm));
  powerMonitor.on('resume', afterSleep);
  accounts = loadAccounts(); saveAccounts();
  startSync();
  loadChannelFlags();
  loadAutoStops();
  stillPaused();
  for (const a of accounts) { if (quitting) return; await applyProxy(a); }    // before any Discord window loads
  if (quitting) return;                                    // (you quit meanwhile: no window, question or server any more)
  proxiesReady = true;
  buildMenu();
  psbId = powerSaveBlocker.start('prevent-app-suspension');        // keep transcribing at full speed in the background
  if (IS_WIN && !TEST) {      // shortcuts from before the rename: "Call Transcriber" -> "Earshot"
    for (const dir of [path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'), app.getPath('desktop')]) {
      const old = path.join(dir, 'Call Transcriber.lnk');
      try {
        if (fs.existsSync(old)) {
          shell.writeShortcutLink(path.join(dir, 'Earshot.lnk'), { target: process.execPath, args: `"${__dirname}"`, cwd: ROOT, icon: ICON_ICO, iconIndex: 0, description: 'Live transcripts of your voice calls' });
          fs.unlinkSync(old);
        }
      } catch {}
    }
  }
  if (IS_WIN && fs.existsSync(ICON_PNG)) {
    tray = new Tray(nativeImage.createFromPath(ICON_PNG).resize({ width: 16, height: 16 }));
    tray.on('click', openAgain);
    tray.on('balloon-click', showMain);
    updateTray();
  }
  createDashboard(); opened = true;
  if (accountsLost && !HIDDEN) dialog.showMessageBox(dash, { type: 'warning', message: "Earshot couldn't read its list of accounts",
    detail: accountsHeld ? 'Another program was using the file. Earshot started with your main account only and keeps it offline. Quit Earshot and open it again to get your accounts back.' : `It started with your main account only, and keeps that account offline until you set its proxy again (or choose no proxy) in Settings > Accounts. The unreadable list is saved as ${accountsFile()}.damaged.` }).catch(() => {});
  createDiscord(mainAccount(), { show: appSettings().showCallWindowOnStart });
  // Listener accounts load when you use them; the test harness loads every account.
  if (TEST) for (const a of accounts) if (a.role !== 'main') createDiscord(a);
  startServer().then(() => { for (const a of accounts) if (winOf(a.id)) connect(a); });
  finishUpdate().catch((e) => console.log('update:', e && e.message));       // (asks; transcribing doesn't wait for the answer)
});
