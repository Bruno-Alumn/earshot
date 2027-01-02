// Chromium can use a SOCKS5 proxy but can't sign in to one: it only ever offers "no login".
// For an account whose SOCKS5 proxy wants a username and password, the app runs this small
// relay on this computer. Chromium talks to it as an ordinary HTTP proxy, and it signs in to
// the real one. Each account has its own relay, port and one-time login, so no other program
// (and no other account) can use it. It has no way around the proxy: if that can't be reached
// or refuses the login, the connection fails.
'use strict';
const net = require('net'), http = require('http'), crypto = require('crypto');

const WAIT = 20000;               // for the proxy to answer and connect
const MAX = 255;                  // SOCKS5 allows this many bytes for a name, a username and a password

function ipv6Bytes(host) {
  let h = host.split('%')[0];
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) h = v4[1] + ((+v4[2] << 8) | +v4[3]).toString(16) + ':' + ((+v4[4] << 8) | +v4[5]).toString(16);
  const [a, b] = h.split('::'), l = a ? a.split(':') : [], r = b ? b.split(':') : [];
  const all = b === undefined ? l : [...l, ...Array(8 - l.length - r.length).fill('0'), ...r];
  return Buffer.from(all.flatMap((x) => { const n = parseInt(x, 16); return [n >> 8, n & 255]; }));
}
// Host names go to the proxy as they are: looking them up here would tell this network where you go.
function address(host) {
  const v = net.isIP(host);
  if (v === 4) return Buffer.from([1, ...host.split('.').map(Number)]);
  if (v === 6) return Buffer.concat([Buffer.from([4]), ipv6Bytes(host)]);
  const n = Buffer.from(host);
  if (!n.length || n.length > MAX) throw new Error('bad host name');
  return Buffer.concat([Buffer.from([3, n.length]), n]);
}

// A connection to host:port through the SOCKS5 proxy `up` ({ host, port, username, password }).
function throughSocks(up, host, port, { wait = WAIT, sockets, watch } = {}) {
  return new Promise((resolve, reject) => {
    if (watch?.destroyed) return reject(new Error('client closed'));
    const s = net.connect({ host: up.host, port: up.port });
    if (sockets) { sockets.add(s); s.once('close', () => sockets.delete(s)); }
    let buf = Buffer.alloc(0), step = 0, settled = false;
    const onWatchClose = () => fail('client closed');
    const cleanup = () => { clearTimeout(timer); if (watch) watch.off('close', onWatchClose); };
    const fail = (m) => { if (settled) return; settled = true; cleanup(); s.destroy(); reject(new Error(m)); };
    const timer = setTimeout(() => fail('the proxy took too long'), wait);
    if (watch) watch.once('close', onWatchClose);
    const onError = (e) => fail(e.message), onClose = () => fail('the proxy closed the connection');
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      try { for (;;) {
        if (step === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 5 || (buf[1] !== 2 && buf[1] !== 0)) return fail('the proxy takes no username and password');
          const login = buf[1] === 2; buf = buf.subarray(2); step = login ? 1 : 2;
          if (login) { const u = Buffer.from(up.username), p = Buffer.from(up.password); s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p])); } else ask();
        } else if (step === 1) {
          if (buf.length < 2) return;
          if (buf[1] !== 0) return fail('the proxy refused the login');
          buf = buf.subarray(2); step = 2; ask();
        } else {
          if (buf.length < 5) return;
          if (buf[0] !== 5 || buf[1] !== 0) return fail('the proxy could not connect (' + buf[1] + ')');
          if (buf[3] !== 1 && buf[3] !== 3 && buf[3] !== 4) return fail('bad proxy reply');
          const n = buf[3] === 1 ? 10 : buf[3] === 4 ? 22 : 7 + buf[4];
          if (buf.length < n) return;
          settled = true; cleanup();
          s.pause(); s.off('data', onData); s.off('error', onError); s.off('close', onClose);
          s.on('error', () => s.destroy());
          if (buf.length > n) s.unshift(buf.subarray(n));
          return resolve(s);
        }
      } } catch (e) { fail(e.message); }
    };
    const ask = () => s.write(Buffer.concat([Buffer.from([5, 1, 0]), address(host), Buffer.from([port >> 8, port & 255])]));
    s.setNoDelay(true); s.setKeepAlive(true, 60000);
    s.on('error', onError); s.on('close', onClose); s.on('data', onData);
    s.once('connect', () => s.write(Buffer.from([5, 2, 0, 2])));
  });
}

