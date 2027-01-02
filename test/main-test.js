// Pieces of the desktop app's main.js run on their own with fake windows and a fake server
// (nothing opens): what auto-join may join and click, a kick right after joining, a damaged
// list of stops, and restarting the server twice in a row.
//   node test/main-test.js        (MAIN=<file> tests another copy)
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm'), { EventEmitter } = require('events');
const DESKTOP = path.join(__dirname, '..', 'app', 'desktop');
const src = fs.readFileSync(process.env.MAIN || path.join(DESKTOP, 'main.js'), 'utf8');
let failed = 0;
const ok = (name, cond, extra) => { console.log((cond ? '  ok   ' : '  FAIL ') + name + (cond || extra === undefined ? '' : ' ' + JSON.stringify(extra))); if (!cond) failed++; };
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('main.js changed: ' + from); return src.slice(a, b); };
const SPEED = 50, quick = (f, ms) => setTimeout(f, ms / SPEED), sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const G = '900000000000000001', CH = '700000000000000001', OTHER = '700000000000000002';
const AUTO = cut('const CLICK_JOIN_JS', 'function openExternal');
// One signed-in account with one open, flagged channel; its page answers where it is.
function world({ here = null } = {}) {
  const wc = Object.assign(new EventEmitter(), { url: 'about:blank', clicks: 0, here, send() {}, getURL: () => wc.url,
    executeJavaScript: async (js) => { if (/__dtHook/.test(js)) return wc.here === undefined ? null : { ch: wc.here }; if (/join voice/i.test(js)) { wc.clicks++; if (wc.noButton) return false; } return true; } });
  const w = { webContents: wc, loads: [], isDestroyed: () => false, loadURL: async (u) => { w.loads.push(u); wc.url = u; quick(() => wc.emit('did-finish-load'), 100); } };
  const now = Date.now();
  const a = { id: 'l1', userId: '1', directory: [{ id: G, name: 'Stone Harbor', channels: [{ id: CH, name: 'Voice 4' }, { id: OTHER, name: 'Side room' }] }] };
  const r = { win: w, wsOpen: true, capturing: true, statusAt: now, status: { me: { id: '1' }, occ: [{ id: CH, count: 3, limit: 0 }] } };
  const c = { ...require('../app/desktop/autojoin'), console: { log() {} }, setTimeout: quick, clearTimeout, Date, JSON, Map, Set, Math, Object, Promise, URL, sleep: (ms) => new Promise((f) => quick(f, ms)),
    rt: new Map([['l1', r]]), R: () => r, winOf: () => w, accounts: [a], settings: { autoJoin: true }, paused: false, quitting: false, proxiesReady: true, channelFlags: { [CH]: { auto: true } },
    AUTOJOIN_MIN: 1, AUTOJOIN_ALONE: 60, AUTOJOIN_IDLE: 300, AUTOJOIN_COOLDOWN: 60000, AUTOJOIN_BLIP: 10000, AUTOJOIN_SETTLE: 8000, saved: 0,
    nameOf: () => 'Listener', clearJoinHint() {}, sendWatchList() {}, broadcast() {}, createDiscord() {}, discordUrl: (_a, p) => 'https://discord.com' + p,
    occOf: (s) => Object.fromEntries((s.occ || []).map((o) => [o.id, o])) };
  c.appSettings = () => c.settings; c.saveAutoStops = () => { c.saved++; };
  vm.createContext(c); vm.runInContext(AUTO + '\nthis.tick = autoJoinTick; this.click = CLICK_JOIN_JS; this.noteKicksNow = typeof noteKicksNow === "function" ? noteKicksNow : () => {}; this.afterSleep = typeof afterSleep === "function" ? afterSleep : () => {};', c);
  return { c, w, wc, r, a };
}
const settle = () => sleep(150);

