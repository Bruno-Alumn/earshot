// The relay that signs in to SOCKS5 proxies (app/desktop/socks-relay.js), against a pretend
// proxy on this computer. No app, no outside network.
//   node test/socks-test.js
const net = require('net'), http = require('http'), { once } = require('events');
const { startRelay, needsRelay } = require('../app/desktop/socks-relay');
const { parseProxy } = require('../app/desktop/proxy');
let failed = 0;
const ok = (name, cond, extra) => { console.log((cond ? '  ok   ' : '  FAIL ') + name + (cond || extra === undefined ? '' : ' ' + JSON.stringify(extra))); if (!cond) failed++; };

// Takes only bob:pw. Every connection it is asked for goes to `to` (a port here). Bytes can arrive one at a time.
function fakeSocks({ to = 0, drip = false, mute = false, early = '', noLogin = false, quiet = false } = {}) {
  const seen = { logins: [], hosts: [], methods: [], raw: 0 }, open = new Set();
  const srv = net.createServer({ allowHalfOpen: quiet }, async (c) => {
    open.add(c); c.on('close', () => open.delete(c)); c.on('error', () => {}); seen.raw++;
    if (mute) return;
    let buf = Buffer.alloc(0), wake; c.on('data', function take(d) { buf = Buffer.concat([buf, d]); wake?.(); });
    const read = async (n) => { while (buf.length < n) await new Promise((r) => { wake = r; }); const x = buf.subarray(0, n); buf = buf.subarray(n); return x; };
    const say = async (b) => { if (!drip) return c.write(b); for (const x of b) { c.write(Buffer.from([x])); await new Promise((r) => setTimeout(r, 2)); } };
    const [, n] = await read(2), methods = [...await read(n)]; seen.methods.push(methods);
    if (noLogin) { await say(Buffer.from([5, 0])); } else {
      if (!methods.includes(2)) return c.end(Buffer.from([5, 255]));
      await say(Buffer.from([5, 2]));
      const [, ul] = await read(2), u = String(await read(ul)), [pl] = await read(1), p = String(await read(pl)); seen.logins.push(u + ':' + p);
      if (u + ':' + p !== 'bob:pw') return c.end(Buffer.from([1, 1]));
      await say(Buffer.from([1, 0]));
    }
    const [, , , type] = await read(4);
    const host = type === 3 ? String(await read((await read(1))[0])) : type === 1 ? [...await read(4)].join('.') : (await read(16)).toString('hex');
    const port = (await read(2)).readUInt16BE(); seen.hosts.push(`${type}:${host}:${port}`);
    if (!to) return c.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
    const s = net.connect({ port: to, host: '127.0.0.1', allowHalfOpen: quiet }); s.on('error', () => c.destroy()); c.on('close', () => s.destroy()); s.on('close', () => (s.readableEnded ? c.destroySoon() : c.destroy()));
    await once(s, 'connect'); await say(Buffer.concat([Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from(early)]));
    c.removeAllListeners('data'); if (buf.length) s.write(buf); c.pipe(s); s.pipe(c);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, seen, open, close: () => { srv.close(); for (const c of open) c.destroy(); } })));
}
const basic = (y) => 'Basic ' + Buffer.from(`${y.username}:${y.password}`).toString('base64');
// CONNECT to `host` through the relay: { code, socket, head }
const tunnel = (y, host, auth = basic(y)) => new Promise((res) => {
  const q = http.request({ host: y.host, port: y.port, method: 'CONNECT', path: host, agent: false, headers: auth ? { 'Proxy-Authorization': auth } : {} });
  q.on('connect', (r, s, head) => { s.on('error', () => {}); res({ code: r.statusCode, socket: s, head: String(head), ask: r.headers['proxy-authenticate'] }); }); q.on('error', () => res({ code: 0 })); q.end();
});
const page = (y, url, { auth = basic(y), body = '', method = 'GET' } = {}) => new Promise((res) => {
  const q = http.request({ host: y.host, port: y.port, method, path: url, agent: false, headers: { Host: new URL(url).host, ...(auth ? { 'Proxy-Authorization': auth } : {}) } }, (r) => { let t = ''; r.on('data', (d) => { t += d; }); r.on('end', () => res({ code: r.statusCode, text: t })); });
  q.on('error', () => res({ code: 0 })); q.end(body);
});
const until = async (f, ms = 8000) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10)); return f(); };
const hear = (s, n) => new Promise((r) => { let t = ''; const f = (d) => { t += d; if (t.length >= n) { s.off('data', f); r(t); } }; s.on('data', f); setTimeout(() => r(t), 8000).unref(); });