// Starts a relay for one proxy. Returns { host, port, username, password, close() }: what Chromium is given.
async function startRelay(up, { wait = WAIT, linger = 10000 } = {}) {
  const username = 'earshot', password = crypto.randomBytes(24).toString('hex');
  const want = Buffer.from('Basic ' + Buffer.from(username + ':' + password).toString('base64'));
  const allowed = (q) => { const got = Buffer.from(String(q.headers['proxy-authorization'] || '')); return got.length === want.length && crypto.timingSafeEqual(got, want); };
  const sockets = new Set();
  const target = (url) => {                 // host:port or [::1]:port
    const m = /^(?:\[([0-9a-f:.]+)\]|([^\s:/?#@[\]]+)):(\d{1,5})$/i.exec(url || '');
    const port = m ? Number(m[3]) : 0;
    return port > 0 && port < 65536 ? { host: m[1] || m[2], port } : null;
  };
  const srv = http.createServer((q, r) => {                   // plain http:// pages
    const no = (code, h = {}) => { q.resume(); if (!r.headersSent) r.writeHead(code, http.STATUS_CODES[code], { Connection: 'close', ...h }); r.end(); };      // (its own words: the site's can be what failed)
    if (!allowed(q)) return no(407, { 'Proxy-Authenticate': 'Basic realm="Earshot"' });
    let u; try { u = new URL(q.url); } catch { return no(400); }
    if (u.protocol !== 'http:') return no(400);
    const headers = { ...q.headers, connection: 'close' };
    delete headers['proxy-authorization']; delete headers['proxy-connection']; delete headers.trailer;
    throughSocks(up, u.hostname.replace(/^\[|\]$/g, ''), Number(u.port) || 80, { wait, sockets, watch: r }).then((s) => {
      if (r.destroyed || s.destroyed) { s.destroy(); if (!r.destroyed) no(502); return; }
      // (An answer Node can't pass on, like a status it doesn't know, throws: that fails this request, not the app.)
      const failed = () => { s.destroy(); if (r.headersSent) r.destroy(); else no(502); };
      r.on('close', () => s.destroy());
      try {
        const f = http.request({ method: q.method, path: u.pathname + u.search, headers, setHost: false, createConnection: () => s }, (a) => {
          a.on('error', () => r.destroy());
          try { r.writeHead(a.statusCode, a.statusMessage, a.rawHeaders.filter((_, i, h) => !/^trailer$/i.test(h[i - (i % 2)]))); a.pipe(r); } catch { failed(); }
        });
        f.on('error', failed); f.on('upgrade', failed);
        f.on('socket', () => process.nextTick(() => s.resume()));      // (it arrives paused)
        q.pipe(f);
      } catch { failed(); }
    }, () => no(502));
  });
  srv.on('connect', (q, c, head) => {
    c.on('error', () => c.destroy());
    const no = (line, h = '') => c.end(`HTTP/1.1 ${line}\r\n${h}Content-Length: 0\r\nConnection: close\r\n\r\n`);
    if (!allowed(q)) return no('407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="Earshot"\r\n');
    const t = target(q.url);
    if (!t) return no('400 Bad Request');
    throughSocks(up, t.host, t.port, { wait, sockets, watch: c }).then((s) => {
      if (c.destroyed || s.destroyed) { s.destroy(); c.destroy(); return; }
      c.setNoDelay(true); c.setKeepAlive(true, 60000);
      c.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head && head.length) s.write(head);
      // One side closed: what it sent last still goes out before the other is closed.
      const follow = (from, to) => from.on('close', () => (from.readableEnded ? to.destroySoon() : to.destroy()));
      follow(c, s); follow(s, c);
      // The browser is gone, but the far side neither closes nor sends anything: don't keep the pair open for ever.
      const left = () => {
        let t;
        const again = () => { clearTimeout(t); t = setTimeout(() => { s.destroy(); c.destroy(); }, linger).unref(); };
        const stop = () => { clearTimeout(t); s.off('data', again); };
        s.on('data', again); s.once('close', stop); c.once('close', stop);
        again();
      };
      if (c.readableEnded) left(); else c.once('end', left);
      c.pipe(s); s.pipe(c);
    }, () => no('502 Bad Gateway'));
  });
  srv.on('upgrade', (_q, c) => c.destroy());                  // (Chromium uses CONNECT for these)
  srv.on('clientError', (_e, c) => c.destroy());
  srv.on('connection', (c) => { sockets.add(c); c.once('close', () => sockets.delete(c)); });
  await new Promise((ok, no) => { srv.once('error', no); srv.listen(0, '127.0.0.1', ok); });
  srv.on('error', () => {});
  return { host: '127.0.0.1', port: srv.address().port, username, password,
    close() { srv.close(); for (const s of sockets) s.destroy(); } };
}

// Does this proxy (from parseProxy) need the relay?
const needsRelay = (proxy) => !!(proxy && proxy.username && /^socks5?h?$/.test(proxy.scheme));

module.exports = { startRelay, needsRelay };