async function joining() {
  let x = world(); x.c.tick(); await settle();
  ok('joins the open flagged channel', x.w.loads.length === 1 && x.w.loads[0].endsWith(CH) && x.wc.clicks === 1, [x.w.loads, x.wc.clicks]);
  x = world(); x.c.channelFlags = {}; x.c.tick(); await settle();
  ok('never a channel that isn\'t flagged', !x.w.loads.length && !x.wc.clicks);
  x = world({ here: OTHER }); x.c.tick(); await settle();
  ok('you joined a call since its last report: the page is left alone', !x.w.loads.length && !x.wc.clicks, x.w.loads);
  x = world(); x.wc.here = undefined; x.c.tick(); await settle();
  ok('a page that can\'t say where it is is left alone', !x.w.loads.length && !x.wc.clicks);
  for (const [what, change] of [['the flag', (y) => { y.c.channelFlags = {}; }], ['Auto', (y) => { y.c.settings.autoJoin = false; }], ['the whole app (paused)', (y) => { y.c.paused = true; }], ['the app itself (quitting)', (y) => { y.c.quitting = true; }],
    ['that server (taken out there)', (y) => { y.r.autoStop = { [G]: {} }; }]]) {
    x = world(); x.wc.once('did-finish-load', () => change(x)); x.c.tick(); await settle();
    ok(`turning off ${what} while the channel loads: no click`, x.w.loads.length === 1 && !x.wc.clicks, [x.w.loads.length, x.wc.clicks]);
  }
  x = world(); x.wc.once('did-finish-load', () => { x.wc.url = 'https://discord.com/channels/@me/5'; }); x.c.tick(); await settle();
  ok('ended up on another page: no click', !x.wc.clicks);
  x = world(); let opened = 0; x.c.createDiscord = () => opened++; x.c.winOf = () => null; x.c.tick(); const before = opened; x.c.quitting = true; x.c.tick(); await settle();
  ok('no window is opened while the app quits (it would never end)', before === 1 && opened === 1, [before, opened]);
  x = world(); x.c.proxiesReady = false; x.c.tick(); await settle();
  ok('nothing before every account\'s proxy is in place', !x.w.loads.length);
}
async function kicked() {
  const x = world(), now = Date.now();
  // It joined and was thrown out between two rounds: the reports in between said it was in.
  Object.assign(x.r, { autoTarget: CH, autoTargetAt: now - 3000, navAt: now - 3000, lastIn: { channelId: CH, guildId: G, at: now - 1000 } });
  x.c.tick(); await settle();
  ok('a kick right after joining stops auto-join in that server', !!x.r.autoStop?.[G] && x.c.saved > 0, x.r.autoStop);
  x.r.statusAt = Date.now(); x.c.tick(); await settle();
  ok('and it does not go back', !x.w.loads.length && !x.wc.clicks, x.w.loads);
}
function clicking() {
  const { c } = world();
  const click = (url, texts) => {
    const u = new URL(url), hit = [];
    const els = texts.map((t) => ({ textContent: t, getAttribute: () => null, click: () => hit.push(t) }));
    vm.runInNewContext(c.click(CH), { location: { pathname: u.pathname, search: u.search }, URLSearchParams, document: { querySelectorAll: () => els, querySelector: () => null } });
    return hit.join();
  };
  ok('clicks Join Voice on that channel\'s page', click(`https://discord.com/channels/${G}/${CH}`, ['Mute', 'Join Voice']) === 'Join Voice');
  ok('never Join Call (someone\'s private call)', click(`https://discord.com/channels/${G}/${CH}`, ['Join Call']) === '');
  ok('never on another channel\'s page', click(`https://discord.com/channels/${G}/${OTHER}`, ['Join Voice']) === '');
  ok('never touches the mute or deafen buttons', click(`https://discord.com/channels/${G}/${CH}`, ['Mute', 'Unmute', 'Deafen']) === '');
}
// The page tells the app things: only what makes sense is kept.
function ipc({ here = CH } = {}) {
  const on = {}, sent = [], saved = [];
  const kicks = []; const a = { id: 'l1', userId: '1', label: 'L', directory: [{ id: G, name: 'Stone Harbor', channels: [{ id: CH, name: 'Voice 4' }] }] };
  const r = { capturing: true, status: null, lastIn: null };
  const c = { ...require('../app/desktop/autojoin'), ...require('../app/desktop/store'), ipcMain: { on: (n, f) => { on[n] = f; } }, accountOfSender: () => a, R: () => r, winOf: () => null, paused: false,
    writeJson: (_f, d) => { saved.push(d); return true; }, namesFile: () => 'names.json', loadNames: () => ({}), saveAccounts: () => true, sendTo: (_a, m) => sent.push(m), inCallOf: (s) => !!s?.channel,
    broadcast() {}, buildMenu() {}, hello() {}, clearJoinHint() {}, nameOf: () => 'L', setTimeout: () => 0, Date, Buffer, ArrayBuffer, console: { log() {} }, inVoiceWhileWaiting() {}, noteKick: () => { kicks.push(r.lastIn.channelId); } };
  vm.createContext(c); vm.runInContext(cut("ipcMain.on('ct:hello'", 'setInterval(() => { for (const a of accounts) winOf'), c);
  return { on, sent, saved, a, r, kicks };
}
function pageMessages() {
  const x = ipc(), odd = (n, ...v) => v.every((y) => { try { x.on[n]({}, y); return true; } catch { return false; } });
  ok('odd values in the server list don\'t break it', odd('ct:directory', [null, 5, { id: 1, channels: 'x' }, { id: G, name: 'S', channels: [null, { id: 'bad' }, { id: CH, name: 'V' }] }]) && x.a.directory.length === 1 && x.a.directory[0].channels.length === 1, x.a.directory);
  x.on['ct:names']({}, { '111111111111111111': 'Al', __x: 'no', '222222222222222222': { a: 1 } });
  ok('only names for people are saved', JSON.stringify(x.saved) === '[{"111111111111111111":"Al"}]', x.saved);
  const pcm = new ArrayBuffer(8); x.on['ct:audio']({}, { pcm, user: '1' }); const heard = x.sent.length;
  x.r.capturing = false; x.on['ct:audio']({}, { pcm, user: '1' });
  ok('sound is sent on, but not from an account that isn\'t transcribing', heard === 1 && x.sent.length === 1, [heard, x.sent.length]); x.sent.length = 0; x.r.capturing = true;
  const viewBuf = new Int16Array([100, 200, 300, 400]).subarray(1, 3);
  x.on['ct:audio']({}, { pcm: viewBuf, user: '1' });
  const gotSlice = x.sent.length === 1 && Buffer.from(x.sent[0].pcm, 'base64').equals(Buffer.from(viewBuf.buffer, viewBuf.byteOffset, viewBuf.byteLength));
  x.sent.length = 0;
  x.on['ct:audio']({}, { pcm: new Uint8Array(600 * 1024), user: '1' });
  ok('ct:audio slices ArrayBufferView with byteOffset/byteLength and drops >512 KB chunks', gotSlice && x.sent.length === 0, [gotSlice, x.sent.length]);
  ok('sound that isn\'t sound is not sent on', odd('ct:audio', { pcm: 9e9, user: '1' }, { pcm: 'x', user: '1' }) && !x.sent.length, x.sent.length);
}
async function reloadedEmpty() {
  const x = world(), now = Date.now(), seen = (n, pageAgo) => Object.assign(x.r, { statusAt: Date.now(), pageAt: Date.now() - pageAgo, navAt: Date.now() - pageAgo, status: { me: { id: '1' }, occ: [{ id: CH, count: n, limit: 0 }, { id: OTHER, count: 5, limit: 0 }] } });
  x.c.channelFlags[OTHER] = { auto: true }; x.r.lastIn = { channelId: CH, guildId: G, at: now - 20000 };
  seen(0, 3000); x.c.tick(); await settle();
  ok('just reloaded and its channel looks empty: waits instead of going elsewhere', !x.w.loads.length && !!x.r.lastIn, x.w.loads);
  seen(3, 7000); x.c.tick(); await settle();
  ok('then goes back to that channel, not to a fuller one', x.w.loads.length === 1 && x.w.loads[0].endsWith(CH), x.w.loads);
  const y = world(); y.c.channelFlags[OTHER] = { auto: true };
  Object.assign(y.r, { lastIn: { channelId: CH, guildId: G, at: now - 30000 }, statusAt: Date.now(), pageAt: Date.now() - 9000, navAt: Date.now() - 9000, status: { me: { id: '1' }, occ: [{ id: CH, count: 0, limit: 0 }, { id: OTHER, count: 5, limit: 0 }] } });
  y.c.tick(); await settle();
  ok('really empty: picks another one', y.w.loads.length === 1 && y.w.loads[0].endsWith(OTHER), y.w.loads);
  const z = world(); Object.assign(z.r, { lastIn: { channelId: CH, guildId: G, at: now - 20000, outAt: now - 19000 }, statusAt: Date.now(), pageAt: Date.now() - 1000, navAt: Date.now() - 1000, status: { me: { id: '1' }, occ: [{ id: CH, count: 0, limit: 0 }] } });
  z.c.tick(); await settle(); ok('a kick is never put off by that', !!z.r.autoStop?.[G], z.r.autoStop);
}
function kickedThenReloaded() {
  const { classifyLeave } = require('../app/desktop/autojoin');
  const { on, r } = ipc(), me = (ch) => ({ me: { id: '1', self: { channelId: ch } }, channel: ch ? { id: ch, guild: G } : null, occ: [] });
  on['ct:hook-status']({}, me(CH)); if (!r.lastIn) return ok('a report puts the account in its channel', false, r);
  r.lastIn.at -= 5000; const before = { ...r.lastIn };
  // the page was told to reload but is still up, and still in voice when it reports; then the new page comes
  r.navAt = Date.now() - 3000; on['ct:hook-status']({}, me(CH)); r.navAt = r.pageAt = Date.now() + 1; on['ct:hook-status']({}, me(null));
  ok('a report from the old page during a slow reload doesn\'t make it a kick', classifyLeave({ lastIn: r.lastIn, navAt: r.navAt }) === 'reloaded', r.lastIn);
  Object.assign(r, { lastIn: before, navAt: 0, pageAt: 0 }); on['ct:hook-status']({}, me(null));
  ok('a kick, then a reload before the next check: still a kick', classifyLeave({ lastIn: r.lastIn, navAt: Date.now() + 1 }) === 'removed', r.lastIn);
}
// Quitting (or updating) before the next check: the kick is still remembered.
async function quitting() {
  const now = Date.now(), kick = (more) => { const x = world(); Object.assign(x.r, { lastIn: { channelId: CH, guildId: G, at: now - 3000, outAt: now - 1000 }, ...more }); x.c.noteKicksNow(); return !!x.r.autoStop?.[G] && x.c.saved > 0; };
  ok('a kick just before quitting is saved', kick({}));
  ok('also one right after auto-join put it there', kick({ autoTarget: CH, autoTargetAt: now - 5000 }));
  ok('and one out of a channel auto-join was about to leave', kick({ autoTarget: OTHER, autoTargetAt: now - 2000 }));
  const x = world(); x.r.lastIn = { channelId: CH, guildId: G, at: now }; x.c.noteKicksNow();
  ok('quitting while in a call stops nothing', !x.r.autoStop?.[G]);
}
async function kickedWhileMoving() {
  const x = world(); x.wc.once('did-finish-load', () => { x.r.lastIn = { channelId: OTHER, guildId: G, at: Date.now() - 50, outAt: Date.now() }; });
  x.c.tick(); await settle(); ok('kicked while auto-join is opening the next channel: no click', x.w.loads.length === 1 && !x.wc.clicks, [x.w.loads.length, x.wc.clicks]);
  x.r.statusAt = Date.now(); x.r.lastIn.outAt -= 10000; x.c.tick(); await settle(); ok('and it stops there', !!x.r.autoStop?.[G] && !x.wc.clicks, x.r.autoStop);
}
// The script that puts a new Electron in place on Windows, run with a pretend npm (Windows only).
function windowsUpdate() {
  const c = {}; vm.createContext(c); vm.runInContext(cut('const WIN_UPDATE', 'async function installUpdate') + '\nthis.make = WIN_UPDATE;', c);
  if (process.platform !== 'win32') { ok('Windows: the old Electron stays until the new one is there, and the folder comes from outside the script', c.make.indexOf('electron.exe goto done') < c.make.indexOf('ren node_modules node_modules.old') && c.make.includes('cd /d "%EARSHOT_DESKTOP%"')); return; }
  const { spawnSync } = require('child_process'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'José 100%OS% ear shot ')), bin = path.join(root, 'bin'), dir = path.join(root, 'desk top');
  const exe = path.join(dir, 'node_modules', 'electron', 'dist', 'electron.exe');
  const run = (npm) => {
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(exe, 'old'); fs.writeFileSync(path.join(dir, 'package.json'), '{}'); fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    fs.writeFileSync(path.join(bin, 'npm.cmd'), npm); fs.writeFileSync(path.join(root, 'u.cmd'), c.make);
    const env = { ...process.env, EARSHOT_DESKTOP: dir }; for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') { env[k] = bin + ';' + env[k]; }
    spawnSync('cmd.exe', ['/d', '/c', 'u.cmd'], { cwd: root, env, timeout: 90000 });
    return [fs.existsSync(exe) && fs.readFileSync(exe, 'utf8').trim(), fs.readdirSync(dir).sort().join()];
  };
  const stay = 'node_modules,package-lock.json,package.json';
  let r = run('@exit /b 1\r\n'); ok('Windows: no internet, the old Electron stays', r[0] === 'old' && r[1] === stay, r);
  r = run('@echo off\r\nmkdir node_modules\\electron\\dist\r\necho new>node_modules\\electron\\dist\\electron.exe\r\necho require("fs").writeFileSync("node_modules/electron/path.txt","x") >node_modules\\electron\\install.js\r\n');
  ok('Windows: downloaded whole, the new one takes its place', r[0] === 'new' && r[1] === stay, r);
  r = run('@echo off\r\nmkdir node_modules\\electron\\dist\r\necho new>node_modules\\electron\\dist\\electron.exe\r\necho process.exit(1) >node_modules\\electron\\install.js\r\n');
  ok('Windows: unpacked only partly, the old one stays', r[0] === 'old' && r[1] === stay, r);
  fs.rmSync(root, { recursive: true, force: true });
}
async function updating() {
  const noted = [], did = [], c = { updating: false, mayQuit: async () => true, asking: false, stayed: 0, agreed: false, quitAsked: false, noServer() {}, console: { log() {} }, writeJson: (f, d) => { noted.push({ ...d }); c.left = { ...d }; return true; }, readJson: (f) => ({ data: /parts/.test(f) ? c.parts : c.left }), ROOT: '/r', isObject: (x) => !!x, fs: { rmSync(f) { if (/parts/.test(f)) c.parts = null; else c.left = null; } }, path, SERVER_DIR: '/s', splash: (t, o) => { c.said = [t, o]; }, stopServer: async () => did.push('stop'), run: async () => 0, __dirname: '/x', IS_MAC: false, IS_WIN: false, quitting: false, paused: false, keepPause: (on) => did.push('paused ' + on), saveAgain: () => did.push('saved'), noteKicksNow: () => did.push('kicks'), app: { getPath: () => '/u', relaunch: () => did.push('relaunch'), exit: () => did.push('exit') } };
  vm.createContext(c); vm.runInContext(cut('async function relaunchAfterUpdate', '// ----------------------------------------------------------------- menu / tray') + '\nthis.go = relaunchAfterUpdate; this.finish = finishUpdate; this.retry = retryUpdate; this.state = () => updating;', c);
  await c.go({}); ok('an update saves a kick from while the server was down, before the app goes', did.indexOf('kicks') > did.indexOf('stop') && did.indexOf('kicks') < did.indexOf('relaunch') && did.indexOf('relaunch') < did.indexOf('exit'), did);
  const going = did.join(); c.updating = c.quitting = false; c.paused = true; did.length = 0; await c.go({}); c.paused = false;
  ok('transcribing is paused: that is noted before it restarts', !/paused/.test(going) && /paused true,saved,relaunch,exit$/.test(did.join()), [going, did]);
  // Windows, a new Electron: folders with an accent or a % reach the script whole, whatever code page cmd reads it in
  { const was = { ...c }; let file = null, env = null; Object.assign(c, { updating: false, quitting: false, IS_WIN: true, TEST: false, ROOT: 'C:\\José 100%OS%', __dirname: 'C:\\José 100%OS%\\app\\desktop', process: { env: { PATH: 'p' } }, fs: { ...c.fs, writeFileSync: (_f, t) => { file = t; } }, spawn: (_c, _a, o) => { env = o.env; return { unref() {} }; } });
    did.length = 0; await c.go({ app: true }); const ends = did.join();
    for (const k of ['IS_WIN', 'TEST', 'ROOT', '__dirname', 'process', 'fs', 'spawn']) { if (k in was) c[k] = was[k]; else delete c[k]; } c.left = null;
    ok('Windows: the update script is plain ASCII and gets its folders as they are', /^[\x00-\x7f]+$/.test(file || '') && file.includes('start "" /D "%EARSHOT_ROOT%" "%EARSHOT_EXE%" "%EARSHOT_DESKTOP%"') && env?.EARSHOT_ROOT === 'C:\\José 100%OS%' && env.EARSHOT_DESKTOP.startsWith(env.EARSHOT_ROOT) && /electron\.exe$/.test(env.EARSHOT_EXE) && env.PATH === 'p' && /exit$/.test(ends), [file, env, ends]); }
  // no internet: the server's new parts can't be downloaded
  c.updating = c.quitting = false; did.length = 0; c.run = async () => 1; await c.go({ deps: true });
  ok('parts that can\'t be downloaded: it says so and doesn\'t restart', !did.includes('relaunch') && !did.includes('exit') && /internet/.test(c.said?.[0]) && c.said[1].offerStart && c.left?.deps, [did, c.said, c.left]);
  c.updating = false; did.length = 0; c.run = async () => { did.push('install'); return 1; }; await c.go({});
  ok('a later update without new parts still gets the ones that are missing', did.includes('install') && c.left?.deps, [did, c.left]);
  c.updating = false; did.length = 0; let asked = 0; c.dash = {}; c.dialog = { showMessageBox: async () => { asked++; return { response: 0 }; } }; c.run = async () => { did.push('install'); return 0; };
  const again = await c.finish(); await settle();
  ok('the next start asks, and finishes it', again && asked === 1 && did.includes('install') && did.includes('exit') && !c.left, [did, c.left]);
  ok('and then there is nothing left to ask', !(await c.finish()) && asked === 1);
  // "Update now", then quit instead of "Restart now": only the server's own note says what is missing
  c.updating = c.quitting = false; did.length = 0; c.parts = { rebuild: true, app: false, deps: true };
  ok('quit without "Restart now": the next start asks too, and installs it', await c.finish() && (await settle(), asked === 2) && did.includes('install') && did.includes('exit') && !c.left && !c.parts, [asked, did, c.left, c.parts]);
  c.updating = c.quitting = false; did.length = 0; c.parts = { rebuild: true, app: false, deps: false };
  ok('nothing to ask when only the Mac app changed and this isn\'t a Mac', !(await c.finish()) && asked === 2 && !c.parts, [asked, c.parts]);
  c.quitting = c.updating = false; c.parts = { deps: true }; let answer; c.dialog = { showMessageBox: () => { asked++; return new Promise((r) => { answer = r; }); } };
  const one = c.finish(), two = c.finish(); ok('asked once at a time', !(await two) && asked === 3, asked); answer({ response: 1 }); await one; asked--;
  c.quitting = c.updating = false; c.parts = { app: true, deps: false }; c.dialog = { showMessageBox: async () => { asked++; return { response: 1 }; } };
  ok('"Later" keeps the note for the next start', !(await c.finish()) && asked === 3 && !!c.parts, [asked, c.parts]); c.parts = null;
  // You quit while the update installs: it isn't opened again, and what is missing is still noted.
  const quits = async (opts, code, mac = false) => { const was = c.IS_MAC; Object.assign(c, { quitting: false, updating: false, said: null, left: null, IS_MAC: mac, TEST: false, path, process: { env: {} }, run: async () => { did.push('install'); c.quitting = true; return code; } }); c.spawn = () => { did.push('open'); return { unref() {} }; }; did.length = 0; await c.go(opts); c.IS_MAC = was; return [did.join(), c.left, c.said]; };
  const again1 = (d) => /relaunch|exit|open/.test(d);
  const stop = c.stopServer; for (const [name, opts, mac, win] of [['the Mac', { deps: true, rebuild: true, app: true }, true, false], ['Windows', { deps: true, app: true }, false, true], ['an update of the code only', {}, false, false]]) {
    c.stopServer = async () => { did.push('stop'); c.quitting = true; }; c.IS_WIN = win; const p = await quits(opts, 0, mac); c.stopServer = stop; c.IS_WIN = false;
    ok(`quitting while the server stops for an update (${name}): nothing is installed, all of it is noted`, p[0] === 'stop' && Object.keys(opts).every((k) => p[1]?.[k]) && !p[2] && !!p[1] === !!Object.keys(opts).length, p); }
  { const w = c.IS_WIN; c.IS_WIN = true; const p = await quits({ deps: true, app: true }, 1); c.IS_WIN = w; ok('Windows, quitting while the parts fail to install: both are still noted', p[0] === 'stop,install' && p[1]?.deps && p[1]?.app && !p[2], p); }
  let q = await quits({ deps: true, app: true }, 0); ok('quitting while the server\'s parts install: not opened again, the rest is noted', !again1(q[0]) && q[1]?.app && !q[1]?.deps, q);
  q = await quits({ deps: true }, 1); ok('quitting while they fail to: nothing is said over the closing window, and they are still noted', !again1(q[0]) && !q[2] && q[1]?.deps, q);
  q = await quits({ rebuild: true }, 0, true); ok('quitting while the Mac app is rebuilt: the new one isn\'t opened', !again1(q[0]) && q[0].includes('install'), q);
  q = await quits({ rebuild: true, app: true }, 1, true); ok('quitting while the rebuild fails: nothing is said, and it is still noted', !again1(q[0]) && !q[2] && q[1]?.rebuild && q[1]?.app, q);
  // Both the Mac app and its packages changed, with the same Electron: only the app's own version says that it was rebuilt.
  { const was = [c.IS_MAC, c.fs, c.dialog]; let shown = 0; c.dialog = { showMessageBox: async () => { shown++; return { response: 1 }; } }; c.process = { versions: { electron: '9' } }; c.require = () => ({ devDependencies: { electron: '9' } }); c.fs = { ...c.fs, readFileSync: () => '1.2.3\n' };
    const start = async (mac, built, left) => { Object.assign(c, { quitting: false, updating: false, IS_MAC: mac, parts: null, left }); c.app.getVersion = () => built; shown = 0; await c.finish(); return [shown, !!c.left]; };
    const s = [await start(true, '1.2.2', { rebuild: true, app: true }), await start(true, '1.2.3', { rebuild: true, app: true }), await start(true, '1.2.3', { rebuild: true, app: true, deps: true }), await start(false, '1.2.2', { app: true })];
    ok('the rebuild broke off: it asks to finish it, though Electron is the right one', s[0].join() === '1,true', s); ok('it finished after you quit: nothing to ask', s[1].join() === '0,false', s);
    ok('but the server\'s parts are still asked for', s[2].join() === '1,true', s); ok('Windows: the right Electron is enough', s[3].join() === '0,false', s);
    [c.IS_MAC, c.fs, c.dialog] = was; c.left = null; delete c.require; }
  // The rebuild fails: what the build script said is passed on, and it writes to a file (it goes on if you quit).
  { const was = c.fs; let text = 'npm noise\nCouldn\'t put the new app in /A & <B>.\nThe one you had is still there.\n', io = null; const fails = async () => { Object.assign(c, { quitting: false, updating: false, IS_MAC: true, TEST: false, said: null, run: async (_c, _a, o) => { io = o?.stdio; return 1; } }); await c.go({ rebuild: true }); return c.said; };
    c.fs = { ...was, openSync: () => 7, closeSync() {}, readFileSync: () => text }; const a = await fails(); text = 'npm error ENOTFOUND\n'; const b = await fails(), wrote = io?.join(); c.fs = { ...was, openSync() { throw new Error('full'); } }; const d = await fails();
    ok('a failed rebuild says why, in the build\'s own words', /rebuild failed\. Couldn't put the new app in \/A &amp; &lt;B&gt;\. The one you had is still there\. The log has the details\.$/.test(a?.[0]) && a[1].offerStart && a[1].offerUpdate && a[1].offerLog === 'build' && wrote === 'ignore,7,7', [a, wrote]);
    text = "Couldn't resolve the address\nCouldn't put the new app in /" + 'a'.repeat(1968) + '😀😀😀😀.\n'; c.fs = { ...was, openSync: () => 7, closeSync() {}, readFileSync: () => text }; const e = await fails(); ok('not a tool\'s line that begins alike, and a long one is never cut through a character', /failed\. Couldn't put/.test(e?.[0]) && e[0].isWellFormed() && e[0].includes('😀'), e?.[0].slice(-120)); c.fs = was;
    ok('or where to look when only its tools said something', /The log says why/.test(b?.[0]) && b[1].offerLog === 'build' && !d[1].offerLog && !/npm/.test(b[0]) && /in a terminal/.test(d?.[0]), [b, d]); c.fs = was; c.IS_MAC = false; c.left = null; }
  // "Try the update again" goes on with what the failed one was to install, without quitting first.
  { const parts = async (code) => { did.push('install'); return code; }; Object.assign(c, { quitting: false, updating: false, left: null, parts: null, broadcast() {}, run: () => parts(1) }); did.length = 0; await c.go({ deps: true, app: true }); const f = c.said;
    ok('an update that failed can be tried again, and says that it is asked for later too', f[1].offerUpdate && f[1].offerStart && /working\? You can also start the server and finish the update later/.test(f[0]), f);
    did.length = 0; c.run = () => parts(1); const a = c.retry(), b = c.retry(); await a; await b; ok('pressed twice: tried once', did.filter((x) => x === 'install').length === 1 && c.said[1].offerUpdate, did);
    c.left = null; did.length = 0; c.run = () => parts(0); await c.retry(); ok('it works this time: installed, and opened again', did.includes('install') && did.includes('exit') && !c.left, [did, c.left]);
    Object.assign(c, { quitting: false, updating: false, run: async () => { throw new Error('no <b> & such.'); } }); await c.go({ deps: true }); ok('what went wrong is shown as text', /finish: no &lt;b&gt; &amp; such\. You can/.test(c.said[0]), c.said);
    // Only what is still missing is tried again: what is in already may need the internet, which can be gone by now.
    const was = [c.fs, c.IS_MAC, c.IS_WIN, c.spawn], left = () => Object.keys(c.left || {}).filter((k) => c.left[k]).join(), go = async (o, run) => { Object.assign(c, { quitting: false, updating: false, left: null, parts: null, run }); did.length = 0; await c.go(o); };
    let builds = 1; const mac = async (cmd, a) => { const b = /build\.sh/.test(a.join(' ')); did.push(b ? 'build' : 'uv'); return b ? builds : 0; };
    Object.assign(c, { IS_MAC: true, TEST: false, process: { env: {} }, spawn: () => { did.push('open'); return { unref() {} }; }, fs: { ...c.fs, openSync: () => 7, closeSync() {}, readFileSync: () => '' } });
    await go({ rebuild: true, deps: true, app: true }, mac); const l1 = [did.join(), left()]; did.length = 0; await c.retry(); const l2 = [did.join(), left()]; builds = 0; did.length = 0; await c.retry();
    ok('the server\'s parts are in and the rebuild failed: only the rebuild is tried again', l1.join() === 'stop,uv,build,rebuild,app' && l2.join() === 'stop,build,rebuild,app' && /^stop,build,kicks,saved,open,exit$/.test(did.join()) && !left(), [l1, l2, did]);
    let throws = true; c.spawn = () => { if (throws) throw new Error('no'); did.push('open'); return { unref() {} }; }; c.app.relaunch = () => did.push('relaunch'); await go({ rebuild: true }, mac); const o1 = left(); did.length = 0; await c.retry();
    ok('the app is rebuilt but couldn\'t be opened: it isn\'t built again', !o1 && !/build/.test(did.join()) && did.includes('relaunch'), [o1, did]);
    Object.assign(c, { IS_MAC: false, IS_WIN: true, app: { ...c.app, getPath: () => '/t' }, fs: { ...c.fs, writeFileSync() { if (throws) throw new Error('full'); } } }); await go({ deps: true, app: true }, mac); const w1 = [did.join(), left()]; throws = false; did.length = 0; await c.retry();
    ok('Windows: the same', w1.join() === 'stop,uv,kicks,saved,app' && /^stop,kicks,saved,open,exit$/.test(did.join()), [w1, did]);
    Object.assign(c, { IS_WIN: false }); throws = true; c.app.relaunch = () => { if (throws) throw new Error('Really? \n'); did.push('relaunch'); }; await go({ deps: true }, mac); const r1 = [did.join(), left(), c.said[0]]; throws = false; did.length = 0; await c.retry();
    ok('all is in, only the restart failed: only that is tried again', r1[0] === 'stop,uv,kicks,saved' && !r1[1] && /finish: Really\? You can also start the server and go on without it/.test(r1[2]) && /^stop,kicks,saved,relaunch,exit$/.test(did.join()) && !left(), [r1, did]);
    [c.fs, c.IS_MAC, c.IS_WIN, c.spawn] = was; Object.assign(c, { left: null, updating: false }); await go({ deps: true }, () => parts(1));
    c.quitting = true; did.length = 0; await c.retry(); ok('not while it quits', !did.length, did); Object.assign(c, { quitting: false, left: null }); }
  c.quitting = false;
  c.updating = false; c.app.relaunch = () => { throw new Error('disk full'); }; did.length = 0; await c.go({}).catch(() => {});
  const threw = [c.state(), [...did], c.said];
  Object.assign(c, { IS_MAC: true, run: async () => 1, path, ROOT: '/x', process: { env: {} } }); c.said = null; did.length = 0; await c.go({ rebuild: true });
  ok('so does a failed rebuild', !did.includes('exit') && c.state() === false && /rebuild failed/.test(c.said?.[0]) && c.said[1].offerStart, [did, c.said]);
  did.splice(0, 9, ...threw[1]); c.said = threw[2];
  ok('an update that fails says so, and Start works again', !did.includes('exit') && c.state() === false && /didn't finish: disk full\. You can also start the server and go on without it\.$/.test(c.said?.[0]) && c.said[1].offerStart && c.said[1].offerUpdate, [did, c.said]);
}
// Paused means nothing is transcribed until you resume: an update that restarts the app doesn't resume it.
async function pauseKept() {
  let disk = null;
  const start = (was) => {
    const c = { path, app: { getPath: () => '/u' }, isObject: (x) => !!x, readJson: () => ({ data: disk && { ...disk } }), writeJson: (f, d) => { disk = { ...d }; return true; }, keepTrying: (_s, done) => done,
      stopsUnread: false, rt: new Map(), saveAutoStops() {}, setTimeout() {}, broadcast() {}, buildMenu() {}, TEST: true, IS_WIN: false, paused: false };
    vm.createContext(c); vm.runInContext(cut('const APP_DEFAULTS', '// An account is in a call while Auto waits') + cut('function setPaused', '// ----------------------------------------------------------------- windows')
      + '\nthis.pause = setPaused; this.keep = keepPause; this.still = stillPaused; this.set = setAppSetting; this.shown = appSettings;', c);
    c.still(); return c;
  };
  let c = start(); ok('a first start transcribes, and nothing is written for it', !c.paused && !disk, disk);
  c.set('autoJoin', true); c.pause(true); c = start(); ok('paused, quit and opened again by you: it transcribes', !c.paused, disk);
  c.pause(true); c.keep(true); c = start(); ok('paused when an update restarts it: it stays paused', c.paused && c.shown().autoJoin && !('stayPaused' in c.shown()), disk);
  c = start(); ok('only over that one restart', !c.paused && c.shown().autoJoin, disk);
}
// Changes the disk refuses: the dashboard names them, and quitting asks first.
async function unsavedQuit() {
  // answers: a button, or 'wait' (nobody answers: the question ends as Electron does it, with cancelId, when its signal fires)
  const go = async (answers, { freeAt = 99, hidden = false, during = () => {}, held = false, then = 'go', stopping = null } = {}) => {
    const asked = [], did = [], on = {}; let full = true;
    const c = { HIDDEN: hidden, BrowserWindow: { getAllWindows: () => [] }, quitting: false, updating: false, accountsHeld: held, setInterval() {}, setTimeout: (f, ms) => (ms >= 10000 ? (ms === 60000 ? quick(f, 1000) : 0) : setTimeout(f, 0)), clearTimeout, broadcast: () => did.push('told'), console: { log() {} }, AbortController,
      noteKicksNow() {}, noServer: () => did.push('noServer'), syncer: null, stopServer: async () => { did.push('stop'); c.stopping?.(); }, installUpdate: async () => did.push('install'), splash() {}, showMain: () => did.push('shown'), dash: { isDestroyed: () => false, isMinimized: () => false },
      app: { quit: () => did.push('quit'), exit() {}, on: (n, f) => { on[n] = f; } },
      dialog: { showMessageBox: (w, o) => { asked.push({ parent: w === c.dash, quitting: c.quitting, ...o }); during(c, on, did); if (asked.length >= freeAt) full = false; const a = answers.shift();
        return a === 'wait' ? new Promise((r) => o.signal.addEventListener('abort', () => r({ response: o.cancelId }))) : Promise.resolve({ response: a }); } } };
    vm.createContext(c); vm.runInContext(cut('const unsaved = ', 'const accountsFile') + cut('let asking = false', '// ----------------------------------------------------------------- lifecycle') + cut("app.on('before-quit'", "app.on('web-contents-created'") + cut('async function relaunchAfterUpdate', 'const updateFile')
      + '\nfunction saveChannelFlags() { keepTrying(saveChannelFlags, this.fits()); } function saveSettings() { keepTrying(saveSettings, this.fits()); } function saveAccounts() { keepTrying(saveAccounts, false); }'
      + '\nthis.go = quit; this.update = () => relaunchAfterUpdate({}); this.names = unsavedNames; this.wait = accountsWait; this.stayed = () => stayed; this.start = () => { saveChannelFlags(); saveSettings(); }; this.accts = saveAccounts;', c);
    c.fits = () => !full; if (stopping) c.stopping = () => stopping(c); if (held) c.accts(); else c.start(); await sleep(5); const names = [...c.names()], reopen = c.wait(); await c[then](); return { asked, did, names, reopen, quitting: c.quitting, on, update: () => c.update(), stayed: c.stayed() };
  };
  const ended = (x) => x.did.slice(-2).join() === 'stop,quit';
  let x = await go([2]); ok('what can\'t be saved is named for the dashboard', x.names.join() === 'the channels you flagged,the app settings' && x.did[0] === 'told', x.names);
  ok('quitting asks first, and Keep Earshot open keeps it running', x.asked.length === 1 && /the channels you flagged and the app settings\./.test(x.asked[0].detail) && !x.did.includes('stop') && !x.quitting, x);
  ok('nothing is held up while it asks, and the question belongs to the window', x.asked[0].quitting === false && x.asked[0].parent && x.did.includes('shown'), x.asked);
  x = await go([0, 0], { freeAt: 1 }); ok('Try again quits once it is saved', x.asked.length === 1 && ended(x), x.did);
  x = await go([0, 1]); ok('Quit anyway quits', x.asked.length === 2 && ended(x), x.did);
  x = await go(['wait']); ok('no answer (the computer shuts down): it quits', x.asked.length === 1 && ended(x), x.did);
  let held = 0; const again = (c, on) => { on['before-quit']({ preventDefault: () => held++ }); };
  x = await go([2], { during: again }); ok('quitting again while it asks: no second question, and it doesn\'t quit unasked', held === 1 && x.asked.length === 1 && !x.did.includes('quit'), [held, x.did]);
  x = await go([1]); let stop = 0; x.on['before-quit']({ preventDefault: () => stop++ }); ok('and once everything is saved, the app may go', stop === 0 && ended(x), [stop, x.did]);
  x = await go([], { hidden: true }); ok('the test harness isn\'t asked', !x.asked.length && ended(x), x.did);
  x = await go([], { held: true }); ok('accounts that only save after a restart: said so, and quitting doesn\'t ask', !x.asked.length && x.reopen && !x.names.length && ended(x), x);
  x = await go([2], { then: 'update' }); ok('restarting for an update asks too', x.asked[0]?.buttons[1] === 'Restart anyway' && !x.did.includes('install'), x.did);
  x = await go(['wait'], { then: 'update', during: again }); await sleep(20); ok('quitting while the update asks, and nobody answers: it quits, once, and doesn\'t update', !x.did.includes('install') && x.asked.length === 1 && ended(x), x.did);
  x = await go([2, 2], { then: 'update', during: again }); await sleep(20); ok('Keep Earshot open keeps it open then too', !x.did.includes('stop') && x.asked.length === 1, x.did);
  x = await go([2, 1], { during: (c, on, did) => { if (!did.includes('twice')) { did.push('twice'); again(c, on); } } }); await x.update(); ok('a second quit you then took back doesn\'t end a later update', x.did.includes('install') && !x.did.includes('quit'), x.did);
  const twice = (c, on) => { again(c, on); c.update(); };
  x = await go([1], { then: 'update', during: twice }); await sleep(20); ok('quit and then Restart again while it asks: it still quits, and doesn\'t update', !x.did.includes('install') && x.asked.length === 1 && ended(x), x.did);
  x = await go([1, 1], { stopping: (c) => c.update() }); await sleep(20); ok('Restart pressed while it is quitting: no second question, no update, and it quits', x.asked.length === 1 && !x.did.includes('install') && ended(x), [x.asked.length, x.did]);
  x = await go([2], { then: 'update' }); ok('a restart that didn\'t happen is counted, for its button', x.stayed === 1, x.stayed);
  x = await go([2], { during: (c) => c.update() }); ok('so is one asked for while quitting asks', x.stayed === 1 && x.asked.length === 1 && !x.did.includes('install'), [x.stayed, x.did]);
  x = await go([1], { then: 'update' }); ok('one that happens isn\'t', x.stayed === 0, x.stayed);
  const c1 = await go([2]); ok('the question fits one thing as well as several', !/\bthem\b|\bthe files\b/.test(c1.asked[0].detail) && /the unsaved changes are lost\.$/.test(c1.asked[0].detail), c1.asked[0].detail);
  x = await go([1], { then: 'update' }); ok('Restart anyway goes on with it', x.did.includes('install'), x.did);
}
// While it quits, nothing new appears in the window, and no server is started.
async function closingWindow() {
  const loads = [], c = { quitting: false, stoppedByUser: true, updating: false, startGen: 0, BASE: 'http://127.0.0.1:1/', BG: {}, encodeURIComponent, dash: { isDestroyed: () => false, loadURL: async (u) => { loads.push(decodeURIComponent(u)); } } };
  vm.createContext(c); vm.runInContext(cut('const SPLASH = ', 'function windowBg') + cut('const noServer = ', 'let starting = null') + cut('// The dashboard, or what there', '// Its page didn')
    + '\nlet server = null, stopping = null, launching = 0, starting = null; this.set = (s) => { server = s; stopping = s; }; this.open = openDashboard; this.show = showDashboard; this.splash = splash;', c);
  c.set({}); c.open(); ok('Reload Dashboard while the server stops: it says so', loads.length === 1 && /Stopping the server/.test(loads[0]), loads.length);
  c.quitting = true; c.open(); c.set(null); c.open(); c.show(); ok('but not while Earshot quits: the window stays as it is', loads.length === 1, loads.length);
  c.quitting = false; const btn = (o) => { c.splash('x', o); return [...loads.at(-1).matchAll(/<button( class="p")? onclick="ctApp\.server\('([^']*)'\)">([^<]*)/g)].map((m) => (m[1] ? '*' : '') + m[2] + ':' + m[3]).join(); };
  const b = [btn({ offerStart: true, offerLog: true }), btn({ error: true, offerStart: true, offerUpdate: true, offerLog: 'build' })];
  ok('the buttons after a failed update: try again first, then the server and the build\'s log', b[0] === '*start:Start server,log:Open the log' && b[1] === '*try-update:Try the update again,start:Start server,build-log:Open the log', b);
  const on = {}, did = [], h = { ipcMain: { on: (n, f) => { on[n] = f; } }, fromDash: (e) => e === 1, startServer: () => did.push('start'), stopServer() {}, restartServer() {}, openLog: () => did.push('log'), retryUpdate: () => did.push('again'), buildLog: () => '/r/app-build.log', shell: { openPath: (f) => did.push(f) } };
  vm.createContext(h); vm.runInContext(cut("ipcMain.on('ct:server'", "ipcMain.handle('ct:save'"), h); for (const a of ['start', 'log', 'try-update', 'build-log', 'constructor']) on['ct:server'](1, a); on['ct:server'](2, 'try-update');
  ok('and each does what it says, for the dashboard only', did.join() === 'start,log,again,/r/app-build.log', did);
}
// Quit, and opened again before it was gone: it comes back by itself, once.
async function openedAgain() {
  const on = {}, did = []; let free; const win = (name, full) => ({ isFullScreen: () => full, hide: () => did.push('hide ' + name) });
  const c = { quitting: false, opened: true, IS_WIN: false, setTimeout() {}, console, mayQuit: async () => true, asking: false, agreed: false, quitAsked: false, saveAgain: () => did.push('saved'), noteKicksNow() {}, syncer: null, stopServer: () => { did.push('stop'); return new Promise((r) => { free = r; }); },
    BrowserWindow: { getAllWindows: () => [win('a', false), { isFullScreen() { throw new Error('gone'); } }, win('b', true), win('c', false)] }, dash: { isDestroyed: () => false, show: () => did.push('show'), focus() {} },
    app: { quit: () => did.push('quit'), exit() {}, relaunch: () => did.push('relaunch'), on: (n, f) => { on[n] = f; } } };
  vm.createContext(c); vm.runInContext(cut('let opened = false;', '// ----------------------------------------------------------------- update relaunch').replace('let opened = false;', '') + cut('let mayGo = false', "app.on('web-contents-created'") + '\nthis.go = quit;', c);
  on['second-instance'](); on.activate(); ok('opened again while it runs: its window comes up', did.join() === 'show,show', did); did.length = 0;
  const q = c.go(); await settle(); ok('quitting: the windows go at once, before the server has stopped (not a full-screen one)', did.join() === 'hide a,hide c,stop', did);
  on['second-instance'](); on.activate(); on['second-instance'](); ok('opened again meanwhile: it starts anew afterwards, once, and no window comes up', did.filter((x) => x === 'relaunch').length === 1 && !did.includes('show'), did);
  free(); await q; ok('and it still saves and quits first', did.slice(-2).join() === 'saved,quit', did);
  const c2 = { ...c }; did.length = 0; c2.quitting = false; vm.createContext(c2); vm.runInContext(cut('let mayGo = false', '// ----------------------------------------------------------------- lifecycle') + '\nthis.go = quit;', c2); const q2 = c2.go(); await settle(); free(); await q2; ok('not opened again: it just quits', !did.includes('relaunch') && did.at(-1) === 'quit', did);
}
// The menus and the Windows tray, built and clicked as they are, before and while Earshot quits.
async function menusWhileQuitting() {
  const did = [], menus = {}, made = [], settled = () => did.splice(0).join();
  class Win extends EventEmitter { constructor(name) { super(); this.name = typeof name === 'string' ? name : 'new'; made.push(this); this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, send: (_c, x) => did.push(x), isLoading: () => false, getURL: () => 'http://127.0.0.1:1/', executeJavaScript: (j) => { if (this.dead) throw new TypeError('Object has been destroyed'); did.push(/openSettings/.test(j) ? 'settings' : /openTranscribe/.test(j) ? 'channels' : /!window\.dialogOpen\?\.\(\).*showView\?\.\('calls'/.test(j) ? 'calls' : 'js'); return Promise.resolve(); } }); }
    isDestroyed() { return !!this.dead; } destroy() { this.dead = true; } show() { did.push('show ' + this.name); } showInactive() { did.push('show ' + this.name); } focus() {} hide() {} async loadURL() {} async loadFile() {} }
  const main = { id: 'm', role: 'main' }, disc = new Win('discord'), dash = new Win('dash'), tray = { on: (n, f) => { menus[n] = f; }, setToolTip() {}, setContextMenu: (m) => { menus.tray = m; } };
  const c = { BrowserWindow: Win, IS_MAC: false, IS_WIN: true, TEST: false, process: { env: {} }, quitting: false, opened: true, dash, tray: null, server: {}, paused: false, accounts: [main], BASE: 'http://127.0.0.1:1/', path, __dirname: '/x', ROOT: '/r', ICON_PNG: 'i.png', fs: { existsSync: () => true }, shell: {}, rt: new Map(), setTimeout, encodeURIComponent,
    Tray: function () { return tray; }, nativeImage: { createFromPath: () => ({ resize: () => ({}) }) }, Menu: { buildFromTemplate: (t) => t, setApplicationMenu: (m) => { menus.app = m; } }, app: { relaunch: () => did.push('relaunch') }, icon: () => undefined, openExternal() {}, isDashUrl: () => true, appState: () => ({}), splash() {},
    accountSummary: () => ({}), mainAccount: () => main, acct: () => main, winOf: () => c.disc, disc, createDiscord: () => { did.push('made a window'); return new Win(); }, nameOf: () => 'L', addAccount: () => did.push('added'), setMuted() {}, setPaused() {}, startServer() {}, stopServer() {}, restartServer() {}, openLog() {}, openDashboard() {}, quit() {} };
  vm.createContext(c); vm.runInContext(cut('let opened = false;', '// ----------------------------------------------------------------- update relaunch').replace('let opened = false;', '') + cut('function reveal', 'function windowBg') + 'function windowBg() {}\n' + cut('const shareWins = new Map()', 'async function sourceFor') + cut('function pickShareSource', 'const fromPicker') + cut('async function showDiscord', '// ---- adding, removing') + cut('function askNewAccount', 'async function addAccount') + cut('function createDashboard', 'function chromeUserAgent')
    + cut('function buildMenu', '// Something the disk still') + '\n' + '{' + cut('    tray = new Tray(', '  createDashboard(); opened = true;') + '\nbuildMenu(); this.pick = pickShareSource; this.share = openShareView; this.make = createDashboard;', c);
  const item = (m, label) => m.flatMap((x) => x.submenu || [x]).find((x) => x.label === label).click({}), tried = (f) => { f(); return settled(); }, again = () => { vm.runInContext('reopening = false', c); };
  const run = [tried(() => menus.click()), tried(() => item(menus.tray, 'Open Earshot')), tried(() => item(menus.app, 'Show Dashboard')), tried(() => item(menus.app, 'Show Discord')), tried(() => item(menus.tray, 'Open Discord'))];
  ok('the tray icon and both menus bring up their window (and CmdOrCtrl+1 switches to Calls)', run.join() === 'show dash,show dash,show dash,calls,show discord,show discord', run);
  const pages = [tried(() => item(menus.tray, 'Settings…')), tried(() => item(menus.app, 'Settings…')), tried(() => item(menus.app, 'Transcribe a Channel…'))];
  ok('Settings and Transcribe a Channel open in the dashboard', pages.join() === 'show dash,settings,show dash,settings,show dash,channels', pages);
  // windows that were opened just before, and finish loading only now
  c.make(); const late = made.at(-1); c.pick(main); const picker = made.at(-1); c.share(); const share = made.at(-1); const before = made.length; c.dash = dash;
  c.quitting = true; late.emit('ready-to-show'); picker.emit('ready-to-show'); share.webContents.emit('did-finish-load'); const popped = settled(); ok('a window that finishes loading while Earshot quits doesn\'t pop up again', !popped, popped); vm.runInContext('picker = null; shareWins.clear()', c);
  for (const [name, f] of [['a click on the tray icon', () => menus.click()], ['Open Earshot in its menu', () => item(menus.tray, 'Open Earshot')], ['Show Dashboard', () => item(menus.app, 'Show Dashboard')]]) { again(); f(); f(); const d = settled(); ok(`${name} while Earshot quits: it starts again afterwards, once`, d === 'relaunch', d); }
  dash.dead = true; again(); item(menus.app, 'Show Dashboard'); ok('Show Dashboard while quitting with destroyed window only relaunches', settled() === 'relaunch'); dash.dead = false;
  for (const l of ['Show Discord', 'Add Account…', 'Create a New Discord Account…', 'Open Shared View (for screen sharing)']) item(menus.app, l); item(menus.tray, 'Open Discord'); c.disc = null; item(menus.tray, 'Open Discord');
  const nothing = [await Promise.race([c.pick(main), sleep(50)]), await Promise.race([c.share(), sleep(50)])], d = settled(); ok('nothing else opens a window then, which would hold up quitting', !d && made.length === before && nothing.every((x) => x === null), [d, made.length - before, nothing]);
  for (const gone of [false, true]) { dash.dead = gone; item(menus.tray, 'Settings…'); item(menus.app, 'Settings…'); item(menus.app, 'Transcribe a Channel…'); }
  dash.dead = false; const left = settled(); ok('Settings and Transcribe a Channel do nothing then, also once the dashboard is gone', !left, left);
  c.quitting = false; c.make(); made.at(-1).emit('ready-to-show'); ok('and otherwise a new window comes up once it has loaded', settled() === 'show new');
  const shows = src.split('\n').filter((l) => /\.show(Inactive)?\(\)/.test(l) && !/^function showMain|^  notice\.show/.test(l)); ok('no window is shown past that check', !shows.length, shows);
  // an account whose proxy is still being set when you quit
  let set; const a = { quitting: false, Date, accounts: [main], String, parseProxy: () => ({ ok: true }), applyProxy: () => new Promise((r) => { set = r; }), saveAccounts: () => did.push('saved'), createDiscord: () => did.push('window'), mainAccount: () => main, useRelay: (id, r) => did.push(r === null && /^acct-/.test(id) ? 'relay closed' : 'relay?') };
  vm.createContext(a); vm.runInContext(cut('async function addAccount', '  const c = cleanCreds') + '}\nthis.add = addAccount;', a); const adding = a.add('signin', { value: 'h:1' }); await settle(); a.quitting = true; set({ ok: true }); const res = await adding;
  const after = settled(); ok('an account being added when you quit isn\'t added half, and its proxy connection is closed', /quitting/.test(res?.error) && a.accounts.length === 1 && after === 'relay closed', [res, after]);
  set = null; const no = await Promise.race([a.add('signin', { value: 'h:1' }), sleep(50)]); ok('one added after that isn\'t even started', /quitting/.test(no?.error) && !set && !did.length, [no, did]);
  const tc = { quitting: true, accounts: [main], rt: new Map(), accountSummary: () => ({}), R: () => { did.push('planned'); return {}; }, noteKick() {}, discordUrl: () => '', winOf: () => disc, createDiscord: () => did.push('window'), showJoinHint() {}, showDiscord: () => did.push('window'), reveal: () => did.push('window'), broadcast() {}, nameOf: () => 'L', Date, setTimeout };
  main.directory = [{ id: 'g' }]; vm.createContext(tc); vm.runInContext(cut('function transcribeChannel', 'const JOIN_CSS') + '\nthis.go = transcribeChannel;', tc);
  const t1 = tc.go('g', CH), none = settled(); tc.quitting = false; const tBad = tc.go('g', 'bad'); const t2 = tc.go('g', CH); ok('Transcribe a Channel opens nothing while Earshot quits, rejects bad channel ids, and otherwise opens its window', /quitting/.test(t1.error) && !none && /doesn't look right/.test(tBad.error) && t2.account === 'm' && settled() === 'planned,window', [t1, none, tBad, t2]);
}
// You quit while Earshot is still starting: no window, question or server comes after that.
async function quitWhileStarting() {
  const start = async (when) => {
    const did = []; let free = [], ready; const note = (n) => () => did.push(n), two = [{ id: 'm', role: 'main' }, { id: 'l', role: 'listener' }];
    const c = { app: { whenReady: () => ({ then: (f) => { ready = f(); } }) }, session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } }, powerMonitor: { on() {} }, afterSleep() {}, powerSaveBlocker: { start() {} }, loadAccounts: () => two, accounts: [], saveAccounts() {}, startSync() {}, loadChannelFlags() {}, loadAutoStops() {}, stillPaused: () => { c.pauseAt = did.length; },
      applyProxy: (a) => { did.push('proxy ' + a.id); return new Promise((r) => free.push(r)); }, proxiesReady: false, opened: false, quitting: false, IS_WIN: false, TEST: false, HIDDEN: false, accountsLost: true, accountsHeld: false, accountsFile: () => 'f', dash: {}, dialog: { showMessageBox: async () => { did.push('question'); return { response: 1 }; } }, appSettings: () => ({}), mainAccount: () => two[0], winOf: () => null, connect() {}, console,
      buildMenu: note('menu'), createDashboard: note('dashboard'), createDiscord: note('discord'), startServer: async () => did.push('server'), updateLeft: () => ({ deps: true }), fs: {}, path: {}, updating: false };
    vm.createContext(c); vm.runInContext(cut('let askingUpdate = false;', '// Windows: the new Electron') + src.slice(src.indexOf('app.whenReady().then(')) + '\nthis.finish = finishUpdate;', c);
    for (let i = 0; i < 2; i++) { await settle(); if (when === i) c.quitting = true; free.splice(0).forEach((f) => f()); }
    await ready; await settle(); return { did, c };
  };
  const first = await start(0), second = await start(1), not = await start(-1);
  ok('quitting while the first or last proxy is set: nothing comes after it', first.did.join() === 'proxy m' && second.did.join() === 'proxy m,proxy l', [first.did, second.did]);
  ok('whether it was paused is known before any window or menu', not.c.pauseAt === 0, not.c.pauseAt);
  ok('otherwise it starts as usual', not.did.join() === 'proxy m,proxy l,menu,dashboard,question,discord,server,question', not.did);
  first.did.length = 0; const fin = await first.c.finish(); ok('an unfinished update isn\'t asked about while Earshot quits', fin === false && !first.did.length, [fin, first.did]);
}
async function closing() {
  const did = [], relays = new Map([['a1', {}]]), rt = new Map([['a1', { ws: { close: () => did.push('ws') } }]]);
  const c = { BrowserWindow: { getAllWindows: () => [] }, quitting: false, setTimeout() {}, console, mayQuit: async () => true, asking: false, agreed: false, quitAsked: false, saveAgain: () => did.push('saved'), noteKicksNow: () => did.push('kicks'), syncer: { stop: () => did.push('sync') }, pickerDone: (v) => did.push('picker:' + v), relays, useRelay: (id, r) => did.push('relay:' + id + ':' + r), rt, psbId: 7, powerSaveBlocker: { stop: (id) => did.push('psb:' + id) }, stopServer: async () => did.push('stop'), app: { quit: () => did.push('quit') } };
  vm.createContext(c); vm.runInContext(cut('async function quit()', '// ----------------------------------------------------------------- lifecycle') + '\nthis.go = quit;', c); await c.go();
  ok('quitting dismisses picker, closes sync/ws/relays, saves kicks, stops server and powerSaveBlocker', did.join() === 'kicks,picker:null,sync,ws,relay:a1:null,stop,kicks,saved,psb:7,quit', did);
}
// A proxy that refuses the login: not asked again with the same one, and the page waits longer each time.
function refusedLogin() {
  const on = {}; let answered = 0, held = 0;
  const c = { app: { on: (n, f) => { on[n] = f; } }, proxyDetailsFor: () => ({ username: 'u', password: 'p' }) };
  vm.createContext(c); vm.runInContext(cut("app.on('login', (event", '// ----'), c);
  const ask = (first) => on.login({ preventDefault: () => held++ }, null, { firstAuthAttempt: first }, { isProxy: true }, () => answered++);
  ask(true); ask(false); ok('a proxy gets the login once, and a refused one is not sent again', answered === 1 && held === 1, [answered, held]);
  const wc = new EventEmitter(), waits = [], r = {}; wc.getURL = () => '';
  const c2 = { wc, w: { isDestroyed: () => false, loadURL: async () => {} }, a: { id: 'l1' }, R: () => r, quitting: false, console: { log() {} }, Math, Date, nameOf: () => 'L', isDiscordUrl: () => true, discordUrl: () => '', clearTimeout() {}, setTimeout: (_f, ms) => { waits.push(ms); return 1; } };
  vm.createContext(c2); vm.runInContext(cut('let reloadTimer = 0, loadFails = 0;', "w.on('page-title-updated'"), c2);
  const fail = (code) => { wc.emit('did-navigate', {}, 'https://discord.com/', code); wc.emit('did-fail-load', {}, -111, 'refused', 'https://discord.com/', true); };
  fail(407); fail(407); fail(407); wc.emit('did-navigate', {}, 'https://discord.com/', 200); wc.emit('did-fail-load', {}, -106, 'offline', 'https://discord.com/', true);
  ok('and the waits grow until a page loads', waits.join() === '5000,10000,20000,5000', waits);
  waits.length = 0;
  wc.emit('did-navigate', {}, 'https://discord.com/channels/@me', 502);
  wc.emit('did-navigate', {}, 'https://discord.com/channels/@me', 429);
  ok('HTTP 5xx and 429 committed via did-navigate schedule backoff reloads', waits.join() === '10000,20000', waits);
}
async function nobodyKnowsTheServer() {
  const x = world(), now = Date.now(); x.a.directory = []; x.r.lastIn = { channelId: CH, guildId: null, at: now - 1000 }; x.r.statusAt = now;
  x.c.tick(); await settle();
  ok('a kick from a channel whose server isn\'t known stops that channel', !!x.r.autoStop?.['ch:' + CH], x.r.autoStop);
  const y = world(); y.wc.once('did-finish-load', () => { y.r.autoStop = { ['ch:' + CH]: {} }; }); y.c.tick(); await settle();
  ok('and a stopped channel isn\'t clicked', y.w.loads.length === 1 && !y.wc.clicks, [y.w.loads.length, y.wc.clicks]);
}
// The disk refuses the app's settings: they are used anyway, and saved when it can.
async function fullDisk() {
  let full = true, later; const files = {};
  const c = { ...require('../app/desktop/store'), fs, path, JSON, Object, Set, console: { log() {} }, app: { getPath: () => '/none', setLoginItemSettings() {} }, TEST: true, IS_WIN: false, process, setTimeout: () => 0, setInterval: (f) => { later = f; },
    writeJson: (f, d) => { if (full) return false; files[path.basename(f)] = JSON.parse(JSON.stringify(d)); return true; }, readJson: (f) => ({ data: files[path.basename(f)] || null }),
    rt: new Map([['l1', { autoStop: { [G]: {} } }]]), accounts: [{ id: 'l1' }], broadcast() {}, safeStorage: { isEncryptionAvailable: () => false }, accountsFile: () => 'accounts.json' };
  files['settings.json'] = { autoJoin: true };
  vm.createContext(c); vm.runInContext(cut('const unsaved = ', 'const accountsFile') + cut('let stopsUnread', 'const R = ') .replace(/^/, "const accountsLost = false, accountsCopy = null, autoStopsFile = () => 'stops.json';\n") + cut('const APP_DEFAULTS', '// Sound on/off for you') + '\nthis.set = setAppSetting; this.get = appSettings;', c);
  c.set('autoJoin', false);
  ok('turning Auto off works with a full disk', c.get().autoJoin === false && files['settings.json'].autoJoin === true, c.get());
  full = false; later();
  ok('and is saved when there is room again, stops too', files['settings.json'].autoJoin === false && !!files['stops.json'], files);
}
async function hint() {
  let x = world(); x.r.hint = { at: Date.now() - 1000 }; x.c.tick(); await settle();
  ok('an account waiting for you to click Join Voice is left alone', !x.w.loads.length);
  x = world(); x.r.hint = { at: Date.now() - 3600000 }; x.c.tick(); await settle();
  ok('one never used in an hour goes back to auto-join', x.w.loads.length === 1);
}
function chatButtons() {
  const { c } = world(); let hit = 0;
  const e = { textContent: 'Join Voice', getAttribute: () => null, closest: (q) => (/chat-messages/.test(q) ? {} : null), click: () => hit++ };
  vm.runInNewContext(c.click(CH), { location: { pathname: `/channels/${G}/${CH}`, search: '' }, URLSearchParams, document: { querySelectorAll: () => [e], querySelector: () => null } });
  ok('never a button inside a chat message, whatever it says', !hit);
}
// Sharing: nothing is captured before you pick it, however the page asks.
async function sharing() {
  const get = (role, url = 'https://discord.com/x') => {
    const h = {}, asked = []; let answer;
    const ses = { setUserAgent() {}, setPermissionRequestHandler: (f) => { h.req = f; }, setPermissionCheckHandler() {}, setDisplayMediaRequestHandler: (f) => { h.show = f; } };
    const c = { session: { fromPartition: () => ses }, chromeUserAgent: () => '', acct: () => ({ role }), isDiscordUrl: (u) => /^https:\/\/discord\.com\//.test(u), TEST: false, process, setTimeout, console,
      pickShareSource: () => { asked.push(1); return new Promise((r) => { answer = r; }); } };
    vm.createContext(c); vm.runInContext(cut('function setupDiscordSession', '// ----------------------------------------------------------------- screen share') + '\nthis.go = setupDiscordSession;', c);
    c.go({ id: 'm', role, partition: 'p' });
    const req = (perm, types) => { const o = { v: null }; h.req(null, perm, (v) => { o.v = v; }, { requestingUrl: url, mediaTypes: types }); return o; };
    return { req, show: () => { let v; h.show({}, (x) => { v = x; }); return v; }, asked, pick: async (v) => { answer?.(v); await sleep(5); } };
  };
  let s = get('main'), o = s.req('display-capture', ['video']); await sleep(5);
  ok('asking for the screen opens the picker and waits', s.asked.length === 1 && o.v === null, [s.asked.length, o.v]);
  await s.pick(null); ok('nothing picked: refused', o.v === false, o.v);
  s = get('main'); o = s.req('display-capture', ['video']); await sleep(5); await s.pick({ video: 'win' });
  ok('picked: the page gets that, and only once', o.v === true && s.show()?.video === 'win' && !s.show()?.video, o.v);
  s = get('listener'); o = s.req('display-capture', ['video']); await sleep(5);
  ok('a listener account can\'t share, and nothing opens', o.v === false && !s.asked.length, o.v);
  ok('nor use the camera', s.req('media', ['video']).v !== true);
  s = get('main', 'https://evil.example/'); o = s.req('display-capture', ['video']); await sleep(5);
  ok('nor can another site', o.v === false && !s.asked.length, o.v);
  s = get('main'); o = s.req('media', ['audio']); await sleep(5); const cam = s.req('media', ['video']); await sleep(5);
  ok('the microphone stays refused, the camera works', o.v === false && cam.v === true, [o.v, cam.v]);
  o = s.req('geolocation'); await sleep(5); ok('and nothing else is allowed', o.v === false, o.v);
}
async function oldScreenCapture() {
  const real = [], md = function () {}; md.prototype.getUserMedia = async (c) => { real.push(c); return {}; };
  const nav = function () { this.mediaDevices = new md(); }; nav.prototype.webkitGetUserMedia = (x, yes) => { real.push(x); yes('GOT IT'); };
  const c = { MediaDevices: md, Navigator: nav, window: { AudioContext: class { createMediaStreamDestination() { return { stream: 'silent' }; } } }, DOMException: class extends Error {}, Promise, JSON, localStorage: { getItem: () => null } };
  vm.createContext(c); vm.runInContext(cut('const KRISP_OFF', "let hookSource = ''") + '\nthis.prelude = MIC_OFF_PRELUDE;', c); vm.runInContext(c.prelude, c);
  const g = (x) => new md().getUserMedia(x).then((v) => v, () => 'refused');
  ok('the old way to capture the screen is refused', await g({ video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: 'screen:1:0' } } }) === 'refused' && !real.length, real);
  ok('by its older name too', await new Promise((r) => new nav().webkitGetUserMedia({ video: { mandatory: { chromeMediaSource: 'desktop' } } }, r, () => r('refused'))) === 'refused' && !real.length, real);
  ok('the camera is still asked for, the microphone never', typeof await g({ video: true }) === 'object' && await g({ audio: true }) === 'silent' && real.length === 1, real);
}
async function proxySave() {
  const a = { id: 'l1', partition: 'p', proxy: 'old.example.com:80' }; let applied = 0;
  const c = { ...require('../app/desktop/proxy'), acct: () => a, saveAccounts: () => false, applyProxy: async () => { applied++; return { ok: true }; }, winOf: () => null, broadcast() {}, buildMenu() {}, notSaved: (t) => t, accountSummary: () => ({}) };
  vm.createContext(c); vm.runInContext(cut('const proxyTurn', '// ----------------------------------------------------------------- Webshare') + '\nthis.set = setAccountProxy;', c);
  const r = await c.set('l1', 'new.example.com:80');
  ok('a proxy that can\'t be saved is not used, and says so', !!r.error && a.proxy === 'old.example.com:80' && !applied, [r, a.proxy, applied]);
  c.saveAccounts = () => true; c.applyProxy = async () => ({ ok: false, error: 'no' });
  const r2 = await c.set('l1', 'new.example.com:80'); ok('nor is one that can\'t be used', r2.error === 'no' && a.proxy === 'old.example.com:80', [r2, a.proxy]);
}
async function proxyTwice() {
  // Two changes in a row: each is finished (or taken back) before the next begins, so what is saved is what is used.
  const a = { id: 'l1', partition: 'p', proxy: 'old.example.com:80' }, b = { id: 'l2', partition: 'q' }, used = {}, order = [];
  const c = { ...require('../app/desktop/proxy'), acct: (id) => (id === 'l1' ? a : b), saveAccounts: () => true, winOf: () => null, broadcast() {}, buildMenu() {}, accountSummary: () => ({}), Map, Promise,
    applyProxy: async (x) => { const p = x.proxy || ''; order.push(p); await sleep(/slow/.test(p) ? 60 : 5); if (/slow/.test(p)) return { ok: false, error: 'no' }; used[x.id] = p; return { ok: true }; } };
  vm.createContext(c); vm.runInContext(cut('const proxyTurn', '// ----------------------------------------------------------------- Webshare') + '\nthis.set = setAccountProxy;', c);
  const [r1, r2] = await Promise.all([c.set('l1', 'slow.example.com:80'), c.set('l1', 'new.example.com:80'), c.set('l2', 'b.example.com:80').then(() => order.push('other done'))]);
  ok('two proxy changes in a row: the last one is saved and in use', r1.error === 'no' && r2.ok && a.proxy === 'new.example.com:80' && used.l1 === a.proxy, [r1, r2, a.proxy, used, order]);
  ok('another account doesn\'t wait for it', order.indexOf('other done') < order.indexOf('new.example.com:80') && used.l2 === 'b.example.com:80', order);
  c.saveAccounts = () => { throw new Error('odd'); }; await c.set('l1', 'x.example.com:80').catch(() => {}); c.saveAccounts = () => true;
  ok('and one that breaks doesn\'t block the next', (await c.set('l1', 'last.example.com:80')).ok && used.l1 === 'last.example.com:80', used);
}
function stops() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stops-')), file = path.join(dir, 'autojoin-stops.json');
  const load = (text) => {
    for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
    fs.writeFileSync(file, text);
    const rt = new Map(), settings = { autoJoin: true };
    const c = { ...require('../app/desktop/store'), fs, path, console: { log() {} }, app: { getPath: () => dir }, accounts: [{ id: 'l1' }], rt, R: (id) => rt.get(id) || rt.set(id, {}).get(id),
      appSettings: () => settings, setAppSetting: (k, v) => { settings[k] = v; } };
    vm.createContext(c); vm.runInContext('const accountsLost = false, keepTrying = () => {}, saveAutoStops = () => {}, accountsCopy = null;' + cut('const autoStopsFile', 'function allStops') + '\nloadAutoStops();', c);
    return { settings, stop: rt.get('l1')?.autoStop };
  };
  ok('a stop is remembered', !!load(JSON.stringify({ l1: { [G]: { guildId: G } } })).stop[G]);
  ok('a stop that lost its details is still a stop', !!load(JSON.stringify({ l1: { [G]: null } })).stop[G]);
  ok('a list of stops that can\'t be read turns Auto off', load('{"l1": {"9000').settings.autoJoin === false);
  fs.rmSync(dir, { recursive: true, force: true });
}
// Another program holds the app's files at the start, and there is no copy of them. A kick, or a channel you
// unflag, must still be known after the next start, and what was in the files too.
function heldFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-')), at = (n) => path.join(dir, n + '.json'), put = (n, d) => fs.writeFileSync(at(n), JSON.stringify(d)), get = (n) => JSON.parse(real(at(n), 'utf8'));
  let ok20; const real = fs.readFileSync, busy = new Set(), stop = (g) => ({ [g]: { guildId: g, guildName: '', channelName: '' } }), G2 = '900000000000000002', G3 = '900000000000000003';
  fs.readFileSync = (f, ...a) => { if (busy.has(f)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(f, ...a); };
  const start = (lost = false, copy = null) => {
    let again; const rt = new Map(), watched = [], c = { ...require('../app/desktop/store'), path, console: { log() {} }, app: { getPath: () => dir, setLoginItemSettings() {} }, accounts: [{ id: 'main' }, ...(lost || copy ? [] : [{ id: 'l1' }])], accountsLost: lost, accountsCopy: copy, rt,
      R: (id) => rt.get(id) || rt.set(id, {}).get(id), setInterval: (f) => { again = f; }, setTimeout() {}, broadcast() {}, sendWatchList: (a) => watched.push(a.id), TEST: true, IS_WIN: false, process, saveAccounts() {} };
    vm.createContext(c); vm.runInContext(cut('const unsaved = ', 'const accountsFile') + cut('let channelFlags = {}', 'const R = ') + cut('const APP_DEFAULTS', '// Sound on/off for you')
      + '\nloadChannelFlags(); loadAutoStops(); this.flags = () => channelFlags; this.flag = setChannelFlag; this.saveStops = saveAutoStops; this.names = unsavedNames; this.get = appSettings; this.set = setAppSetting; this.inVoice = inVoiceWhileWaiting;', c);
    return { c, rt, watched, again: () => again() };
  };
  try {
    put('settings', { autoJoin: true, openAtLogin: true }); put('channels', { [CH]: { auto: true, fav: false }, [OTHER]: { auto: true, fav: false } }); put('autojoin-stops', { main: stop(G), l1: stop(G2) });
    for (const n of ['settings', 'channels', 'autojoin-stops']) busy.add(at(n));
    let x = start(); x.c.flag(OTHER, 'auto', true); x.c.flag(OTHER, 'auto', false); x.rt.get('l1').autoStop = stop(G3); x.c.saveStops(); x.again();
    ok('files held at the start are left alone, and Auto stays off', get('settings').autoJoin && !!get('channels')[OTHER] && !get('autojoin-stops').l1[G3] && !x.c.get().autoJoin);
    busy.clear(); x.again(); const s = get('autojoin-stops');
    ok('free again: the stops from before and the new kick are both kept', !!s.main[G] && !!s.l1[G2] && !!s.l1[G3] && !!x.rt.get('main').autoStop[G], s);
    ok('a channel you unflagged meanwhile stays unflagged, the others are back', JSON.stringify(Object.keys(get('channels'))) === JSON.stringify([CH]) && Object.keys(x.c.flags()).join() === CH && x.watched.includes('l1'), get('channels'));
    ok('and Auto goes on by itself, now that it knows them', get('settings').openAtLogin === true && x.c.get().autoJoin, get('settings'));
    // The stops were refused first, then turning Auto off as well: saving once more is enough for both (quitting does it once).
    const mv0 = fs.renameSync; let both; fs.renameSync = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    try { x.c.saveStops(); x.c.set('autoJoin', false); both = [...x.c.names()]; } finally { fs.renameSync = mv0; }
    x.again(); ok('room on the disk again: one go saves them both', both.length === 2 && /stopped/.test(both[0]) && !x.c.names().length && get('settings').autoJoin === false, [both, [...x.c.names()]]);
    put('settings', { autoJoin: true, openAtLogin: true }); put('autojoin-stops', s);
    // An older copy is there, from before a kick and before you unflagged a channel and turned Auto off.
    const old = () => { for (const [n, d] of [['settings', { autoJoin: true }], ['channels', { [OTHER]: { auto: true, fav: false } }], ['autojoin-stops', {}]]) fs.writeFileSync(at(n) + '.bak', JSON.stringify(d)); };
    old(); busy.add(at('autojoin-stops')); busy.add(at('channels')); x = start();
    ok('only an older copy opens: Auto waits, no channel is flagged from it', !x.c.get().autoJoin && !Object.keys(x.c.flags()).length, [x.c.get(), x.c.flags()]);
    x.c.saveStops(); x.again(); ok('and it is not saved over the files', !!get('autojoin-stops').l1[G3] && !!get('channels')[CH]);
    busy.clear(); x.again(); ok('open again: every stop is back before Auto is', x.c.get().autoJoin && !!x.rt.get('l1').autoStop[G3] && Object.keys(x.c.flags()).join() === CH);
    put('settings', { autoJoin: false, openAtLogin: true }); fs.writeFileSync(at('settings') + '.bak', '{"autoJoin":true}'); busy.add(at('settings')); x = start();
    ok('Auto that you turned off isn\'t on because of an older copy', !x.c.get().autoJoin); x.c.set('showCallWindowOnStart', false); busy.clear(); x.again();
    ok('and a setting changed meanwhile doesn\'t bring it back', get('settings').autoJoin === false && get('settings').showCallWindowOnStart === false && get('settings').openAtLogin === true, get('settings'));
    const good = get('autojoin-stops'); x.c.set('autoJoin', true); busy.add(at('settings')); const t0 = Date.now(); for (let i = 0; i < 20; i++) ok20 = x.c.get(); const took = Date.now() - t0; busy.clear();
    ok('held while in use: the settings stay as they are, without a wait at every look', ok20.autoJoin && took < 1500, took);
    fs.rmSync(at('autojoin-stops') + '.bak', { force: true }); busy.add(at('autojoin-stops')); x = start(); busy.clear(); fs.writeFileSync(at('autojoin-stops'), '{"l1'); x.again();
    ok('held, and then it turns out to be cut off: Auto is turned off', get('settings').autoJoin === false && !x.c.get().autoJoin); put('autojoin-stops', good);
    x = start(); ok('and the next start knows all of it', !!x.rt.get('l1').autoStop[G3] && !!x.rt.get('main').autoStop[G] && !x.c.flags()[OTHER]);
    x = start(true); x.rt.get('main').autoStop = stop(G3); x.c.saveStops();
    ok('the accounts couldn\'t be read: their stops are not forgotten', !!get('autojoin-stops').l1[G3] && !!get('autojoin-stops').main[G3], get('autojoin-stops'));
    const all = () => { busy.clear(); for (const [n, d] of [['settings', { autoJoin: true }], ['channels', { [CH]: { auto: true, fav: false } }], ['autojoin-stops', { l1: stop(G) }]]) { put(n, d); fs.rmSync(at(n) + '.bak', { force: true }); } };
    all(); x = start(); const mv = fs.renameSync; fs.renameSync = (f, t) => { mv(f, t); if (t === at('settings')) busy.add(t); };       // (a virus scanner looks at what was just written)
    try { x.c.set('autoJoin', false); } finally { fs.renameSync = mv; }
    ok('Auto turned off, and the file is held right after it was saved: it stays off', !x.c.get().autoJoin);
    all(); busy.add(at('autojoin-stops')); x = start(); x.c.inVoice(); busy.clear(); x.again();
    ok('in a call while Auto waits: it doesn\'t go on by itself (a kick may have been missed)', !x.c.get().autoJoin && get('settings').autoJoin === false && !!get('autojoin-stops').l1[G]);
    all(); busy.add(at('settings')); x = start(); x.c.inVoice(); busy.clear(); x.again(); ok('the same while the settings are held', !x.c.get().autoJoin && get('settings').autoJoin === false);
    for (const [how, off] of [['a call during the wait', () => x.c.inVoice()], ['you', () => x.c.set('autoJoin', false)]]) {
      all(); busy.add(at('settings')); x = start(); off(); x.again();
      ok(`Auto turned off by ${how}, but that can't be saved yet: the stops stay on disk`, !!get('autojoin-stops').l1?.[G], get('autojoin-stops'));
      busy.clear(); x = start(); ok('so the next start still knows them', !!x.rt.get('l1').autoStop[G]);
    }
    all(); busy.add(at('settings')); x = start(); x.c.set('autoJoin', true); x.c.inVoice(); ok('Auto you turned on yourself while the settings are held stays on', x.c.get().autoJoin);
    all(); x = start(); x.c.inVoice(); ok('otherwise a call changes nothing', x.c.get().autoJoin);
    all(); fs.writeFileSync(at('autojoin-stops'), '{"l1'); busy.add(at('settings')); x = start(); x.again();
    ok('a damaged list is not replaced before "Auto is off" is saved', real(at('autojoin-stops'), 'utf8') === '{"l1'); busy.clear(); x.again(); x.again();
    ok('and is after that', get('settings').autoJoin === false && JSON.stringify(get('autojoin-stops')) === '{}');
    all(); x = start(false, '[]'); x.c.saveStops(); ok('an account missing from an older copy of the list keeps its stop', !!get('autojoin-stops').l1[G]);
    all(); fs.writeFileSync(at('channels') + '.bak', JSON.stringify({ [OTHER]: { auto: true, fav: false } })); busy.add(at('channels')); x = start(); busy.clear(); fs.writeFileSync(at('channels'), '{"70'); x.again();
    ok('held, then cut off: no channel is flagged from the older copy', !Object.keys(x.c.flags()).length, x.c.flags());
  } finally { fs.readFileSync = real; fs.rmSync(dir, { recursive: true, force: true }); }
}
function heldAccounts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-')), file = path.join(dir, 'accounts.json'), real = fs.readFileSync; let busy = true;
  const list = [{ id: 'main', role: 'main', partition: 'persist:discord' }, { id: 'l1', role: 'listener', partition: 'persist:l1' }], disk = () => JSON.parse(real(file, 'utf8')).map((a) => a.id).join();
  fs.readFileSync = (f, ...a) => { if (busy && f === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(f, ...a); };
  const start = (copy) => {
    busy = true; fs.writeFileSync(file, JSON.stringify(list)); fs.rmSync(file + '.bak', { force: true }); if (copy) fs.writeFileSync(file + '.bak', JSON.stringify(copy));
    const c = { ...require('../app/desktop/store'), path, console: { log() {} }, app: { getPath: () => dir }, safeStorage: { isEncryptionAvailable: () => false, decryptString: () => { throw new Error('no'); } }, loadSettings: () => ({}), setInterval() {}, setTimeout() {}, broadcast() {}, Buffer };
    vm.createContext(c); vm.runInContext(cut('const unsaved = ', '// Per-channel flags') + '\naccounts = loadAccounts(); this.list = () => accounts; this.save = saveAccounts; this.why = () => notSaved("No."); this.add = (a) => accounts.push(a);', c); return c;
  };
  try {
    let c = start(list); c.add({ id: 'l2', partition: 'p' }); const no = c.save(); busy = false;
    ok('accounts held, with a good copy: saved once the file opens', !no && c.save() && disk() === 'main,l1,l2', disk());
    c = start([list[0]]); busy = false; ok('with an older copy: the list is left as it is, and it says to open Earshot again', !c.save() && !c.save() && disk() === 'main,l1' && /open it again/.test(c.why()), disk());
    c = start(null); busy = false; ok('with no copy: the same, and the account stays offline', !c.save() && disk() === 'main,l1' && /open it again/.test(c.why()) && c.list()[0].proxyEnc === 'lost', disk());
  } finally { fs.readFileSync = real; fs.rmSync(dir, { recursive: true, force: true }); }
}
async function restart() {
  const said = []; let owner = null, n = 0;                        // the process holding the port
  const c = { console: { log() {} }, setTimeout: quick, process: { env: {}, pid: 1 }, fs: { openSync: () => 1, closeSync() {}, existsSync: () => true }, path, LOG: 'x', SERVER_DIR: '/s', PORT: 1,
    TEST: false, IS_WIN: false, quitting: false, stoppedByUser: false, stopping: null, updating: false, server: null, splash: (t) => said.push(t), showDashboard() {}, updateTray() {}, killTree: async () => { const p = c.now(); if (owner === p) owner = null; if (p && p.exitCode === null) { p.exitCode = 1; p.emit('exit', 1); } },
    sleep: (ms) => new Promise((f) => quick(f, ms)), serverUp: async () => !!owner, listeningPids: async () => [],
    request: async () => { const p = owner; quick(() => { if (owner === p) owner = null; if (p) { p.exitCode = 0; p.emit('exit', 0); } }, 700); },
    spawn: () => { const p = Object.assign(new EventEmitter(), { pid: ++n, exitCode: null }); quick(() => { if (p.exitCode !== null) return; if (owner) { p.exitCode = 1; p.emit('exit', 1); } else owner = p; }, 300); return p; } };
  vm.createContext(c); vm.runInContext(cut('function serverPython', '// ----------------------------------------------------------------- accounts') + '\nthis.start = startServer; this.again = restartServer; this.stop = stopServer; this.open = openDashboard; this.now = () => server; this.end = (v) => { quitting = v; }; this.upd = (v) => { updating = v; };', c);
  const settled = async (f) => { for (let i = 0; i < 300 && !f(); i++) await sleep(20); await sleep(100); };
  await c.start(); c.again(); await sleep(200 / SPEED); c.again(); await sleep(6000 / SPEED); await settled(() => owner && c.now()?.pid === owner.pid);
  ok('Restart pressed twice: one server runs, and the app knows it', !!owner && c.now()?.pid === owner.pid, [owner?.pid, c.now()?.pid]);
  const was = owner; said.length = 0; c.stop(); await sleep(200 / SPEED); await Promise.race([c.start(), sleep(300)]);
  ok('Start pressed while it is still stopping: a new server runs', !!owner && owner !== was && c.now() === owner && !said.some((t) => /unexpectedly/.test(t)), [owner?.pid, was.pid, said]);
  c.stop(); await sleep(200 / SPEED); c.start(); await sleep(100 / SPEED); await c.stop(); await sleep(3000 / SPEED);
  ok('Stop, Start, Stop: it stays stopped', !owner && !c.now(), [owner?.pid]);
  await c.start(); await settled(() => owner && c.now()?.pid === owner.pid);
  c.stop(); await sleep(200 / SPEED); c.start(); c.upd(true); await sleep(4000 / SPEED); ok('an update that begins while Start waits: no server is started under it', !owner, owner?.pid); c.upd(false); await c.start();
  said.length = 0; c.upd(true); await c.stop({ quiet: true }); await sleep(1500 / SPEED); await c.start();
  c.stop(); c.again();
  ok('during an update the server stays stopped, and no Start button appears', !owner && said.length === 3 && said.every((t) => /Installing/.test(t)), said);
  c.upd(false); await sleep(1500 / SPEED); const before = n; owner = Object.assign(new EventEmitter(), { pid: 99, exitCode: null });   // one left over on the port
  const starting = c.start(); await sleep(100 / SPEED); await c.stop(); await starting; await sleep(1500 / SPEED);
  ok('Stop pressed while Start clears a leftover server: none is started', n === before && !owner && !c.now(), [n - before, owner?.pid]);
  owner = Object.assign(new EventEmitter(), { pid: 98, exitCode: null }); const s2 = c.start(); await sleep(100 / SPEED); said.length = 0; c.open(); ok('Reload Dashboard while it does that: still starting', said.join() === 'Starting the transcription server…', said);
  await s2; c.stop(); await sleep(200 / SPEED); c.start(); await sleep(50 / SPEED); said.length = 0; c.open(); ok('and while Start waits for the old one to stop', said.join() === 'Starting the transcription server…', said);
  { await c.stop(); await sleep(1500 / SPEED); c.retry = { deps: true }; c.end(true); await c.start(); const kept = c.retry; c.end(false); await c.start(); ok('Start drops the update that failed: its button is gone', !!kept && c.retry === null, [kept, c.retry]); await c.stop(); await sleep(1500 / SPEED); const k2 = n; c.end(true); await c.start(); await c.again(); await sleep(1000 / SPEED); ok('Start or Restart pressed while Earshot quits: no server is started', n === k2 && !c.now(), [n, k2]); c.end(false); }
  await c.stop(); await sleep(3000 / SPEED); said.length = 0; c.open(); ok('but not after Stop', /is stopped/.test(said.join()), said);
  // stopServer skips the 5 s wait when /api/shutdown fails to connect (null)
  let sleeps = 0, killed = 0;
  const origSleep = c.sleep, origReq = c.request, origKill = c.killTree;
  c.sleep = async (ms) => { sleeps++; return origSleep(ms); };
  c.request = async () => null;
  c.killTree = async (pid) => { killed++; return origKill(pid); };
  await c.start(); await settled(() => owner && c.now()?.pid === owner.pid);
  sleeps = 0; killed = 0; await c.stop({ quiet: true });
  c.sleep = origSleep; c.request = origReq; c.killTree = origKill;
  ok('stopServer skips the 5 s wait when /api/shutdown returns null', killed === 1 && sleeps === 0, [killed, sleeps]);
}
// The server crashes: started again by itself, unless you (or the app) decided otherwise meanwhile.
async function crashed() {
  const make = () => {
    const x = { said: [], told: [], waits: [], n: 0, copied: 0 };
    const c = { console: { log() {} }, setTimeout: (f, ms) => { x.waits.push(ms); return quick(f, ms); }, process: { env: {}, pid: 1 }, fs: { openSync: () => 1, closeSync() {}, existsSync: () => true, renameSync() { if (x.locked) throw new Error('in use'); x.copied++; }, copyFileSync() { x.copied++; } }, path, LOG: 'x.log', CRASH_LOG: 'x-crash.log', SERVER_DIR: '/s', PORT: 1,
      TEST: false, HIDDEN: false, IS_WIN: false, quitting: false, stoppedByUser: false, stopping: null, updating: false, server: null, splash: (t, o = {}) => x.said.push([t, o]), showDashboard() {}, showMain() {}, updateTray() {}, killTree: async () => {}, tray: null, finishUpdate: async () => { x.asked = (x.asked || 0) + 1; },
      Notification: Object.assign(function (o) { x.told.push(o.title); return { on() {}, show() {} }; }, { isSupported: () => true }),
      sleep: (ms) => new Promise((f) => quick(f, ms)), serverUp: async () => !!x.up, listeningPids: async () => [], request: async () => {},
      spawn: () => { if (x.refuse === 'throws') throw new Error('no'); if (x.refuse) { const p = new EventEmitter(); quick(() => p.emit('error', new Error('no')), 100); return p; } x.n++; x.up = true; x.p = Object.assign(new EventEmitter(), { pid: x.n, exitCode: null }); return x.p; } };
    vm.createContext(c); vm.runInContext(cut('function serverPython', '// ----------------------------------------------------------------- accounts') + '\nthis.start = startServer; this.stop = stopServer; this.set = (k, v) => { if (k === "quitting") quitting = v; else updating = v; };', c);
    x.die = (code, sig = null) => { x.up = false; x.p.exitCode = code; x.p.emit('exit', code, sig); };
    return Object.assign(x, { c });
  };
  const later = (ms) => sleep(ms / SPEED + 60);
  let x = make(); await x.c.start(); x.die(1);
  ok('the server crashes: it says so, keeps its log and tells you', /stopped because of an error/.test(x.said.at(-1)[0]) && x.said.at(-1)[1].offerStart && x.copied === 1 && x.told.length === 1, [x.said.at(-1), x.copied, x.told]);
  await later(3000); ok('and starts again by itself', x.n === 2, x.n);
  x.die(null, 'SIGSEGV'); await later(6000); ok('the second time it waits longer, without another message', x.waits.join() === '3000,6000' && x.n === 3 && x.told.length === 1, [x.waits, x.n, x.told]);
  for (let i = 0; i < 3; i++) { x.die(1); await later(3000 * 2 ** (i + 2)); }
  ok('five crashes: still tried', x.n === 6, x.n); x.die(1); const said = x.said.at(-1); await later(100000);
  ok('the sixth: it stays stopped, and says so', x.n === 6 && /stopped trying/.test(said[0]) && said[1].offerStart && x.told.length === 2, [x.n, said, x.told]);
  await x.c.start(); ok('Start still works', x.n === 7, x.n);
  x = make(); await x.c.start(); x.die(1); x.c.stop(); await later(3500); ok('Stop pressed while it waits: it stays stopped', x.n === 1, x.n);
  x = make(); await x.c.start(); x.die(1); await x.c.start(); await later(3500); ok('Start pressed while it waits: one server, not two', x.n === 2, x.n);
  for (const k of ['quitting', 'updating']) { x = make(); await x.c.start(); x.die(1); x.c.set(k, true); await later(3500); ok(`${k} while it waits: none is started`, x.n === 1, x.n); }
  for (const how of ['throws', 'error']) { x = make(); await x.c.start(); x.refuse = how; x.locked = true; x.die(1); await later(12000); const tries = x.waits.filter((m) => m === 3000 || m === 6000).join(); x.refuse = null; await later(15000);
    ok(`a start that can't even launch (${how}) is tried again too`, /^3000,6000/.test(tries) && x.n === 2, [tries, x.n]); }
  ok('new code that still misses its parts: it offers to install them, once', x.asked === 1, x.asked);
  // It takes more than four minutes to answer (a very busy computer).
  const slow = (from) => { const y = make(); let asks = 0; y.shown = 0; y.c.sleep = async () => {}; y.c.serverUp = async () => { if (++asks === 600) y.at600?.(asks); return asks >= from; }; y.c.showDashboard = () => { y.shown++; }; return y; };
  x = slow(700); await x.c.start(); ok('a very slow start: it says so, and the dashboard still opens once the server is ready', x.shown === 1 && x.said.filter(([t]) => /longer than usual/.test(t)).length === 1 && x.said.at(-1)[1].offerLog, [x.shown, x.said]);
  x = slow(1e9); x.at600 = () => x.die(1); await x.c.start(); ok('it crashes after that: started again as ever', !x.shown && /stopped because of an error/.test(x.said.at(-1)[0]) && x.waits.at(-1) === 3000, [x.shown, x.said, x.waits]); x.c.set('quitting', true);
  x = slow(601); x.at600 = () => { x.c.stop({ quiet: true }); }; await x.c.start(); ok('stopped after that: the dashboard doesn\'t open over it', !x.shown, x.said); x.c.set('quitting', true);
  // The answer "ready" is on its way when something else begins: the dashboard must not open over it.
  for (const [name, does] of [['Stop', (y) => { y.c.stop(); }], ['an update', (y) => { y.c.set('updating', true); }], ['quitting', (y) => { y.c.set('quitting', true); }], ['a crash', (y) => { y.die(1); y.c.set('quitting', true); }]]) {
    const y = slow(600); y.at600 = () => does(y); await y.c.start(); ok(`${name} while the server's answer is on its way: the dashboard stays shut`, !y.shown, [y.shown, y.said.at(-1)]); y.c.set('quitting', true); }
  x = slow(700); x.at600 = () => { x.c.start(); }; await x.c.start(); ok('Start pressed while it is still starting: it goes on waiting, and the dashboard opens once', x.shown === 1 && x.n === 1, [x.shown, x.n]);
  await x.c.start(); ok('Start pressed when it runs: the dashboard opens', x.shown === 2 && x.n === 1, [x.shown, x.n]);
  x = make(); await x.c.start(); x.die(0); await later(3500); ok('a server that was asked to stop (not a crash) stays stopped', x.n === 1 && !x.told.length && /is stopped/.test(x.said.at(-1)[0]), [x.n, x.told, x.said.at(-1)]);
  // taken out of the call while the server was down
  const w = world(), now = Date.now(); w.r.wsOpen = false; w.r.lastIn = { channelId: CH, guildId: G, at: now - 21000, outAt: now - 20000 }; w.c.tick(); await settle();
  Object.assign(w.r, { wsOpen: true, statusAt: Date.now() }); w.c.tick(); await settle(); w.c.tick(); await settle();
  ok('a kick from while it was down: auto-join stays out when it is back', !w.w.loads.length && !w.wc.clicks && !!w.r.autoStop?.[G], [w.w.loads, w.wc.clicks, w.r.autoStop]);
}
// "Save as file" on a disk that refuses
async function saving() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-save-')), file = path.join(dir, 'a.txt'); fs.writeFileSync(file, 'the old one'); let full = true, to = file; const on = {};
  const c = { ipcMain: { handle: (n, f) => { on[n] = f; } }, fromDash: () => true, dash: null, app: { getPath: () => dir }, path, process, console: { log() {} }, dialog: { showSaveDialog: async () => ({ canceled: !to, filePath: to }) },
    fs: { ...fs, writeFileSync: (f, t, e) => { fs.writeFileSync(f, full ? t.slice(0, 2) : t, e); if (full) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } } };
  vm.createContext(c); vm.runInContext(cut("ipcMain.handle('ct:save'", "ipcMain.on('ct:relaunch'"), c); const save = () => on['ct:save']({}, 'a.txt', 'the new one'), now = () => [fs.readFileSync(file, 'utf8'), fs.readdirSync(dir).length];
  let r = await save(); ok('a save the disk refuses: it says so, and the file it would replace is untouched', r?.failed && now().join() === 'the old one,1', [r, now()]);
  full = false; r = await save(); ok('a save that works', r === true && now().join() === 'the new one,1', [r, now()]);
  to = undefined; ok('Cancel is not a failure', await save() === false); fs.rmSync(dir, { recursive: true });
}
// "Click Join Voice" shows 2.5 s after the page: not when you have joined by then
async function joinHint() {
  const did = [], r = { hint: {} }; let during = () => {};
  const c = { R: () => r, nameOf: () => 'L', winOf: () => ({ setTitle: (t) => did.push(t), webContents: { insertCSS: async () => { during(); return 'k'; }, removeInsertedCSS: async () => did.push('removed') } }) };
  vm.createContext(c); vm.runInContext(cut('const JOIN_CSS', '// ----------------------------------------------------------------- auto-join') + '\nthis.show = showJoinHint;', c);
  await c.show({}); ok('the hint shows', /click Join Voice/.test(did.at(-1)), did);
  did.length = 0; r.hint = null; await c.show({}); ok('not when you joined first', !did.length, did);
  r.hint = {}; during = () => { r.hint = null; }; await c.show({}); ok('nor when you join just then', did.includes('removed') && !/click Join/.test(did.at(-1)), did);
}
// A voice blip, a kick that is overtaken by the next join, and one too quick to be seen.
async function blips() {
  const now = Date.now(), out = (ago) => ({ channelId: CH, guildId: G, at: now - ago - 1000, outAt: now - ago });
  let x = world(); x.r.lastIn = out(1500); x.c.tick(); await settle();
  ok('out of voice for a moment: no stop yet, and nothing is joined', !x.r.autoStop?.[G] && !x.w.loads.length && !x.wc.clicks, [x.r.autoStop, x.w.loads]);
  x.r.status = { ...x.r.status, me: { id: '1', self: { channelId: CH } } }; x.r.lastIn = { channelId: CH, guildId: G, at: now }; x.c.tick(); await settle();
  ok('back by itself: auto-join goes on', !x.r.autoStop?.[G]);
  x = world(); x.r.lastIn = out(11000); x.c.tick(); await settle();
  ok('still out after that: it stops there, and does not go back', !!x.r.autoStop?.[G] && !x.w.loads.length && !x.wc.clicks, x.r.autoStop);
  x = world(); x.c.paused = true; x.r.lastIn = out(1500); x.c.tick(); x.c.noteKicksNow();
  ok('quitting during the wait saves the stop at once', !!x.r.autoStop?.[G]);
  const p = ipc(); p.r.lastIn = { channelId: OTHER, guildId: G, at: now - 3000, outAt: now - 1000 };
  p.on['ct:hook-status']({}, { me: { id: '1', self: { channelId: CH } }, occ: [] });
  ok('taken out of one channel and in another before the next check: the first one counts', p.kicks.join() === OTHER && p.r.lastIn.channelId === CH, [p.kicks, p.r.lastIn]);
  p.r.lastIn.outAt = Date.now(); p.on['ct:hook-status']({}, { me: { id: '1', self: { channelId: CH } }, occ: [] });
  ok('back in the same channel is not a kick', p.kicks.length === 1 && !p.r.lastIn.outAt);
}
async function neverGetsIn() {
  const x = world();
  for (let i = 0; i < 4; i++) {
    x.r.cooldowns = {}; x.r.statusAt = Date.now(); x.c.tick(); await settle();
    if (x.r.autoTarget) { x.r.autoTargetAt -= 21000; if (x.r.clickedAt) x.r.clickedAt -= 21000; }
    x.r.statusAt = Date.now(); const cands = x.r.status.occ; x.r.status.occ = []; x.c.tick(); x.r.status.occ = cands;
  }
  ok('Join clicked twice and it never got in (thrown out at once): it stops there', x.wc.clicks === 2 && !!x.r.autoStop?.['ch:' + CH] && x.c.saved > 0, [x.wc.clicks, x.r.autoStop]);
}
async function noButton() {
  const x = world(); x.wc.noButton = true;                    // the page has no Join button (it is slow, or the channel is full)
  for (let i = 0; i < 4; i++) { x.r.cooldowns = {}; x.r.statusAt = Date.now(); x.c.tick(); await settle(); if (x.r.autoTarget) x.r.autoTargetAt -= 21000; x.r.statusAt = Date.now(); const cands = x.r.status.occ; x.r.status.occ = []; x.c.tick(); x.r.status.occ = cands; }
  ok('no Join button found is not being thrown out: no stop', x.wc.clicks === 4 && !Object.keys(x.r.autoStop || {}).length && !x.r.clickedAt, [x.wc.clicks, x.r.autoStop]);
  ok('ten seconds out of voice before it counts as left', new Function('process', cut('const AUTOJOIN_BLIP', '\n') + '\nreturn AUTOJOIN_BLIP;')({ env: {} }) === 10000);
}
function crashing() {
  const waits = [], urls = [], wc = new EventEmitter(), r = {}, clock = { t: 1e9 }; wc.getURL = () => 'https://discord.com/channels/1/2';
  const c = { wc, a: { id: 'l1' }, R: () => r, Date: { now: () => clock.t }, Math, console: { log() {} }, nameOf: () => '', quitting: false, isDiscordUrl: (u) => /^https:\/\/discord\.com/.test(u), reloadIn: (ms, u) => { waits.push(ms); urls.push(u); } };
  vm.createContext(c); vm.runInContext(cut("wc.on('render-process-gone', (_e, det)", "w.on('page-title-updated'"), c);
  for (let i = 0; i < 9; i++) wc.emit('render-process-gone', {}, { reason: 'crashed' });
  ok('a page that keeps crashing waits longer each time, five minutes at most', waits.join() === '3000,6000,12000,24000,48000,96000,192000,300000,300000', waits);
  waits.length = 0; urls.length = 0; clock.t += 600001; wc.getURL = () => 'chrome-error://chromewebdata/'; wc.emit('render-process-gone', {}, { reason: 'crashed' });
  ok('ten quiet minutes later it is quick again, and non-Discord error URLs fall back to null', waits.join() === '3000' && urls[0] === null, [waits, urls]);
  waits.length = 0; wc.emit('render-process-gone', {}, { reason: 'clean-exit' }); ok('one that was closed isn\'t brought back', !waits.length, waits);
}
function viewMenu() {
  const ran = [], c = { dash: { isDestroyed: () => false, webContents: { executeJavaScript: async (x) => { ran.push(x); } } } };
  vm.createContext(c); vm.runInContext(cut('  const js = (code) =>', '  t.push({ label: \'View\'') + '\nthis.js = js;', c);
  const did = []; for (const open of [true, false]) { c.js('go()')(); vm.runInNewContext(ran.at(-1), { window: { dialogOpen: () => open }, go: () => did.push(open) }); }
  ok('the View menu does nothing behind an open question', did.join() === 'false', did);
}
// The same with several flagged channels: each failure counts, whatever was tried in between.
async function neverGetsInAnywhere() {
  const CH3 = '900000000000000013', x = world(), all = [CH, OTHER, CH3];
  x.a.directory[0].channels.push({ id: CH3, name: 'Third room' });
  x.c.channelFlags = Object.fromEntries(all.map((id) => [id, { auto: true }])); x.r.status.occ = all.map((id) => ({ id, count: 3, limit: 0 }));
  const clicked = [];
  for (let i = 0; i < 10; i++) {
    x.r.cooldowns = Object.fromEntries(Object.entries(x.r.cooldowns || {}).map(([k, t]) => [k, t - 25000]).filter(([, t]) => t > Date.now()));
    x.r.statusAt = Date.now(); const was = x.wc.clicks; x.c.tick(); await settle(); if (x.wc.clicks > was) clicked.push(x.r.autoTarget);
    if (x.r.autoTarget) { x.r.autoTargetAt -= 21000; if (x.r.clickedAt) x.r.clickedAt -= 21000; }
    x.r.statusAt = Date.now(); const cands = x.r.status.occ; x.r.status.occ = []; x.c.tick(); x.r.status.occ = cands;
  }
  ok('several flagged channels, thrown out of each at once: three clicks, then that server is left alone', clicked.length === 3 && new Set(clicked).size > 1 && !!x.r.autoStop?.[G], [clicked, x.r.autoStop]);
}
// Rooms made on the spot (a flagged server, a bot that throws it out of each new one), and what must not count.
async function newRooms() {
  const miss = async (x, n, ago = 0, movedTo = null) => { for (let i = 0; i < n; i++) {
    x.r.cooldowns = {}; const id = '90000000000000010' + i; x.r.status.occ = [{ id, count: 3, limit: 0 }]; x.r.status.lobby = { guilds: [{ id: G, channels: [{ id, name: 'Room', people: [{ id: '7' }] }] }] };
    x.r.statusAt = Date.now(); x.c.tick(); await settle(); if (!x.r.autoTarget) continue;
    x.r.autoTargetAt -= 21000; x.r.clickedAt -= 21000; x.r.statusAt = Date.now(); const st = x.r.status;
    x.r.status = { ...st, occ: [], lobby: null, me: movedTo ? { id: '1', self: { channelId: movedTo } } : st.me }; x.c.tick(); x.r.status = st; x.r.lastIn = null;
    for (const m of x.r.noShow || []) m.at -= ago;
  } };
  const make = () => { const x = world(); x.c.channelFlags = { [require('../app/desktop/autojoin').guildKey(G)]: { auto: true } }; return x; };
  let x = make(); await miss(x, 7);
  ok('thrown out of rooms made on the spot: three clicks, then that server is left alone', x.wc.clicks === 3 && x.r.autoStop?.[G]?.guildName === 'Stone Harbor', [x.wc.clicks, x.r.autoStop, x.r.noShow]);
  x = make(); await miss(x, 4, 3600001); ok('an hour apart they don\'t add up', x.wc.clicks === 4 && !x.r.autoStop?.[G], [x.wc.clicks, x.r.autoStop]);
  x = make(); await miss(x, 4, 0, OTHER); ok('moved to another channel by the server is not thrown out', x.wc.clicks === 4 && !Object.keys(x.r.autoStop || {}).length && !x.r.noShow?.length, [x.wc.clicks, x.r.autoStop, x.r.noShow]);
}
// What the app sets up when it starts, and what goes with an account.
async function starting() {
  const h = {}, c = { session: { defaultSession: { setPermissionRequestHandler: (f) => { h.ask = f; }, setPermissionCheckHandler: (f) => { h.check = f; } } }, powerMonitor: { on: (n, f) => { h[n] = f; } }, afterSleep() {} };
  vm.createContext(c); vm.runInContext(cut('  const dashMay =', '  accounts = loadAccounts()'), c);
  const ask = (p) => { let a; h.ask(null, p, (v) => { a = v; }); return a; }, no = ['media', 'geolocation', 'notifications', 'midiSysex', 'display-capture', 'clipboard-read', 'openExternal'];
  ok('our own pages may copy text and nothing else', ask('clipboard-sanitized-write') && h.check(null, 'clipboard-sanitized-write') && no.every((p) => ask(p) === false && h.check(null, p) === false));
  ok('waking up is noticed', h.resume === c.afterSleep);
  const closed = [], d = { quitting: false, acct: () => ({ id: 'b', role: 'listener', partition: 'p' }), dialog: { showMessageBox: async () => ({ response: 0 }) }, dash: null, nameOf: () => '', accounts: [{ id: 'b' }], saveAccounts: () => true, notSaved: (w) => w, saveAutoStops() {}, proxyTurn: new Map(), proxyApplied: new Set(), winOf: () => null, rt: new Map(), useRelay: (id, y) => closed.push([id, y]), session: { fromPartition: () => ({ clearStorageData: async () => {} }) }, buildMenu() {}, broadcast() {} };
  vm.createContext(d); vm.runInContext(cut('async function removeAccount', 'function setRole') + '\nthis.go = removeAccount;', d); await d.go('b');
  ok('removing an account closes its relay', JSON.stringify(closed) === '[["b",null]]', closed);
}
function sleeping() {
  const x = world(), old = Date.now() - 3600000; Object.assign(x.r, { inSince: old, aloneSince: old }); x.c.afterSleep();
  ok('an hour asleep is not an hour of silence or of being alone', Date.now() - x.r.inSince < 1000 && Date.now() - x.r.aloneSince < 1000);
}
function picking() {
  const go = (lastIn, ch) => { const kicks = [], r = { lastIn }, wc = { once() {} }, w = { webContents: wc, loadURL: async () => {}, isDestroyed: () => false, show() {}, focus() {} };
    const c = { quitting: false, accounts: [{ id: 'l1', directory: [{ id: G }] }], rt: new Map(), accountSummary: () => ({}), nameOf: () => '', R: () => r, discordUrl: () => '', winOf: () => w, createDiscord() {}, broadcast() {}, setTimeout, Date, noteKick: () => kicks.push(1) };
    vm.createContext(c); vm.runInContext(cut('function transcribeChannel', 'const JOIN_CSS') + cut('function reveal', 'function windowBg') + '\nthis.go = transcribeChannel;', c); c.go(G, ch); return [kicks.length, r.lastIn]; };
  const kicked = { channelId: OTHER, guildId: G, at: 1, outAt: 2 };
  ok('picking a channel right after a kick from another keeps that stop', JSON.stringify(go({ ...kicked }, CH)) === '[1,null]');
  ok('also when it is the same channel: only your own click on Join puts it back', JSON.stringify(go({ ...kicked }, OTHER)) === '[1,null]');
}
// Our own windows: a page that crashed or didn't load comes back.
async function windows() {
  const made = [];
  const c = { updating: false, stopping: null, starting: null, launching: 0, startGen: 1, startingSplash: () => c.splash('Starting'), sleep: (ms) => new Promise((f) => quick(f, ms)), noServer: () => c.splash('The server is stopped.'), quitting: false, dash: null, server: {}, shareWins: new Map(), BASE: 'http://127.0.0.1:1/', path, __dirname: '/x', shell: {}, Math, Date, Promise, encodeURIComponent, URL, setTimeout: quick, windowBg: () => '', icon: () => undefined, openExternal() {}, isDashUrl: () => true, appState: () => ({}), serverUp: async () => true, stoppedByUser: false,
    shown: 0, splash: (t) => { c.said = t; }, showDashboard: () => { c.shown++; }, up: true,
    BrowserWindow: class extends EventEmitter { constructor() { super(); this.dead = false; this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, send() {} }); made.push(this); } show() {} hide() {} showInactive() {} isDestroyed() { return this.dead; } destroy() { this.dead = true; this.emit('closed'); }
      async loadURL() { if (c.up === 'hang') return; quick(() => this.webContents.emit('did-finish-load'), 50); if (!c.up) throw new Error('refused'); } } };
  vm.createContext(c); vm.runInContext(cut('// The dashboard, or what there', '// ----------------------------------------------------------------- accounts') + cut('function createDashboard', 'function chromeUserAgent') + cut('function openShareView', 'async function sourceFor') + cut('function reveal', 'function windowBg') + '\nthis.make = createDashboard; this.open = openDashboard; this.share = openShareView;', c);
  c.make(); c.dash.webContents.emit('render-process-gone', {}, { reason: 'oom' }); await sleep(1500 / SPEED);
  ok('a crashed dashboard loads again', c.shown === 1, c.shown);
  // It runs, but doesn't answer (a very busy computer).
  let asks = 0, from = 5; c.serverUp = async () => ++asks >= from; const lose = () => c.dash.webContents.emit('did-fail-load', {}, -102, '', c.BASE, true), later = () => sleep(9000 / SPEED + 60);
  c.said = null; lose(); lose(); await sleep(1500 / SPEED); const meanwhile = [c.shown, c.said]; await later();
  ok('a dashboard that didn\'t load: it says that the server isn\'t answering, and comes back once it does', meanwhile[0] === 1 && /isn't answering/.test(meanwhile[1]) && c.shown === 2 && asks === 5, [meanwhile, c.shown, asks]);
  asks = 0; from = 1; c.said = null; lose(); await later(); ok('a short hiccup: it comes back without a word', c.shown === 3 && !c.said, [c.shown, c.said]);
  // Reload Dashboard gets there first: the search ends, and doesn't load it once more over what you do there.
  asks = 0; from = 1; { const n = c.shown; lose(); c.open(); c.dash.webContents.emit('did-navigate', {}, c.BASE); await later(); ok('you reload it yourself meanwhile: it isn\'t loaded a second time', c.shown === n + 1 && !asks, [c.shown - n, asks]);
    lose(); c.dash.webContents.emit('did-navigate', {}, 'data:text/html,x'); await later(); ok('the message itself doesn\'t end the search', c.shown === n + 2, c.shown - n); }
  { c.quitting = true; c.stopping = c.server; c.said = null; lose(); const a = c.said, s = c.server; c.server = null; lose(); const b = c.said; Object.assign(c, { quitting: false, stopping: null, updating: true }); lose(); const u = c.said; Object.assign(c, { updating: false, launching: 1 }); lose(); const l = c.said; c.launching = 0; c.server = s;
    ok('a page that fails to load while it quits says nothing; during an update or a start, what goes on', !a && !b && u === 'The server is stopped.' && l === 'Starting', [a, b, u, l]); }
  for (const [name, set, back] of [['stopped', () => { c.stopping = c.server; }, () => { c.stopping = null; }], ['updated', () => { c.updating = true; }, () => { c.updating = false; }], ['quit', () => { c.quitting = true; }, () => { c.quitting = false; }], ['replaced', () => { c.server = {}; }, () => {}]]) {
    asks = 0; from = 2; const n = c.shown, was = c.serverUp; c.serverUp = async () => { const up = await was(); if (up) set(); return up; }; lose(); await later(); const tries = asks; await later(); c.serverUp = was; back();
    ok(`${name} meanwhile: it stops asking, and nothing opens over it`, c.shown === n && asks === tries, [c.shown, n, asks, tries]); }
  // Reload Dashboard, and a page that crashed, while there is nothing to load yet
  const n = c.shown, open = (o) => { Object.assign(c, { stopping: null, starting: null, updating: false, said: null }, o); c.open(); return [c.shown - n, c.said]; };
  const o = [open({ starting: c.server }), open({ stopping: c.server }), open({ updating: true }), open({})], s0 = c.server; c.server = null; const wait = open({ launching: 1 }), gave = open({ launching: 0 }), old = open({ launching: 7 }); c.launching = 0; c.server = s0;
  ok('also before the new server is there; not once that start has given way', wait.join() === '1,Starting' && /stopped/.test(gave[1]) && /stopped/.test(old[1]), [wait, gave, old]);
  ok('Reload Dashboard while the server starts, stops or is updated: what it says stays', o[0].join() === '0,Starting' && o[1].join() === '0,Stopping the server…' && o[2][0] === 0 && !!o[2][1] && o[3].join() === '1,', o);
  c.starting = c.server; c.dash.webContents.emit('render-process-gone', {}, { reason: 'oom' }); await sleep(3000 / SPEED); ok('a page that crashes meanwhile: the same', c.shown === n + 1 && c.said === 'Starting', [c.shown - n, c.said]); c.starting = null; c.make();
  c.shown = 1; c.server = null; c.dash.webContents.emit('render-process-gone', {}, { reason: 'crashed' }); await sleep(3000 / SPEED);
  ok('or offers to start the server when that is stopped', c.shown === 1 && /stopped/.test(c.said), c.said);
  c.up = false; const bad = await c.share('1'); c.up = true; const good = await c.share('1');
  ok('a shared view that couldn\'t load is not kept', bad === null && !!good && !good.dead, [!!bad, !!good]);
  ok('the next one is reused', await c.share('1') === good);
  good.webContents.emit('render-process-gone', {}, { reason: 'crashed' }); const next = await c.share('1');
  ok('a crashed shared view is replaced', next !== good && good.dead && !next.dead);
  // a share window closed before did-finish-load resolves null instead of hanging forever
  c.up = 'hang';
  const pendingShare = c.share('2');
  const closingWin = c.shareWins.get('2');
  closingWin.emit('closed');
  const closedRes = await Promise.race([pendingShare, sleep(100).then(() => 'hung')]);
  ok('a share window closed before loading resolves null', closedRes === null, closedRes);
}
// A SOCKS5 proxy with a login goes through the app's own relay; whatever fails, the account stays offline.
async function socksLogin() {
  const set = [], closed = []; let n = 0, refuse = false, noRelay = false;
  const ses = { setProxy: async (x) => { if (refuse && !/:9$/.test(x.proxyRules)) throw new Error('no'); set.push(x.proxyRules || x.mode); }, clearAuthCache: async () => {}, closeAllConnections: async () => {} };
  const c = { ...require('../app/desktop/proxy'), needsRelay: require('../app/desktop/socks-relay').needsRelay, session: { fromPartition: () => ses }, Map, Set, Number, quitting: false,
    startRelay: async (p) => { if (noRelay) throw new Error('no'); const k = ++n; return { host: '127.0.0.1', port: 5000 + k, username: 'earshot', password: 'pw' + k, up: p, close: () => closed.push(k) }; }, accountOfWebContents: (x) => x, accounts: [{ id: 'a' }, { id: 'b' }], acct: (id) => c.accounts.find((x) => x.id === id) };
  vm.createContext(c); vm.runInContext(cut('const relays = new Map()', '// One change at a time per account') + cut('function proxyDetailsFor', 'function setupDiscordSession') + '\nthis.apply = applyProxy; this.login = proxyDetailsFor;', c);
  const a = { id: 'a', partition: 'pa', proxy: 'socks5://bob:pw@s.example:1080' }, b = { id: 'b', partition: 'pb', proxy: 'socks5://eve:pw@s.example:1080' };
  await c.apply(a); await c.apply(b);
  ok('each account with a SOCKS5 login gets its own relay', set.join() === 'http://127.0.0.1:5001,http://127.0.0.1:5002', set);
  const ask = (who, port) => c.login(who, { isProxy: true, host: '127.0.0.1', port })?.password;
  ok('and only its own login', ask(a, 5001) === 'pw1' && ask(b, 5002) === 'pw2' && ask(b, 5001) === undefined && ask(null, 5002) === 'pw2', [ask(a, 5001), ask(b, 5001)]);
  a.proxy = 'socks5://s.example:1080'; await c.apply(a);
  ok('without a login the browser uses the proxy itself, and the old relay closes', set.at(-1) === 'socks5://s.example:1080' && closed.join() === '1', [set.at(-1), closed]);
  noRelay = true; a.proxy = 'socks5://bob:pw@s.example:1080'; let r = await c.apply(a);
  ok('no relay: offline, not on your own address', !r.ok && set.at(-1) === 'http://127.0.0.1:9', [r, set.at(-1)]);
  noRelay = false; refuse = true; r = await c.apply(b); ok('a relay the browser won\'t take is closed again, and the account is offline', !r.ok && set.at(-1) === 'http://127.0.0.1:9' && closed.includes(3), [r, closed]);
  // proxyDetailsFor must already know the activating relay during await ses.setProxy(...)
  refuse = false; let midAuth = null;
  const origSet = ses.setProxy;
  ses.setProxy = async (x) => { midAuth = c.login(b, { isProxy: true, host: '127.0.0.1', port: 5004 })?.password; return origSet(x); };
  b.proxy = 'socks5://eve:pw@s.example:1080'; await c.apply(b);
  ok('activating SOCKS5 relay answers proxyDetailsFor while setProxy is still awaiting', midAuth === 'pw4', midAuth);
}
async function accountSafety() {
  let cleared = 0, savedOk = false;
  const accounts = [{ id: 'm', role: 'main', partition: 'pm' }, { id: 'l', role: 'listener', partition: 'pl' }];
  const c = { accounts, acct: (id) => c.accounts.find((x) => x.id === id), mainAccount: () => c.accounts.find((x) => x.role === 'main') || c.accounts[0],
    quitting: false, dash: {}, nameOf: (a) => a.id, dialog: { showMessageBox: async () => ({ response: 0 }) },
    proxyTurn: new Map(), proxyApplied: new Set(['pl']), rt: new Map(), winOf: () => null, useRelay() {}, saveAutoStops() {},
    saveAccounts: () => savedOk, notSaved: (w) => w, buildMenu() {}, broadcast() {}, reloadAccount() {}, accountSummary: (a) => ({ id: a.id, role: a.role }),
    session: { fromPartition: () => ({ clearStorageData: async () => { cleared++; } }) } };
  vm.createContext(c); vm.runInContext(cut('async function removeAccount', 'function reloadAccount') + '\nthis.rm = removeAccount; this.role = setRole;', c);
  c.role('m', 'listener');
  ok('setRole refuses to demote the sole main account', c.accounts[0].role === 'main', c.accounts[0]);
  c.accounts[0].muted = false;
  c.role('l', 'main');
  ok('promoting a listener to main mutes the demoted old main account', c.accounts[0].role === 'listener' && c.accounts[0].muted === true && c.accounts[1].role === 'main', c.accounts);
  c.role('m', 'main');
  c.accounts[0].role = 'main'; c.accounts[1].role = 'listener';
  const r = await c.rm('l');
  ok('removeAccount aborts without clearing storage when saveAccounts fails', !!r.error && c.accounts.length === 2 && cleared === 0, [r, c.accounts.length, cleared]);
  savedOk = true;
  const r2 = await c.rm('l');
  ok('removeAccount succeeds and clears storage when saveAccounts succeeds', !!r2.ok && c.accounts.length === 1 && cleared === 1, [r2, c.accounts.length, cleared]);
}
async function addAccountWithRealProxy() {
  const set = [], closed = []; let n = 0, releaseRelay = null;
  const ses = { setProxy: async (x) => { set.push(x.proxyRules || x.mode); }, clearAuthCache: async () => {}, closeAllConnections: async () => {} };
  const c = { ...require('../app/desktop/proxy'), needsRelay: require('../app/desktop/socks-relay').needsRelay, session: { fromPartition: () => ses },
    Map, Set, Number, String, Date, quitting: false, accountsHeld: false, accounts: [{ id: 'm', role: 'main', partition: 'pm' }],
    acct: (id) => c.accounts.find((x) => x.id === id), cleanCreds: () => null, saveAccounts: () => true, notSaved: (w) => w,
    buildMenu() {}, broadcast() {}, nameOf: (a) => a.id, discordUrl: () => 'https://discord.com/login', accountSummary: (a) => ({ id: a.id, proxy: a.proxy }),
    createDiscord: () => ({ setTitle() {}, isDestroyed: () => false, webContents: { on() {}, off() {} } }),
    startRelay: async (p) => { const k = ++n; if (releaseRelay) await new Promise((r) => { const fn = releaseRelay; releaseRelay = null; fn(r); }); return { host: '127.0.0.1', port: 6000 + k, username: 'u', password: 'p', up: p, close: () => closed.push(k) }; } };
  vm.createContext(c);
  vm.runInContext(cut('const relays = new Map()', '// One change at a time per account') + cut('async function addAccount', 'async function removeAccount') + '\nthis.add = addAccount; this.apply = applyProxy; this.relays = relays;', c);
  const rHttp = await c.add('signin', { value: 'http://h.example:8080' });
  ok('addAccount succeeds with a new HTTP proxy', !rHttp.error && c.accounts.length === 2 && set.at(-1) === 'h.example:8080', [rHttp, c.accounts.length, set]);
  const rSocks = await c.add('signin', { value: 'socks5://bob:pw@s.example:1080' });
  ok('addAccount succeeds with a new SOCKS5 relay proxy', !rSocks.error && c.accounts.length === 3 && set.at(-1) === 'http://127.0.0.1:6001' && c.relays.has(rSocks.id), [rSocks, c.accounts.length, set]);
  // Removing an existing account while applyProxy awaits startRelay aborts and closes the relay
  let resume; releaseRelay = (r) => { resume = r; };
  const doomed = c.accounts[1]; doomed.proxy = 'socks5://eve:pw@s.example:1080';
  const pending = c.apply(doomed);
  await settle();
  c.accounts.splice(1, 1);
  resume();
  const rGone = await pending;
  ok('applyProxy aborts and closes relay if an existing account is removed mid-flight', !rGone.ok && /no longer exists/.test(rGone.error) && closed.includes(2), [rGone, closed]);
  // Quitting mid-addAccount aborts and closes the relay
  releaseRelay = (r) => { resume = r; };
  const pendingAdd = c.add('signin', { value: 'socks5://zoe:pw@s.example:1080' });
  await settle();
  c.quitting = true;
  resume();
  const rQuit = await pendingAdd;
  ok('addAccount aborts and closes relay if Earshot starts quitting mid-applyProxy', !!rQuit.error && /quitting/.test(rQuit.error) && closed.includes(3), [rQuit, closed]);
}
function preloadSafety() {
  // dashboard-preload must return unsubscribe functions, never raw ipcRenderer
  let exposed = null;
  const listeners = new Map();
  const fakeIpc = {
    send() {}, invoke() {}, sendSync() {},
    on(ch, fn) { (listeners.get(ch) || listeners.set(ch, new Set()).get(ch)).add(fn); return fakeIpc; },
    removeListener(ch, fn) { listeners.get(ch)?.delete(fn); return fakeIpc; },
  };
  const dashCode = fs.readFileSync(path.join(__dirname, '..', 'app', 'desktop', 'dashboard-preload.js'), 'utf8');
  vm.runInNewContext(dashCode, { require: () => ({ contextBridge: { exposeInMainWorld: (_k, v) => { exposed = v; } }, ipcRenderer: fakeIpc }), process });
  let hits = 0;
  const unsubs = [exposed.onCommand(() => hits++), exposed.onState(() => hits++), exposed.onSync(() => hits++)];
  const allFns = unsubs.every((u) => typeof u === 'function' && !u.send && !u.invoke);
  for (const [, set] of listeners) for (const fn of set) fn({}, 'x');
  const before = hits;
  unsubs.forEach((u) => u());
  for (const [, set] of listeners) for (const fn of set) fn({}, 'x');
  ok('dashboard-preload onCommand/onState/onSync return disposer functions and never leak ipcRenderer', allFns && before === 3 && hits === 3, [allFns, before, hits]);
  // discord-preload must not throw on opaque origin ('null')
  const posted = []; let threw = false;
  const dIpc = { sendSync: () => ({}), on(ch, fn) { if (ch === 'ct:status') fn({}, true); if (ch === 'ct:want-directory') fn({}); }, send() {} };
  const discCode = fs.readFileSync(path.join(__dirname, '..', 'app', 'desktop', 'discord-preload.js'), 'utf8');
  try {
    vm.runInNewContext(discCode, { require: () => ({ ipcRenderer: dIpc, webFrame: { executeJavaScript: async () => {} } }), location: { origin: 'null' }, window: { postMessage: (m, o) => { if (o === 'null') throw new Error('DOMException'); posted.push(m); }, addEventListener() {} }, setInterval: (f) => { f(); return 0; } });
  } catch { threw = true; }
  ok('discord-preload ignores opaque origin without throwing DOMException', !threw && posted.length === 0, [threw, posted.length]);
}
// The account that stops being the main one is silent from then on, in its own window too.
function demoted() {
  const did = [], win = (id) => ({ setTitle: (t) => did.push(`${id} ${/listener/.test(t)}`), webContents: { setAudioMuted: (m) => did.push(`${id} muted ${m}`), reload: () => did.push(`${id} reload`) } });
  const wins = { m: win('m'), l: win('l') }, accounts = [{ id: 'm', role: 'main', muted: false }, { id: 'l', role: 'listener', muted: true }];
  const c = { accounts, acct: (id) => accounts.find((x) => x.id === id), mainAccount: () => accounts.find((x) => x.role === 'main'), winOf: (id) => wins[id], nameOf: (a) => a.id, hello() {}, saveAccounts: () => true, buildMenu() {}, broadcast() {}, accountSummary: (a) => a };
  vm.createContext(c); vm.runInContext(cut('function setRole', 'function transcribeChannel') + '\nthis.role = setRole;', c);
  c.role('l', 'main');
  ok('the old main account is muted before its page loads again', did.indexOf('m muted true') >= 0 && did.indexOf('m muted true') < did.indexOf('m reload'), did);
  ok('and nobody is unmuted by it', !did.some((x) => /muted false/.test(x)), did);
}
// "Transcribe a channel" waits for you to click Join: that channel is taken until then, and free again after 10 minutes.
async function hintHolds() {
  const hold = (ago) => { const x = world(), l2 = { id: 'l2', userId: '2', directory: x.a.directory }, r2 = { hint: { guildId: G, channelId: CH, at: Date.now() - ago }, status: { me: { id: '2' } }, statusAt: Date.now() };
    x.cleared = []; x.c.clearJoinHint = (a) => x.cleared.push(a.id); x.c.accounts.push(l2); x.c.rt.set('l2', r2); x.c.winOf = (id) => (id === 'l1' ? x.w : null); x.c.createDiscord = () => {}; x.r2 = r2; return x; };
  const x = hold(1000); x.c.tick(); await settle();
  ok('no other account joins a channel one is waiting to join', !x.w.loads.length && !x.wc.clicks && !!x.r2.hint, [x.w.loads, x.wc.clicks]);
  const y = hold(11 * 60000); y.c.tick(); await settle();
  ok('until it has waited 10 minutes', y.w.loads.length === 1 && y.w.loads[0].endsWith(CH) && !y.r2.hint && y.cleared.join() === 'l2', [y.w.loads, y.r2.hint, y.cleared]);
}
async function autoJoinSafety22() {
  // Redirect off target channel sets cooldown so auto-join doesn't tight-loop reloads
  const x = world(); x.wc.getURL = () => 'https://discord.com/channels/@me';
  x.c.tick(); await settle();
  ok('redirect off auto-join target puts the channel on cooldown', !x.r.autoTarget && (x.r.cooldowns?.[CH] || 0) > Date.now(), [x.r.autoTarget, x.r.cooldowns]);
  // Aborted move (executeJavaScript returns null) keeps r.autoJoined intact and does not cool down current channel
  const y = world(); y.r.autoJoined = CH; y.r.inCh = CH; y.r.inSince = Date.now() - 400000;
  y.r.status.me.self = { channelId: CH }; y.r.status.heardAgo = 400; y.r.status.occ = [{ id: CH, count: 2, limit: 0 }, { id: OTHER, count: 3, limit: 0 }];
  y.c.channelFlags = { [OTHER]: { auto: true } };
  y.wc.executeJavaScript = async () => null;
  y.c.tick(); await settle();
  ok('aborted autoJoinChannel preserves r.autoJoined and avoids cooling down current channel', y.r.autoJoined === CH && !y.r.cooldowns?.[CH], [y.r.autoJoined, y.r.cooldowns]);
}
(async () => {
  for (const t of [joining, crashed, saving, joinHint, kicked, clicking, chatButtons, pageMessages, kickedThenReloaded, reloadedEmpty, quitting, kickedWhileMoving, unsavedQuit, closing, closingWindow, openedAgain, menusWhileQuitting, quitWhileStarting, refusedLogin, windowsUpdate, updating, pauseKept, nobodyKnowsTheServer, fullDisk, hint, sharing, oldScreenCapture, proxySave, proxyTwice, stops, heldFiles, heldAccounts, restart, blips, neverGetsIn, noButton, crashing, viewMenu, neverGetsInAnywhere, newRooms, starting, sleeping, picking, windows, socksLogin, accountSafety, addAccountWithRealProxy, preloadSafety, autoJoinSafety22, demoted, hintHolds]) await Promise.resolve().then(t).catch((e) => ok(t.name + ' ran', false, e.message));
  console.log(failed ? `\n${failed} FAILED` : '\nPASS');
  process.exit(failed ? 1 : 0);
})();