(async () => {
  let direct = 0;                                   // connections that reached the site; compared with what came through the proxy
  const echo = net.createServer((c) => { direct++; c.on('error', () => {}); c.pipe(c); }); await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const site = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { r.setHeader('X-Seen', '1'); r.end(JSON.stringify({ url: q.url, method: q.method, host: q.headers.host, b, auth: q.headers['proxy-authorization'] || null })); }); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const up = (s, login = 'bob:pw') => ({ host: '127.0.0.1', port: s.port, username: login.split(':')[0], password: login.split(':')[1] });

  const s = await fakeSocks({ to: echo.address().port }), y = await startRelay(up(s));
  ok('listens on this computer only', y.host === '127.0.0.1');
  let t = await tunnel(y, 'gateway.example:443'); t.socket.write('hello');
  ok('signs in and connects', t.code === 200 && await hear(t.socket, 5) === 'hello' && s.seen.logins.join() === 'bob:pw', [t.code, s.seen]);
  ok('the name goes to the proxy, it is not looked up here', s.seen.hosts[0] === '3:gateway.example:443', s.seen.hosts);
  const big = 'x'.repeat(3e6); t.socket.write(big); ok('large data arrives whole', (await hear(t.socket, big.length)).length === big.length);
  t.socket.destroy(); ok('closing one side closes the other', await until(() => s.open.size === 0), s.open.size);
  t = await tunnel(y, '[2001:db8::7]:443'); t.socket?.destroy(); const t4 = await tunnel(y, '10.1.2.3:443'); t4.socket?.destroy();
  ok('number addresses go as addresses', s.seen.hosts.slice(1).join() === '4:20010db8000000000000000000000007:443,1:10.1.2.3:443', s.seen.hosts);

  // the far side sends and closes at once, while the browser is slow to read
  const tail = net.createServer((c) => { c.on('error', () => {}); c.end(Buffer.alloc(900000, 'y')); }); await new Promise((r) => tail.listen(0, '127.0.0.1', r));
  const st = await fakeSocks({ to: tail.address().port }), yt = await startRelay(up(st)); let short = 0;
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const x = await tunnel(yt, 'files.example:443'); let got = x.head.length; x.socket.pause(); await new Promise((r) => setTimeout(r, 20 + i * 10));
    x.socket.on('data', (d) => { got += d.length; x.socket.pause(); setTimeout(() => x.socket.resume(), 1); }); x.socket.resume();
    await new Promise((r) => { x.socket.on('close', r); setTimeout(r, 40000).unref(); }); if (got !== 900000) short++;
  }));
  ok('the end of a download is not cut off', !short, short); ok('and those connections close', await until(() => st.open.size === 0), st.open.size);

  let n = s.seen.raw;
  t = await tunnel(y, 'gateway.example:443', null); ok('another program without the relay\'s login is refused', t.code === 407 && /Basic/.test(t.ask), t.code);
  const other = await startRelay(up(s)); t = await tunnel(y, 'gateway.example:443', basic(other)); ok('so is another account\'s', t.code === 407 && other.password !== y.password && other.port !== y.port, t.code);
  ok('and for plain pages', (await page(y, 'http://site.example/', { auth: null })).code === 407);
  ok('the proxy never hears of those', s.seen.raw === n, [n, s.seen.raw]);
  for (const bad of ['nothing', 'a:0', 'a:99999', `${'h'.repeat(256)}:443`]) { t = await tunnel(y, bad); if (t.code < 400) ok('odd address refused: ' + bad.slice(0, 10), false, t.code); }

  const sp = await fakeSocks({ to: site.address().port }), yp = await startRelay(up(sp)), r1 = await page(yp, 'http://site.example/a?b=1', { method: 'POST', body: 'body' }), g = JSON.parse(r1.text || '{}');
  ok('plain http pages work too', r1.code === 200 && g.url === '/a?b=1' && g.method === 'POST' && g.b === 'body' && g.host === 'site.example', r1);
  ok('the relay\'s login is not passed on', g.auth === null, g);

  const sd = await fakeSocks({ to: echo.address().port, drip: true, early: 'first' }), yd = await startRelay(up(sd)); t = await tunnel(yd, 'slow.example:443');
  ok('answers in pieces, and data right behind them', t.code === 200 && t.head + await hear(t.socket, 5 - t.head.length) === 'first', [t.code, t.head]); t.socket?.destroy();
  const s0 = await fakeSocks({ to: echo.address().port, noLogin: true }), y0 = await startRelay(up(s0)); t = await tunnel(y0, 'a.example:443'); ok('a proxy that turns out to need no login works', t.code === 200); t.socket?.destroy();

  // Sites that answer what Node can't pass on: that one request fails, and the app goes on (an error here would end it).
  const odd = net.createServer((c) => { c.on('error', () => {}); c.once('data', (d) => { const p = String(d).split(' ')[1];
    c.end(p === '/99' ? 'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n' : p === '/101' ? 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n' : p === '/words' ? 'HTTP/1.1 200 O\x01K\r\nContent-Length: 2\r\n\r\nok' : p === '/sum' ? 'HTTP/1.1 200 OK\r\nTrailer: X-Sum\r\nContent-Length: 2\r\n\r\nok' : p === '/junk' ? 'not http at all\r\n\r\n' : 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'); }); });
  await new Promise((r) => odd.listen(0, '127.0.0.1', r));
  const so = await fakeSocks({ to: odd.address().port }), yo = await startRelay(up(so)), died = []; process.on('uncaughtException', (e) => died.push(e.message)); process.on('unhandledRejection', (e) => died.push(String(e)));
  const raw = (path, headers = {}) => new Promise((res) => { const q = net.connect(yo.port, yo.host); let t = ''; q.on('data', (d) => { t += d; const m = /^HTTP\/1\.1 (\d+)/.exec(t); if (m) res(Number(m[1])); }); q.on('error', (e) => res(e.code)); q.on('close', () => res('closed')); setTimeout(() => res('never'), 4000).unref();
    q.write(`GET http://odd.example${path} HTTP/1.1\r\nHost: odd.example\r\nProxy-Authorization: ${basic(yo)}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}Connection: close\r\n\r\n`); });
  for (const [what, path, headers, want] of [['a status that doesn\'t exist', '/99', {}, 502], ['a status in unprintable words', '/words', {}, 502], ['an answer that names trailers', '/sum', {}, 200], ['an upgrade nobody asked for', '/101', {}, 502], ['an answer that isn\'t http', '/junk', {}, 502], ['a request that names trailers', '/', { Trailer: 'X-Sum' }, 200]]) {
    const got = await raw(path, headers); ok(`${what}: ${want}, and nothing breaks`, got === want && !died.length, [got, died]); died.length = 0;
  }
  process.removeAllListeners('uncaughtException'); process.removeAllListeners('unhandledRejection');
  ok('and those connections close', await until(() => so.open.size === 0), so.open.size);

  // The browser is done with a connection, and the far side neither closes nor says anything more.
  const deaf = net.createServer({ allowHalfOpen: true }, (c) => { c.on('error', () => {}); c.resume(); }); await new Promise((r) => deaf.listen(0, '127.0.0.1', r));
  const sq = await fakeSocks({ to: deaf.address().port, quiet: true }), yq = await startRelay(up(sq), { linger: 300 }); t = await tunnel(yq, 'quiet.example:443');
  t.socket.resume(); t.socket.allowHalfOpen = true; await new Promise((r) => setTimeout(r, 500)); ok('a quiet connection in use stays open', sq.open.size === 1 && !t.socket.destroyed);
  let shut = false; t.socket.on('close', () => { shut = true; }); t.socket.end('bye'); ok('one the browser has left is closed after a while', await until(() => shut, 3000)); t.socket.destroy(); odd.close();
  // ... but not while a download it asked for is still coming; and also when it left before the proxy had connected.
  const drops = net.createServer({ allowHalfOpen: true }, (c) => { c.on('error', () => {}); let i = 0; const go = setInterval(() => { c.write('x'.repeat(100)); if (++i === 12) { clearInterval(go); c.end(); } }, 80); c.on('close', () => clearInterval(go)); }); await new Promise((r) => drops.listen(0, '127.0.0.1', r));
  const sl = await fakeSocks({ to: drops.address().port, quiet: true }), yl = await startRelay(up(sl), { linger: 300 }); t = await tunnel(yl, 'slow.example:443');
  let came = t.head.length; t.socket.on('data', (d) => { came += d.length; }); t.socket.end(); await new Promise((r) => { t.socket.on('close', r); setTimeout(r, 5000).unref(); }); ok('a download goes on to its end after the browser has said all it wants', came === 1200, came); drops.close();
  const sw = await fakeSocks({ to: deaf.address().port, drip: true, quiet: true }), yw = await startRelay(up(sw), { linger: 300 }), early = net.connect({ port: yw.port, host: yw.host, allowHalfOpen: true }); let done = false; early.on('error', () => {}); early.on('close', () => { done = true; }); early.resume();
  early.end(`CONNECT quiet.example:443 HTTP/1.1\r\nHost: quiet.example\r\nProxy-Authorization: ${basic(yw)}\r\n\r\n`); await until(() => done, 3000); early.end(); ok('a browser that left while the proxy was connecting leaves nothing open', done && sw.seen.hosts.length === 1, [done, sw.seen.hosts]); deaf.close();

  // Whatever goes wrong: the connection fails, and nothing reaches the site another way.
  const before = direct;
  const yb = await startRelay(up(s, 'eve:pw')); t = await tunnel(yb, 'gateway.example:443'); ok('a refused login: the connection fails', t.code === 502, t.code);
  ok('and it doesn\'t ask the browser for another', !t.ask && (await page(yb, 'http://site.example/')).code === 502);
  const sf = await fakeSocks(), yf = await startRelay(up(sf)); ok('the proxy can\'t connect: fails', (await tunnel(yf, 'a.example:443')).code === 502);
  const sm = await fakeSocks({ mute: true }), ym = await startRelay(up(sm), { wait: 200 }); ok('a proxy that never answers: fails', (await tunnel(ym, 'a.example:443')).code === 502);
  s.close(); ok('the proxy is gone: fails', (await tunnel(y, 'gateway.example:443')).code === 502);
  ok('nothing went around the proxy', direct === before, [before, direct]);
  t = await tunnel(yd, 'slow.example:443'); yd.close(); const cut = await Promise.race([new Promise((r) => { t.socket.resume(); t.socket.on('close', () => r(true)); }), new Promise((r) => setTimeout(() => r(false), 1000))]);
  ok('closing the relay cuts its connections', cut && (await tunnel(yd, 'slow.example:443')).code === 0);

  const needs = (v) => needsRelay(parseProxy(v).proxy);
  ok('only SOCKS5 with a login uses it', needs('socks5://u:p@h:1') && needs('socks5h://u:p@h:1') && needs('socks://u:p@h:1') && !needs('socks5://h:1') && !needs('socks4://h:1') && !needs('h:1:u:p') && !needs(''));
  ok('a login too long for SOCKS5 is refused', !parseProxy(`socks5://u:${'p'.repeat(256)}@h:1`).ok && parseProxy(`http://u:${'p'.repeat(256)}@h:1`).ok);
  console.log(failed ? `\n${failed} FAILED` : '\nPASS'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
