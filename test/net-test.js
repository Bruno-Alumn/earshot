// Other computers that misbehave: a Webshare list that hangs or points elsewhere, and a sync
// partner that goes away in the middle of its answer. Local fakes only; no app, no internet.
//   node test/net-test.js
process.env.CT_TEST = '1'; process.env.CT_WEBSHARE_TIMEOUT = '400';
const fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const { listProxies, publicView } = require('../app/desktop/webshare');
const { createSync, seal, open, pairKey } = require('../app/desktop/sync');
let failed = 0;
const ok = (name, cond, extra) => { console.log((cond ? '  ok   ' : '  FAIL ') + name + (cond || extra === undefined ? '' : ' ' + JSON.stringify(extra))); if (!cond) failed++; };
const within = (p, ms) => Promise.race([p.then((v) => ({ v }), (e) => ({ e: e.message })), new Promise((r) => setTimeout(() => r({ never: true }), ms))]);
const listen = (f) => new Promise((r) => { const s = http.createServer(f).listen(0, '127.0.0.1', () => r(s)); });
const P = (id) => ({ id, username: 'user' + id, password: 'pw' + id, proxy_address: '10.0.0.' + id, port: 8000, valid: true });

(async () => {
  // ---- Webshare: the API key goes to Webshare only
  const calls = [];
  const fake = (pages) => async (url, o) => { calls.push([url, o.headers.Authorization]); const b = pages.shift(); return { ok: true, status: 200, json: async () => b }; };
  let r = await within(listProxies('KEY', fake([{ results: [P(1)], next: 'https://evil.example/api/v2/proxy/list/?page=2' }, { results: [P(2)], next: null }])), 2000);
  ok('a next page on another site is refused', !!r.e, r); ok('and never gets the key', !calls.some(([u]) => u.includes('evil')), calls.map((c) => c[0]));
  calls.length = 0;
  r = await within(listProxies('KEY', fake([{ results: [P(1)], next: 'http://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=2' }, { results: [P(2)], next: null }])), 2000);
  ok('a next page given as http is read over https', r.v?.length === 2 && calls.every(([u]) => u.startsWith('https://proxy.webshare.io/')), calls.map((c) => c[0]));
  ok('what the dashboard gets has no username or password', !/user1|pw1/.test(JSON.stringify(publicView(r.v?.[0] || {}))), publicView(r.v?.[0] || {}));
  const hang = await listen(() => {});
  process.env.CT_WEBSHARE_API = `http://127.0.0.1:${hang.address().port}`;
  r = await within(listProxies('KEY'), 3000); ok('a list that never comes says so', /too long/.test(r.e || ''), r);
  const half = await listen((_q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.write('{"results": ['); });
  process.env.CT_WEBSHARE_API = `http://127.0.0.1:${half.address().port}`;
  r = await within(listProxies('KEY'), 3000); ok('nor does one that stops half-way hang', /too long/.test(r.e || ''), r);

  // ---- sync: the partner's connection dies part-way through its answer
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-'));
  const own = await listen((_q, s) => { s.setHeader('content-type', 'application/json'); s.end('{}'); });
  let asked = 0;
  const cut = await listen((q, s) => { asked++; q.resume(); s.writeHead(200, { 'Content-Length': 5e6 }); s.write('{"n":'); setTimeout(() => s.destroy(), 100); });
  const id = 'a'.repeat(16);
  fs.writeFileSync(path.join(dir, 'sync.json'), JSON.stringify({ installId: 'b'.repeat(16), name: 'A', last: {},
    peers: [{ id, name: 'Other', addrs: ['127.0.0.1'], port: cut.address().port, keyStore: { key: Buffer.alloc(32, 7).toString('base64') } }] }));
  const y = createSync({ stateFile: path.join(dir, 'sync.json'), serverBase: `http://127.0.0.1:${own.address().port}`, port: require('./ports')()[0], name: 'A' });
  r = await within(y.syncNow(), 6000);
  ok('a sync whose partner goes away ends with an error', asked > 0 && !r.never && !!r.v?.[id]?.error, [asked, r]);
  y.stop(); fs.rmSync(dir, { recursive: true, force: true });

  // ---- sync: who is asking, when, and how much
  const KEY = Buffer.alloc(32, 7), ME = 'b'.repeat(16), OTHER = 'a'.repeat(16), made = [], [P1, P2, P3] = require('./ports')(3);
  // One install with a pretend transcription server; `api` answers its /api/sync/ requests.
  const install = async ({ me = ME, port = P1, peers = [{ id: OTHER, name: 'Other', addrs: ['127.0.0.1'], port: P2 }], api = {} } = {}) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'net-')), asked = [];
    const s = await listen((q, r) => { asked.push(q.url); const op = new URL(q.url, 'http://x').pathname.split('/').pop(), v = q.url.length > 8000 ? undefined : (api[op] || (() => ({})))(new URL(q.url, 'http://x').searchParams, r, d); if (v === null) return; r.statusCode = v === undefined ? 414 : 200; r.end(v === undefined ? 'Failed to parse' : JSON.stringify(v)); });
    fs.writeFileSync(path.join(d, 'sync.json'), JSON.stringify({ installId: me, name: me[0].toUpperCase(), last: {}, peers: peers.map((p) => ({ ...p, keyStore: { key: (p.key || KEY).toString('base64') } })) }));
    const x = createSync({ stateFile: path.join(d, 'sync.json'), serverBase: `http://127.0.0.1:${s.address().port}`, port, name: me[0].toUpperCase() });
    made.push([x, s, d]); x.start(); for (let i = 0; i < 100 && peers.length && !x.view().listening; i++) await new Promise((r) => setTimeout(r, 20));
    return { x, asked, dir: d };
  };
  const post = (port, body, headers = {}) => new Promise((res) => {
    const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/earshot-sync/v1', agent: false, headers }, (a) => { let t = ''; a.on('data', (c) => { t += c; }); a.on('end', () => res({ status: a.statusCode, body: JSON.parse(t || '{}') })); a.on('error', () => res({ cut: true })); });
    q.on('error', () => res({ cut: true })); q.end(body);
  });
  let n = 0; const ask = (ago, o = {}) => post(P1, JSON.stringify({ from: OTHER, ...seal(o.key || KEY, { ts: Date.now() - ago, rid: o.rid || 'request-number-' + n++, op: 'hello' }, `req:${OTHER}`) }), { 'X-Earshot-From': OTHER });
  const one = await install();
  r = await ask(0); ok('a request from now is answered', r.status === 200 && !!r.body.n, r);
  r = await ask(600000); ok('one signed 10 minutes ago is refused, and says it is the clock', r.status === 400 && r.body.error === 'clock', r);
  r = await ask(-600000); ok('so is one from 10 minutes ahead', r.status === 400 && r.body.error === 'clock', r);
  r = await ask(170000); ok('up to 3 minutes apart is fine', r.status === 200, r);
  await ask(0, { rid: 'the-same-request-twice' }); r = await ask(0, { rid: 'the-same-request-twice' }); ok('the same request twice is refused', r.body.error === 'replay', r);
  r = await ask(0, { key: Buffer.alloc(32, 9) }); ok('and one with the wrong key', r.status === 403 && r.body.error === 'bad-key', r);
  const big = Buffer.alloc(200000, 'x');
  // (a refusal comes before a long body is in, and can cut it off before the answer is read: the reason is checked with a short one)
  for (const [body, cut] of [['x', false], [big, true]]) {
    r = await post(P1, body, { 'X-Earshot-From': 'c'.repeat(16) }); ok(`an unknown computer can't send anything (${body.length} bytes)`, (cut && r.cut) || (r.status === 403 && r.body.error === 'unpaired'), r);
    r = await post(P1, body, { 'X-Earshot-Pair': '1' }); ok('nor someone pairing while no code is shown', (cut && r.cut) || r.body?.error === 'no-pairing', r);
  }
  const code = (await one.x.startPairing()).code.split(' ').at(-1);
  r = await post(P1, big, { 'X-Earshot-Pair': '1', 'Content-Length': big.length }); ok('while a code is shown, a pairing request has to be small', r.cut || r.status === 413, r);
  r = await post(P1, big, { 'X-Earshot-Pair': '1', 'Transfer-Encoding': 'chunked' }); ok('also when it doesn\'t say how big it is', r.cut || r.status === 400, r);
  r = await post(P1, 'x', { 'X-Earshot-From': OTHER, 'Content-Length': 300 * 1024 * 1024 }); ok('and a paired computer has a limit too', r.cut || r.status === 413, r);
  r = await post(P1, JSON.stringify(seal(pairKey(code.replace(/-/g, '')), { ts: Date.now() - 600000, installId: 'd'.repeat(16), name: 'D', epk: 'x' }, 'pair')), { 'X-Earshot-Pair': '1' });
  ok('the right code from a computer whose clock is off: says it is the clock', r.body.error === 'clock' && !!one.x.view().pairing, r);

  // what you are told
  const say = async (error, status, more) => { const f = await listen((q, a) => { q.resume(); a.statusCode = status; a.end(JSON.stringify({ error })); }); const i = await install({ me: 'e'.repeat(16), port: P3, peers: [{ id: OTHER, name: 'Other', addrs: ['127.0.0.1'], port: f.address().port }], ...more }); const v = (await i.x.syncNow())[OTHER].error; const j = (await i.x.join(`127.0.0.1:${f.address().port} ABCD-EFGH-JKMN-PQRS`)).error; i.x.stop(); f.close(); return [v, j]; };
  r = await say('clock', 400); ok('clocks apart: sync and pairing both say so', r.every((t) => /clocks/.test(t)), r);
  r = await say('bad request', 400); ok('a version that gives no reason: the code or the clocks', /code.*clocks/.test(r[1]), r);
  r = await one.x.join((await one.x.startPairing()).code.replace(/^\S+/, `127.0.0.1:${P1}`)); ok('this computer\'s own code: says so', /own/.test(r.error), r);
  r = await say('bad-key', 403); ok('keys that no longer match: says to pair again', /Pair them again/.test(r[0]), r);

  // An old address of the other computer now belongs to someone else's Earshot (127.0.0.1, which doesn't
  // know this one); the right one answers on ::1.
  const right = http.createServer((q, a) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { const m = open(KEY, JSON.parse(b), `req:${ME.replace(/b/g, 'f')}`); seenOps.push(m.op); a.end(JSON.stringify(seal(KEY, { ok: true, rid: m.rid, out: m.op === 'manifest' ? { days: {}, parts: {} } : {} }, `res:${ME.replace(/b/g, 'f')}`))); }); });
  const wrong = await listen((q, a) => { q.resume(); a.statusCode = 403; a.end('{"error":"unpaired"}'); }), seenOps = [];
  const v6 = await new Promise((res) => { right.once('error', () => res(false)); right.listen(wrong.address().port, '::1', () => res(true)); });
  if (!v6) console.log('  skip another computer at the old address (no IPv6 here)');
  if (v6) {
    const i = await install({ me: 'f'.repeat(16), port: P3, peers: [{ id: OTHER, name: 'Other', addrs: ['127.0.0.1', '::1'], port: wrong.address().port }], api: { manifest: () => ({ days: {}, parts: {} }) } });
    r = (await i.x.syncNow())[OTHER]; ok('another computer at the old address: the right one is still found', !r.error && r.addr === '::1', [r, seenOps]); i.x.stop(); right.close();
  }
  wrong.close();

  // A long history to send, after a deletion there: asked for in pieces the server's address line can hold.
  const days = Object.fromEntries(Array.from({ length: 700 }, (_, k) => [new Date(Date.UTC(2020, 0, 1 + k)).toISOString().slice(0, 10), 'h' + k]));
  const got = [], inbox = {}; let imports = 0;
  const far = await install({ me: OTHER, port: P2, peers: [{ id: ME, name: 'B', addrs: ['127.0.0.1'], port: P1 }], api: { manifest: (_q, _r, d) => ({ days: {}, parts: { deleted: 'x' }, inbox: path.join(d, 'inbox') }), keys: () => ({}), parts: () => ({ deleted: [{ id: 'd1' }] }), import: (q, _r, d) => { const b = JSON.parse(fs.readFileSync(path.join(d, 'inbox', q.get('name') + '.json'))); got.push(...b.records); return { added: b.records.length }; } } });
  one.x.stop();
  const near = await install({ api: { manifest: (_q, _r, d) => ({ days, parts: { deleted: 'y' }, inbox: path.join(d, 'inbox') }), keys: (q) => Object.fromEntries(q.get('days').split(',').map((d) => [d, ['k' + d]])), records: (q) => [['k' + q.get('day'), { t: 1 }]], parts: () => ({ deleted: [] }), import: () => { imports++; return { added: 0 }; } } });
  r = (await near.x.syncNow())[OTHER]; ok('700 days to send go across', !r.error && got.length === 700 && imports === 1, [r, got.length]);
  { const c = near.asked.filter((u) => u.includes('/commit?')).map((u) => new URL(u, 'http://x').searchParams.get('names')); ok('what is agreed on at the end is only what this round moved', c.length === 1 && c[0] === 'deleted', c); }
  near.x.stop(); far.x.stop();
  // The transcription server stops before it has read what came: no transcript is left lying in the inbox.
  const gone = await install({ me: ME, port: P1, api: { manifest: (_q, _r, d) => ({ days: {}, parts: { names: 'y' }, inbox: (inbox.d = path.join(d, 'inbox')) }), import: (_q, a) => { a.destroy(); return null; } } });
  const other = await install({ me: OTHER, port: P2, peers: [{ id: ME, name: 'B', addrs: ['127.0.0.1'], port: P1 }], api: { manifest: (_q, _r, d) => ({ days: {}, parts: { names: 'x' }, inbox: path.join(d, 'inbox') }), parts: () => ({ names: { a: 'b' } }) } });
  r = (await gone.x.syncNow())[OTHER]; ok('a server that stops half-way leaves nothing in the inbox', !!r.error && fs.existsSync(inbox.d) && !fs.readdirSync(inbox.d).length, [r, inbox.d && fs.readdirSync(inbox.d)]); void other;
  gone.x.stop(); other.x.stop();
  // The import fails on the server, or the file can't be written: same, nothing left.
  const sick = await install({ me: ME, port: P1, api: { manifest: (_q, _r, d) => ({ days: {}, parts: { names: 'y' }, inbox: (inbox.d = path.join(d, 'inbox')) }), import: () => ({ error: 'disk full' }) } });
  const o2 = await install({ me: OTHER, port: P2, peers: [{ id: ME, name: 'B', addrs: ['127.0.0.1'], port: P1 }], api: { manifest: (_q, _r, d) => ({ days: {}, parts: { names: 'x' }, inbox: path.join(d, 'inbox') }), parts: () => ({ names: { a: 'b' } }) } });
  r = (await sick.x.syncNow())[OTHER]; ok('nor does an import the server refuses, and it says why', /disk full/.test(r.error) && !fs.readdirSync(inbox.d).length, [r, fs.readdirSync(inbox.d)]);
  const write = fs.writeFileSync; fs.writeFileSync = (f, ...a) => { if (String(f).includes('inbox')) { write(f, '{"half'); throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }); } return write(f, ...a); };
  r = (await sick.x.syncNow())[OTHER]; fs.writeFileSync = write; ok('nor a file the disk cuts off', /ENOSPC/.test(r.error) && !fs.readdirSync(inbox.d).length, [r, fs.readdirSync(inbox.d)]);
  sick.x.stop(); o2.x.stop();
  // An answer that can't be read (another program on that port, a wrong key on the way back).
  const garble = await listen((q, a) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { const m = open(KEY, JSON.parse(b), `req:${'e'.repeat(16)}`), good = seal(KEY, { ok: true, rid: m.rid, out: {} }, `res:${'e'.repeat(16)}`); a.end(JSON.stringify(m.op === 'hello' ? good : { n: 'AAAA', c: 'AAAA', t: 'AAAA' })); }); });
  const g1 = await install({ me: 'e'.repeat(16), port: P3, peers: [{ id: OTHER, name: 'Other', addrs: ['127.0.0.1'], port: garble.address().port }], api: { manifest: () => ({ days: {}, parts: {} }) } });
  const logs = (await g1.x.syncNow())[OTHER]; ok('an answer that can\'t be read: says so in words', /something unexpected/.test(logs.error), logs); g1.x.stop(); garble.close();

  // A list of paired computers with odd entries in it doesn't stop sync from starting.
  const kst = { key: KEY.toString('base64') };
  for (const [what, st] of [['odd entries', { installId: ME, peers: [null, 5, { id: 'x' }, { id: OTHER, name: 'Other', keyStore: kst }, { id: OTHER, name: 'Other', addrs: ['127.0.0.1'], port: P2, keyStore: kst }], last: { [OTHER]: 5 } }], ['no list at all', { installId: 7, peers: 'x', last: 3 }]]) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'net-')); fs.writeFileSync(path.join(d, 'sync.json'), JSON.stringify(st));
    let x, e = null; try { x = createSync({ stateFile: path.join(d, 'sync.json'), serverBase: 'http://127.0.0.1:1', port: P3, name: 'Z' }); r = await x.syncNow(); } catch (err) { e = err.message; }
    ok(`${what}: sync still starts, with the good ones`, !e && (what !== 'odd entries' || !!r[OTHER]?.error) && x.view().peers.length === (what === 'odd entries' ? 1 : 0) && /^[a-f0-9]{16}$/.test(x.installId), [e, x?.view().peers]); fs.rmSync(d, { recursive: true, force: true });
  }

  // The disk is full while pairing: neither computer believes in a pairing the other hasn't kept.
  const full = (x, f) => { const real = fs.renameSync; fs.renameSync = (a, b) => { if (String(b).startsWith(x.dir)) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); return real(a, b); }; return f().finally(() => { fs.renameSync = real; }); };
  const A = await install({ me: '1'.repeat(16), port: P1, peers: [] }), B = await install({ me: '2'.repeat(16), port: P2, peers: [] });
  const pair = async () => B.x.join((await A.x.startPairing()).code.replace(/^\S+/, `127.0.0.1:${P1}`));
  r = await full(A, pair); ok('the other computer can\'t save the pairing: says so, and nobody is paired', /other computer couldn't save/i.test(r.error) && !A.x.view().peers.length && !B.x.view().peers.length, r);
  r = await full(B, pair); ok('this one can\'t: says so too', /on this computer/i.test(r.error) && !B.x.view().peers.length, r);
  r = await pair(); ok('with room again it works', r.ok && A.x.view().peers.length === 1 && B.x.view().peers.length === 1, r);
  // (pairing starts a round by itself a second later: on a slow computer that one can still be busy)
  const synced = async (x) => { let s; while ((s = await x.syncNow()).busy) await new Promise((f) => setTimeout(f, 50)); return s; };
  r = await full(A, pair); ok('a failed new pairing leaves the working one alone', !!r.error && A.x.view().peers.length === 1 && !(await synced(B.x))['1'.repeat(16)].error?.includes('Pair them again'), r);
  A.x.stop(); B.x.stop();
  const { parseCode } = require('../app/desktop/sync');
  const bare6 = parseCode('fd7a:115c:a1e0::1234 ABCD-EFGH-JKMN-PQR2');
  const br6 = parseCode('[fd7a:115c:a1e0::1234]:8767 ABCD-EFGH-JKMN-PQR2');
  const badP = parseCode('100.64.1.2:99999 ABCD-EFGH-JKMN-PQR2');
  const badH1 = parseCode('evil.com/x ABCD-EFGH-JKMN-PQR2');
  const badH2 = parseCode('u@100.64.1.2 ABCD-EFGH-JKMN-PQR2');
  ok('parseCode keeps bare IPv6 intact, parses bracketed IPv6:port, rejects bad hosts and ports > 65535', bare6?.host === 'fd7a:115c:a1e0::1234' && bare6?.port === null && br6?.host === 'fd7a:115c:a1e0::1234' && br6?.port === 8767 && badP === null && badH1 === null && badH2 === null, [bare6, br6, badP, badH1, badH2]);
  // Repeated bad-key requests from one IP hit 429 rate limit
  const rl = await install({ me: OTHER, port: P3, peers: [{ id: ME, name: 'A', addrs: ['127.0.0.1'], port: P1 }] });
  const postBad = () => new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port: P3, path: '/earshot-sync/v1', method: 'POST', headers: { 'X-Earshot-From': ME, 'Content-Type': 'application/json' } }, (a) => { a.resume(); a.on('end', () => res(a.statusCode)); });
    req.on('error', rej); req.end(JSON.stringify({ from: ME, n: 'AAAA', c: 'AAAA', t: 'AAAA' }));
  });
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push(await postBad());
  ok('repeated bad-key sync requests get rate-limited with 429', codes.slice(0, 10).every((c) => c === 403) && codes[10] === 429 && codes[11] === 429, codes);
  rl.x.stop();
  for (const [x, s, d] of made) { x.stop(); s.close(); fs.rmSync(d, { recursive: true, force: true }); }
  console.log(failed ? `\n${failed} FAILED` : '\nPASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
