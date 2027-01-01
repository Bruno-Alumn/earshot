// Per-account proxy test: the real Electron app, two accounts, each with its
// own session. The listener starts with a Webshare list-line proxy; the main
// account has none. We check Chromium resolves each session's proxy separately,
// then change and remove the proxy through the dashboard bridge.
//   node test/proxy-app-test.js <scratch-dir>
const { _electron: electron } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const SCRATCH = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(require('os').tmpdir(), 'ct-proxy-')));
fs.mkdirSync(SCRATCH, { recursive: true });
const DESKTOP = path.join(__dirname, '..', 'app', 'desktop');
const [PORT, PORT2, SITE, GATE] = require('./ports')(4);
const exe = process.env.EXE || (process.platform === 'darwin'
  ? path.join(DESKTOP, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  : path.join(DESKTOP, 'node_modules', 'electron', 'dist', 'electron.exe'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const fail = (m) => { console.log('FAIL', m); failed++; };

const WH = 'p.webshare.io:80:alice:s3cret';

// A blank page for the call window (Playwright can hang on a window whose address refuses to connect).
const blank = require('http').createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<title>Discord</title>'); }).listen(SITE, '127.0.0.1');
blank.unref();
(async () => {
  const ud = path.join(SCRATCH, 'userdata');
  fs.rmSync(ud, { recursive: true, force: true }); fs.mkdirSync(ud, { recursive: true });
  fs.writeFileSync(path.join(ud, 'accounts.json'), JSON.stringify([
    { id: 'main', role: 'main', partition: 'persist:test-main' },
    { id: 'l1', role: 'listener', partition: 'persist:test-l1', muted: true, proxy: WH },
  ]));
  const app = await electron.launch({ executablePath: exe, args: [...require('./quiet'), DESKTOP], timeout: 120000,
    env: { ...process.env, CT_TEST: '1', CT_PORT: String(PORT), CT_USER_DATA: ud,
      CT_DISCORD_URL: `http://127.0.0.1:${SITE}/`, CT_SERVER_ARGS: `--out ${path.join(SCRATCH, 'tx')}` } });
  const logs = []; app.process().stdout.on('data', (d) => logs.push(String(d))); app.process().stderr.on('data', (d) => logs.push(String(d)));
  let dash = null;
  const dashUrl = new RegExp(`^http://127\\.0\\.0\\.1:${PORT}`);     // (the "starting" page is replaced once the server is up)
  for (let i = 0; i < 600 && !dash; i++) {
    dash = app.windows().find((w) => dashUrl.test(w.url())) || null;
    if (!dash) await sleep(200);
  }
  if (!dash) { fail('dashboard window missing'); await app.close(); return; }
  for (let i = 0; i < 60 && !(await dash.evaluate(() => typeof window.ctApp === 'object').catch(() => false)); i++) await sleep(250);

  const resolve = (partition) => app.evaluate(async ({ session }, p) => session.fromPartition(p).resolveProxy('https://discord.com'), partition);

  // Startup: the listener's stored proxy is applied to its session only.
  const l1 = await resolve('persist:test-l1');
  const main = await resolve('persist:test-main');
  console.log('START listener', l1, '| main', main);
  if (!/PROXY p\.webshare\.io:80\b/i.test(l1)) fail('startup proxy not applied to the listener session');
  if (/p\.webshare\.io/i.test(main)) fail('the main account picked up the listener\'s proxy');

  // The accounts list shows the proxy without its password.
  const info = await dash.evaluate(() => window.ctApp.accounts());
  const shown = (info.accounts || []).find((a) => a.id === 'l1') || {};
  console.log('SHOWN', JSON.stringify({ proxy: shown.proxy, mode: shown.proxyMode }));
  if (shown.proxy !== 'http://alice:***@p.webshare.io:80') fail('account list does not show a redacted proxy: ' + shown.proxy);
  if (JSON.stringify(info).includes('s3cret')) fail('the proxy password leaked to the dashboard');

  // Change it live, through the same bridge the Proxy… dialog uses.
  const set = await dash.evaluate(() => window.ctApp.setProxy('l1', 'socks5://bob:pw@127.0.0.1:1080'));
  console.log('SET socks5', JSON.stringify(set));
  if (set?.error) fail('setting a socks5 proxy failed: ' + set.error);
  const sock = await resolve('persist:test-l1');
  console.log('AFTER socks5', sock);
  if (!/^PROXY 127\.0\.0\.1:\d+$/i.test(sock)) fail('a SOCKS5 proxy with a login does not go through the app\'s relay');
  // It is saved, encrypted when the OS supports it, and decrypts back to the same value.
  const kept = JSON.parse(fs.readFileSync(path.join(ud, 'accounts.json'), 'utf8')).find((a) => a.id === 'l1') || {};
  console.log('SAVED AS', kept.proxyEnc ? 'encrypted' : kept.proxy ? 'plain text (no OS encryption here)' : 'nothing');
  if (!kept.proxy && !kept.proxyEnc) fail('the proxy was not saved');
  if (kept.proxyEnc) {
    const dec = await app.evaluate(({ safeStorage }, b64) => {
      try { return safeStorage.decryptString(Buffer.from(b64, 'base64')); } catch { return ''; }
    }, kept.proxyEnc);
    if (dec !== 'socks5://bob:pw@127.0.0.1:1080') fail('the saved proxy does not decrypt back: ' + dec);
  }

  // Bad input is explained and changes nothing.
  const bad = await dash.evaluate(() => window.ctApp.setProxy('l1', 'socks5://'));
  console.log('BAD', JSON.stringify(bad));
  if (!bad?.error) fail('invalid proxy was accepted');
  if (await resolve('persist:test-l1') !== sock) fail('a rejected proxy changed the session');
  await dash.evaluate(() => window.ctApp.setProxy('l1', 'socks5://127.0.0.1:1080'));
  if (!/SOCKS5 127\.0\.0\.1:1080\b/i.test(await resolve('persist:test-l1'))) fail('a SOCKS5 proxy without a login is not used as it is');

  // Removing it goes back to the system setting.
  const cleared = await dash.evaluate(() => window.ctApp.setProxy('l1', ''));
  const after = await resolve('persist:test-l1');
  console.log('CLEARED', JSON.stringify(cleared), '->', after);
  if (cleared?.error) fail('removing the proxy failed: ' + cleared.error);
  if (/127\.0\.0\.1:1080|p\.webshare\.io/i.test(after)) fail('the proxy stayed after removal');
  const saved = JSON.parse(fs.readFileSync(path.join(ud, 'accounts.json'), 'utf8'));
  const stored = saved.find((a) => a.id === 'l1') || {};
  if (stored.proxy || stored.proxyEnc) fail('accounts.json still has the removed proxy');
  const encavail = await app.evaluate(({ safeStorage }) => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } });
  if (encavail && fs.readFileSync(path.join(ud, 'accounts.json'), 'utf8').includes('s3cret')) fail('the proxy password is stored in clear text');

  // (a session fetch: does this account's traffic get out at all?)
  const getsOut = (a, partition) => a.evaluate(async ({ session }, [p, u]) => session.fromPartition(p).fetch(u, { cache: 'no-store' }).then((r) => r.ok, () => false), [partition, `http://127.0.0.1:${SITE}/`]);
  if (!await getsOut(app, 'persist:test-main')) fail('an account without a proxy should reach the page');

  // Webshare's proxies share one address and differ only by login: a new pick must sign in with
  // its own login, not the one the browser remembers. A refused login isn't tried for ever.
  const seen = [];
  const gate = require('http').createServer((q, r) => {
    const who = Buffer.from(String(q.headers['proxy-authorization'] || '').split(' ')[1] || '', 'base64').toString(); seen.push(who);
    if (!/^(one|two):pw$/.test(who)) { r.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="x"' }); return r.end(); }
    r.end('through ' + who);
  }).listen(GATE, '127.0.0.1');
  // (through the account's own window: that is where the browser asks for the login)
  const through = () => app.evaluate(async ({ session, BrowserWindow }) => {
    const ses = session.fromPartition('persist:test-l1'), wc = BrowserWindow.getAllWindows().map((w) => w.webContents).find((x) => x.session === ses);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms)); await wait(700);        // (the change reloads the window first)
    await Promise.race([wc.loadURL('http://site.example/').catch(() => {}), wait(4000)]);
    return Promise.race([wc.executeJavaScript('document.body.innerText').catch(() => 'failed'), wait(2000).then(() => 'no answer')]);
  });
  for (const who of ['one', 'two']) {
    await dash.evaluate((p) => window.ctApp.setProxy('l1', p), `http://${who}:pw@127.0.0.1:${GATE}`);
    const got = await through(); console.log('SIGNED IN as', got);
    if (got !== `through ${who}:pw`) fail(`the proxy got the wrong login (${got})`);
  }
  await dash.evaluate((p) => window.ctApp.setProxy('l1', p), `http://bad:pw@127.0.0.1:${GATE}`);
  seen.length = 0; await through(); console.log('REFUSED login: tries', seen.length);
  if (seen.length > 12) fail('a refused login is tried over and over: ' + seen.length);
  gate.close();

  // A SOCKS5 proxy that wants a login (the browser can't do that itself).
  const socksSeen = [];
  const socks = require('net').createServer((c) => {
    let step = 0, buf = Buffer.alloc(0); c.on('error', () => {});
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (step === 0 && buf.length >= 2 + buf[1]) { if (!buf.subarray(2, 2 + buf[1]).includes(2)) return c.end(Buffer.from([5, 255])); buf = buf.subarray(2 + buf[1]); step = 1; return c.write(Buffer.from([5, 2])); }
      if (step === 1) { const u = String(buf.subarray(2, 2 + buf[1])), p = String(buf.subarray(3 + buf[1])); buf = Buffer.alloc(0); step = 2; socksSeen.push(u + ':' + p); if (u + ':' + p !== 'bob:pw') return c.end(Buffer.from([1, 1])); return c.write(Buffer.from([1, 0])); }
      if (step === 2) { socksSeen.push(String(buf.subarray(5, 5 + buf[4]))); buf = Buffer.alloc(0); step = 3; return c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); }
      if (step === 3 && buf.includes('\r\n\r\n')) c.end('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\nthrough socks');
    });
  }); await new Promise((r) => socks.listen(0, '127.0.0.1', r));
  await dash.evaluate((p) => window.ctApp.setProxy('l1', p), `socks5://bob:pw@127.0.0.1:${socks.address().port}`);
  const viaSocks = await through(); console.log('SOCKS5 with a login:', viaSocks, [...new Set(socksSeen)].join(' '));
  if (viaSocks !== 'through socks' || !socksSeen.includes('bob:pw') || !socksSeen.includes('site.example')) fail('a SOCKS5 proxy with a login does not work');
  await dash.evaluate((p) => window.ctApp.setProxy('l1', p), `socks5://bad:pw@127.0.0.1:${socks.address().port}`);
  if (await through() === 'through socks') fail('a refused SOCKS5 login still got through');
  socks.close();
  // The dashboard's page may copy text and nothing else.
  const may = await dash.evaluate(async () => Object.fromEntries(await Promise.all(['geolocation', 'notifications', 'midi'].map(async (n) => [n, (await navigator.permissions.query({ name: n })).state]))));
  const asked = await dash.evaluate(() => Promise.race([Notification.requestPermission(), new Promise((r) => setTimeout(() => r('no answer'), 5000))]));
  console.log('DASHBOARD may', JSON.stringify(may), 'asking:', asked);
  if (asked !== 'denied') fail('the dashboard page was not refused what it asked for: ' + asked);
  if (Object.values(may).includes('granted')) fail('the dashboard page is allowed more than it needs');

  await app.evaluate(({ app }) => app.quit()); await sleep(2500);

  // The accounts file and its copy are both damaged: which proxy the account had isn't known,
  // so it must stay offline, not go out on the computer's own address.
  const ud2 = path.join(SCRATCH, 'userdata-damaged');
  fs.rmSync(ud2, { recursive: true, force: true }); fs.mkdirSync(ud2, { recursive: true });
  fs.writeFileSync(path.join(ud2, 'accounts.json'), '[{"id": "main", "proxyEnc": "abc'); fs.writeFileSync(path.join(ud2, 'accounts.json.bak'), '');
  const app2 = await electron.launch({ executablePath: exe, args: [...require('./quiet'), DESKTOP], timeout: 120000,
    env: { ...process.env, CT_TEST: '1', CT_PORT: String(PORT2), CT_USER_DATA: ud2,
      CT_DISCORD_URL: `http://127.0.0.1:${SITE}/`, CT_SERVER_ARGS: `--out ${path.join(SCRATCH, 'tx2')}` } });
  for (let i = 0; i < 100 && !app2.windows().length; i++) await sleep(100);
  await sleep(2000);
  const out = await getsOut(app2, 'persist:discord');
  console.log('DAMAGED accounts.json: gets out', out);
  if (out) fail('with a damaged accounts file the account went online without its proxy');
  if (!fs.existsSync(path.join(ud2, 'accounts.json.damaged'))) fail('no copy of the damaged accounts file was kept');
  await app2.evaluate(({ app }) => app.quit()).catch(() => {}); await sleep(2500);
  if (failed) { console.log(`\n${failed} FAILED`); console.log(logs.join('').split('\n').slice(-25).join('\n')); process.exitCode = 1; }
  else console.log('\nPASS');
})().catch((e) => { console.error(e); process.exit(1); });
