// Proxy parsing: the formats one account's proxy field accepts, what Chromium
// is given, and what the accounts list is allowed to show.
//   node test/proxy-test.js
const { parseProxy, redactProxy, proxyLogin, pickProxyLogin } = require('../app/desktop/proxy.js');

let failed = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) { failed++; console.log('FAIL', name, extra); }
  else console.log('ok  ', name);
};
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// No proxy: follow the system, or explicitly direct.
eq('empty -> system', parseProxy('').config, { mode: 'system' });
eq('spaces -> system', parseProxy('   ').config, { mode: 'system' });
eq('direct -> direct', parseProxy('direct').config, { mode: 'direct' });

// Webshare's list line: address:port:username:password.
{
  const p = parseProxy('p.webshare.io:80:alice:s3cret');
  ok('webshare list parses', p.ok);
  eq('webshare list rules', p.config, { mode: 'fixed_servers', proxyRules: 'p.webshare.io:80' });
  eq('webshare list user', p.proxy.username, 'alice');
  eq('webshare list pass', p.proxy.password, 's3cret');
}
// Webshare's proxy URL, including a percent-encoded password.
{
  const p = parseProxy('http://alice-rotate:p%40ss@p.webshare.io:80');
  ok('webshare URL parses', p.ok);
  eq('webshare URL pass', p.proxy.password, 'p@ss');
  eq('webshare URL rules', p.config.proxyRules, 'p.webshare.io:80');
}
// Other common shapes.
eq('host:port', parseProxy('proxy.example.com:3128').config, { mode: 'fixed_servers', proxyRules: 'proxy.example.com:3128' });
eq('socks5', parseProxy('socks5://u:p@127.0.0.1:1080').config, { mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1080' });
eq('socks5h -> socks5', parseProxy('socks5h://127.0.0.1:1080').config.proxyRules, 'socks5://127.0.0.1:1080');
eq('socks4', parseProxy('socks4://127.0.0.1:1080').config.proxyRules, 'socks4://127.0.0.1:1080');
eq('https proxy', parseProxy('https://u:p@proxy.example.com:443').config.proxyRules, 'https://proxy.example.com:443');
eq('user:pass@host:port', parseProxy('u:p@proxy.example.com:3128').proxy.host, 'proxy.example.com');
eq('user:pass:host:port', parseProxy('u:p:proxy.example.com:3128').proxy.host, 'proxy.example.com');
eq('user:pass:host:port port', parseProxy('u:p:proxy.example.com:3128').proxy.port, 3128);
eq('space separated', parseProxy('proxy.example.com 3128 u p').proxy.username, 'u');
eq('IPv6', parseProxy('[::1]:8080:u:p').config.proxyRules, '[::1]:8080');
eq('password with colon', parseProxy('proxy.example.com:3128:u:a:b').proxy.password, 'a:b');
eq('PAC', parseProxy('pac:https://example.com/proxy.pac').config, { mode: 'pac_script', pacScript: 'https://example.com/proxy.pac' });

// Bad input must explain itself, not guess.
for (const bad of ['socks5://', 'proxy.example.com:0', 'proxy.example.com:99999', 'ftp://proxy.example.com:21', 'justahost', 'http://']) {
  const p = parseProxy(bad);
  ok(`rejects ${bad || 'empty-ish'}`, !p.ok && !!p.error, JSON.stringify(p));
}

// The accounts list never gets the password.
ok('redacts password', !redactProxy('http://alice:s3cret@p.webshare.io:80').includes('s3cret'));
ok('redacts list password', !redactProxy('p.webshare.io:80:alice:s3cret').includes('s3cret'));
eq('redacted label', redactProxy('p.webshare.io:80:alice:s3cret'), 'http://alice:***@p.webshare.io:80');
eq('redacted without credentials', redactProxy('proxy.example.com:3128'), 'http://proxy.example.com:3128');

// Chromium asks for credentials by proxy host and port.
eq('login matches', proxyLogin('p.webshare.io:80:alice:s3cret', 'p.webshare.io', 80), { username: 'alice', password: 's3cret' });
eq('login host mismatch', proxyLogin('p.webshare.io:80:alice:s3cret', 'other.example.com', 80), null);
eq('login port mismatch', proxyLogin('p.webshare.io:80:alice:s3cret', 'p.webshare.io', 81), null);
eq('login without credentials', proxyLogin('proxy.example.com:3128', 'proxy.example.com', 3128), null);

// A PAC address's username and password never reach the accounts list either.
ok('PAC credentials redacted', !redactProxy('pac:https://bob:hunter2@pac.example.com/x.pac').includes('hunter2'));
eq('PAC without credentials unchanged', redactProxy('pac:https://pac.example.com/x.pac'), 'PAC https://pac.example.com/x.pac');

// A sign-in request from no window: answered only when exactly one account uses that proxy.
const accA = { proxy: 'p.webshare.io:80:alice:s3cret' }, accB = { proxy: 'p.webshare.io:80:bob:hunter2' }, accC = { proxy: 'other.example.com:8080:carol:pw' };
eq('the asking window\'s own account answers', pickProxyLogin([accA, accB], accB, 'p.webshare.io', 80), { username: 'bob', password: 'hunter2' });
eq('no window, one account on that proxy: its credentials', pickProxyLogin([accA, accC], null, 'p.webshare.io', 80), { username: 'alice', password: 's3cret' });
eq('no window, two accounts share the address: nobody signs in as the other', pickProxyLogin([accA, accB], null, 'p.webshare.io', 80), null);
eq('no window, two accounts with the same credentials: fine', pickProxyLogin([accA, { ...accA }], null, 'p.webshare.io', 80), { username: 'alice', password: 's3cret' });
eq('an IPv6 proxy asked about in brackets: its login', pickProxyLogin([accA], { proxy: 'http://u:pw@[2001:db8::1]:8080' }, '[2001:db8::1]', 8080), { username: 'u', password: 'pw' });
eq('no window, same username but another password: neither', pickProxyLogin([accA, { proxy: 'p.webshare.io:80:alice:other' }], null, 'p.webshare.io', 80), null);
eq('no window, another port on the same host is another proxy', pickProxyLogin([accA, { proxy: 'p.webshare.io:81:bob:x' }], null, 'p.webshare.io', 80), { username: 'alice', password: 's3cret' });
eq('no window, no account on that proxy', pickProxyLogin([accA], null, 'nowhere.example.com', 80), null);

// A host is only a host: '=', ';' and ',' would turn it into a list of rules for the browser, and unmatched traffic would go out directly.
for (const bad of ['http=1.2.3.4:8080', '1.2.3.4;direct:8080', '1.2.3.4,direct:80:u:p']) ok(`rejects ${bad}`, !parseProxy(bad).ok);

// A sign-in asked for outside any window is answered only when it can't be the wrong account's.
const P = (proxy) => ({ proxy }), login = { username: 'alice', password: 's3cret' };
eq('owner known: their own login', pickProxyLogin([P('p.webshare.io:80:bob:x')], P('p.webshare.io:80:alice:s3cret'), 'p.webshare.io', 80), login);
eq('owner known, no proxy: nothing', pickProxyLogin([P('p.webshare.io:80:bob:x')], P(''), 'p.webshare.io', 80), null);
eq('one account on it: its login', pickProxyLogin([P('p.webshare.io:80:alice:s3cret'), P('')], null, 'p.webshare.io', 80), login);
eq('two logins on one address: neither', pickProxyLogin([P('p.webshare.io:80:alice:s3cret'), P('p.webshare.io:80:bob:x')], null, 'p.webshare.io', 80), null);
eq('one of them without a login: neither', pickProxyLogin([P('p.webshare.io:80:alice:s3cret'), P('p.webshare.io:80')], null, 'p.webshare.io', 80), null);
eq('nobody on it: nothing', pickProxyLogin([P('p.webshare.io:80:alice:s3cret')], null, 'other.example.com', 80), null);
ok('a PAC address hides its login', !redactProxy('pac:https://u:s3cret@example.com/p.pac').includes('s3cret'));

// Unencoded #, ?, / in passwords whose prefix looks like a port must fall through to fromList, not parse username as host.
const pHash = parseProxy('http://user:123#pass@1.2.3.4:8080');
ok('unencoded # in password parses real host and password', pHash.ok && pHash.proxy.host === '1.2.3.4' && pHash.proxy.port === 8080 && pHash.proxy.username === 'user' && pHash.proxy.password === '123#pass', pHash);
const pQ = parseProxy('socks5://user:456?a/b@1.2.3.4:1080');
ok('unencoded ? and / in password parse real host and password', pQ.ok && pQ.proxy.host === '1.2.3.4' && pQ.proxy.port === 1080 && pQ.proxy.username === 'user' && pQ.proxy.password === '456?a/b', pQ);

if (failed) { console.log(`\n${failed} FAILED`); process.exitCode = 1; }
else console.log('\nPASS');
