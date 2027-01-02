// The dashboard page in a hidden browser against a fake server (no app, no speech model):
// lines arriving while a day is being read, rewrites, midnight, very long logs, keyboard use.
//   node test/dashboard-test.js [part of a test's name]...        (DASHBOARD=<file> tests another copy of the page)
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const html = fs.readFileSync(process.env.DASHBOARD || path.join(__dirname, '..', 'server', 'dashboard', 'index.html'), 'utf8');
let failed = 0;
const ok = (name, cond, extra) => { if (cond) console.log('  ok   ' + name); else { failed++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' ' + JSON.stringify(extra).slice(0, 300))); } };
const dayOf = (t) => { const x = new Date(t); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
// The page's clock is pinned to noon (or just before midnight), so the run doesn't depend on the time of day.
const noon = new Date(2026, 10, 20, 12).getTime();
const C1 = { ch: '900000000000000001', chName: 'V1', guild: 'g1', guildName: 'S1' }, C2 = { ch: '900000000000000002', chName: 'V2', guild: 'g1', guildName: 'S1' };
const L = (id, t, text, ch = C1, more = {}) => ({ id, t, end: t + 500, user: '100000000000000011', speaker: 'Alice', text, ...ch, ...more });
// calls as the server groups them: one per channel and day (or per `split` ms)
function callsOf(recs, split = 0) {
  const g = new Map();
  for (const r of recs) { const k = dayOf(r.t) + r.ch + (split ? Math.floor(r.t / split) : ''); (g.get(k) || g.set(k, []).get(k)).push(r); }
  return [...g].map(([id, r]) => { const c = { id, day: dayOf(r[0].t), start: r[0].t, end: Math.max(...r.map((x) => x.end)), ch: r[0].ch, chName: r[0].chName, guild: r[0].guild, guildName: r[0].guildName };
    return { ...c, parts: [{ id, day: c.day, start: c.start, end: c.end, ch: c.ch }], lines: r.length, words: r.length * 2, total: r.length, people: ['Alice'] }; }).sort((a, b) => b.end - a.end);
}
// ...and as server.py cuts them: after 15 quiet minutes and at midnight, named after the day and the start of the first line
function serverCalls(recs) {
  const open = new Map(), all = [];
  for (const r of [...recs].sort((a, b) => a.t - b.t)) { let c = open.get(r.ch); if (!c || r.t - c.end >= 900000 || dayOf(r.t) !== c.day) { c = { day: dayOf(r.t), start: r.t, end: r.end, ls: [] }; all.push(c); open.set(r.ch, c); } c.end = Math.max(c.end, r.end); c.ls.push(r); }
  return all.map(({ ls, ...c }) => ({ ...callsOf(ls)[0], ...c, id: `${c.day}@${c.start}`, people: [...new Set(ls.map((r) => r.speaker))], parts: [{ id: `${c.day}@${c.start}`, ...c, ch: ls[0].ch }] })).sort((a, b) => b.start - a.start);
}
let browser;
const only = process.argv.slice(2);
async function page(name, { at = noon, recs, settings = {}, split = 0, url = '/', plugins = [], layout = null, app = null, tz, size = { width: 1500, height: 900 } }, fn) {
  if (only.length && !only.some((x) => name.includes(x))) return;
  const st = { recs, callsFail: false, refuse: false, dayDelay: 0, dayFail: false, searchFail: false, asked: [], reads: [], split, settings };
  const p = await browser.newPage({ viewport: size, timezoneId: tz });
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  if (layout) await p.addInitScript((l) => localStorage.setItem('ct-layout-share', l), JSON.stringify(layout));
  // (as inside the app: what its window may ask for)
  if (app) await p.addInitScript((a) => { const api = { onState: (f) => { window.__state = f; setTimeout(() => f(a.state), 30); }, onSync: (f) => { window.__sync = f; } }; for (const k of Object.keys(a)) if (k !== 'state') api[k] = async () => a[k];
    window.ctApp = new Proxy(api, { get: (t, k) => (k in t ? t[k] : async () => null) }); }, app);
  await p.addInitScript((at) => {
    const R = Date; let off = at - R.now(); window.__later = (ms) => { off += ms; };
    window.Date = class extends R { constructor(...a) { a.length ? super(...a) : super(R.now() + off); } static now() { return R.now() + off; } };
    window.WebSocket = class { constructor() { window.__ws = this; setTimeout(() => this.onopen(), 20); } send() {} close() {} };
  }, at);
  await p.route('**/*', async (r) => {
    const u = new URL(r.request().url()), J = (o, s = 200) => r.fulfill({ status: s, contentType: 'application/json', body: JSON.stringify(o) }).catch(() => {});
    st.asked.push(u.pathname + u.search);
    if (u.pathname === '/') return r.fulfill({ contentType: 'text/html', body: html });
    if (u.pathname === '/api/calls' && st.callsFail) return J({ error: 'x' }, 500);
    if (/^\/api\/(archive|delete|unmerge)$/.test(u.pathname)) return st.refuse ? J({ error: 'x' }, 500) : J({ ok: true, calls: 1, lines: 1 });
    if (u.pathname === '/api/plugins') return J(plugins);
    if (u.pathname.startsWith('/plugins/')) return r.fulfill({ contentType: 'text/javascript', body: plugins.find((x) => u.pathname.includes(x.id)).js });
    if (u.pathname === '/api/calls') {
      const list = st.calls || (st.split === 'server' ? serverCalls(st.recs) : callsOf(st.recs, st.split)), wait = st.callsDelay; st.callsAsked = (st.callsAsked || 0) + 1;
      if (wait) await new Promise((q) => setTimeout(q, wait));
      return J(list);
    }
    if (u.pathname === '/api/day') {
      const d = u.searchParams.get('d'), snap = st.recs.filter((x) => dayOf(x.t) === d); st.reads.push(d);
      if (st.dayFail) return J({ error: 'x' }, 500);
      if (st.dayDelay) await new Promise((q) => setTimeout(q, st.dayDelay));
      return J(snap);
    }
    if (u.pathname === '/api/settings') return J({ personality: false, qaLinks: false, ...st.settings });
    if (u.pathname === '/api/persona/info' && st.infoDelay) await new Promise((q) => setTimeout(q, st.infoDelay));
    if (u.pathname.startsWith('/api/persona')) return J({ reads: null, error: 'Anthropic refused the API key. Check it in Settings.', lines: 5, first: 50 });
    if (u.pathname === '/api/people') return J(st.people || []);
    if (u.pathname === '/api/insights' && st.insights) return J(st.insights);
    if (u.pathname === '/api/search') return st.searchFail ? J({ error: 'x' }, 500) : J({ hits: st.hits || [], total: (st.hits || []).length });
    if (u.pathname === '/api/models/select') return J({ error: 'Choose at least one model.' }, 400);
    if (u.pathname === '/api/names') return J({});
    return J({ error: 'no' }, 404);
  });
  const h = { p, st, w: (ms) => p.waitForTimeout(ms), send: (m) => p.evaluate((m) => window.__ws.onmessage({ data: JSON.stringify(m) }), m), now: () => p.evaluate(() => Date.now()),
    line: async (r) => { st.recs.push(r); await h.send({ type: 'line', ...r }); },
    feed: () => p.evaluate(() => [...document.querySelectorAll('#feed .line .text')].map((x) => x.textContent)),
    until: (f, arg) => p.waitForFunction(f, arg, { timeout: 15000 }).then(() => true, () => false),
    shows: (n) => h.until((n) => document.querySelectorAll('#feed .line').length >= n, n) };
  try { await p.goto('http://127.0.0.1:8799' + url); await h.until(() => !!window.__ws); await fn(h); ok(name + ': no page errors', !errors.length, errors); }
  catch (e) { ok(name + ': ran', false, e.message); }
  await p.close();
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// what the app's own menu runs in the page
const MENU = { search: /label: 'Search All Calls…'.*?click: js\("(.*?)"\) \}/.exec(fs.readFileSync(path.join(__dirname, '..', 'app', 'desktop', 'main.js'), 'utf8'))[1] };
const ALICE = '100000000000000011', BOB = '100000000000000012', ELSE = { ch: '900000000000000007', chName: 'Secret', guild: 'g2', guildName: 'S2' };
// what the server tells the page each second
const live = (people, more = {}) => ({ type: 'state', now: noon, people: people.map((p) => ({ lastSeen: noon, ch: C1.ch, talking: false, ...p })), accounts: [], ext: { connected: true, discordTab: true }, res: { cpu: 5, cpuTotal: 1, cores: 8, memTotalMB: 800, memServerMB: 600 }, model: 'm', modelReady: true, uptime: 100, queue: 0, ...more });
const base = () => [L('b1', noon - 700000, 'other channel', C2), L('a1', noon - 60000, 'old one'), L('a2', noon - 50000, 'old two')];

const tests = [
  () => page('a line during the first read', { recs: base() }, async (h) => {
    h.st.dayDelay = 700; for (let i = 0; i < 100 && !h.st.reads.length; i++) await h.w(50);
    await h.send({ type: 'line', ...L('n1', noon, 'came in meanwhile') });      // (the read's copy was taken before it)
    await h.shows(1); await h.w(500);
    ok('a line that arrives while the day is first read is shown', (await h.feed()).includes('came in meanwhile'), await h.feed());
  }),
  () => page('a line while the list of calls is read', { recs: base() }, async (h) => {
    await h.shows(2);
    h.st.callsDelay = 600; h.st.callsAsked = 0;
    await h.p.evaluate(() => { window.__read = loadCalls().then(() => showCall()); });
    for (let i = 0; i < 100 && !h.st.callsAsked; i++) await h.w(20);
    await h.line(L('n1', noon, 'said meanwhile'));                              // (the list was put together before it)
    await h.p.evaluate(() => window.__read); await h.w(200);
    ok('a line that arrives while the list of calls is read stays on screen', same(await h.feed(), ['old one', 'old two', 'said meanwhile']), await h.feed());
    ok('and is counted once', await h.p.evaluate(() => currentCall().lines) === 3, await h.p.evaluate(() => currentCall().lines));
    // a reply is in the list already; the long sentence it answered, and one said inside it, come in meanwhile
    h.st.callsDelay = 600; h.st.callsAsked = 0; const at = noon + 20 * 60000;
    h.st.recs.push(L('m2', at + 3000, 'the reply')); await h.p.evaluate(() => { window.__read = loadCalls().then(() => showCall(true)); });
    for (let i = 0; i < 100 && !h.st.callsAsked; i++) await h.w(20);
    await h.line({ ...L('m1', at, 'the long sentence'), end: at + 9000 }); await h.line(L('m3', at + 5000, 'said inside it'));
    await h.p.evaluate(() => window.__read); await h.w(300);
    ok('an earlier line that comes in late is shown and counted too', (await h.feed()).slice(-3).join() === 'the long sentence,the reply,said inside it' && await h.p.evaluate(() => currentCall().lines) === 6, [await h.feed(), await h.p.evaluate(() => currentCall().lines)]);
    h.st.callsAsked = 0; h.st.callsDelay = 900; await h.p.evaluate(() => { window.__old = loadCalls(); });
    for (let i = 0; i < 100 && !h.st.callsAsked; i++) await h.w(20);
    h.st.callsDelay = 0; h.st.recs.push(L('n2', noon + 60000, 'in the later list', C2)); await h.p.evaluate(() => loadCalls());
    await h.p.evaluate(() => window.__old);
    ok('a slower, older list doesn\'t replace a newer one', await h.p.evaluate(() => calls.reduce((n, c) => n + c.lines, 0)) === 8, await h.p.evaluate(() => calls.map((c) => c.lines)));
  }),
  () => page('the first read fails', { recs: base() }, async (h) => {
    h.st.dayFail = true; await h.w(300); await h.p.evaluate(() => { dayCache.clear(); return showCall(); });
    h.st.dayFail = false; await h.line(L('n1', noon + 500, 'after the failure'));
    await h.shows(3);
    ok('the next line reads the day again', same(await h.feed(), ['old one', 'old two', 'after the failure']), await h.feed());
  }),
  () => page('failures say so', { recs: [L('y1', noon - 86400000, 'yesterday'), ...base()] }, async (h) => {
    await h.shows(3); h.st.dayFail = true; await h.p.evaluate(() => { __ws.readyState = 1; dayCache.clear(); return showCall(); });
    ok('and the strip of counters keeps its height', await h.p.evaluate(() => document.querySelector('#k-words-s').offsetHeight > 8));
    ok('nor counted as nothing said', await h.p.evaluate(() => ['words', 'people', 'lines'].every((k) => document.querySelector('#k-' + k).textContent === '–') && /Not read yet/.test(document.querySelector('#bars').textContent)));
    ok('lines that can\'t be read aren\'t shown as an empty call', /Could not read/.test(await h.p.textContent('#feed')), await h.p.textContent('#feed'));
    h.st.dayFail = false; ok('and they are read again without a new line', await h.until(() => document.querySelectorAll('#feed .line').length === 3), await h.feed());
    h.st.dayFail = true; await h.p.evaluate((d) => { dayCache.delete(d); return showCall(); }, dayOf(noon - 86400000));
    ok('one day of several missing: it says that too', /1 day not read yet/.test(await h.p.textContent('#feedmeta')) && (await h.feed()).length === 2, [await h.p.textContent('#feedmeta'), await h.feed()]);
    h.st.dayFail = false; ok('until it is there', await h.until(() => document.querySelectorAll('#feed .line').length === 3 && !/not read/.test(document.querySelector('#feedmeta').textContent)));
    h.st.searchFail = true; await h.p.fill('#hq', 'old'); ok('a search that fails isn\'t "0 matches"', await h.until(() => /didn't work/.test(document.querySelector('#calls').textContent)) && !/match/.test(await h.p.textContent('#calls')), await h.p.textContent('#calls'));
    h.st.searchFail = false; h.st.hits = [{ ...L('a1', noon - 60000, 'old one'), day: dayOf(noon), call: dayOf(noon) + C1.ch }]; await h.p.click('#hq-again'); ok('Search again does', await h.until(() => /1 match/.test(document.querySelector('#calls').textContent)) && await h.p.evaluate(() => document.activeElement.id === 'hq'), await h.p.textContent('#calls'));
    h.st.dayFail = true; await h.p.evaluate(() => { dayCache.clear(); }); await h.p.click('#calls .hit'); await h.w(300); h.st.dayFail = false;
    ok('a match whose day is read late is still gone to', await h.until(() => document.querySelector('#feed .line.new .text')?.textContent === 'old one'), await h.feed());
    await h.p.fill('#hq', 'nothing'); h.st.hits = []; ok('nothing found still says so', await h.until(() => /No matches/.test(document.querySelector('#calls').textContent)));
    const told = () => h.until(() => document.querySelector('#toast')?.style.display === 'block'), toast = () => h.p.evaluate(() => { const t = document.querySelector('#toast'), x = t?.textContent; if (t) t.style.display = 'none'; return x; });
    await h.p.evaluate(() => { const d = document.createElement('div'); d.id = 'mm'; d.innerHTML = '<input type="radio" data-mlive="x">'; document.body.append(d); wireModels(d); d.firstChild.click(); });
    await told(); ok('a speech model the server refuses says why', /at least one model/.test(await toast()));
  }),
  () => page('a phone', { recs: base() }, async (h) => {
    await h.shows(2); await h.p.setViewportSize({ width: 390, height: 800 }); await h.p.evaluate(() => setCompact(true)); await h.w(200);
    const cut = (sel) => h.p.evaluate((sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length && x.scrollWidth > x.clientWidth + 1).map((x) => x.textContent), sel);
    ok('Compact: the counters\' names are whole', !(await cut('.kpi .label')).length && await h.p.evaluate(() => document.querySelector('.kpi .label').offsetWidth > 40), await cut('.kpi .label'));
    await h.p.evaluate(() => setCompact(false)); await h.p.click('#customize'); await h.w(200);
    ok('Edit layout: so are the panels\' names and what to do', !(await cut('.pctl .grip, .lb-hint')).length && await h.p.isVisible('.lb-hint'), await cut('.pctl .grip, .lb-hint'));
    ok('and a panel\'s buttons stay in one row', await h.p.evaluate(() => [...document.querySelectorAll('.pctl .tools')].every((x) => x.offsetHeight < 32)));
    await h.p.click('#layout-bar [data-l="done"]'); await h.p.evaluate(() => showView('settings')); await h.until(() => document.querySelector('#view-settings .mstat'));
    await h.send({ type: 'state', now: noon, people: [], accounts: [], ext: {}, res: {}, model: 'm', modelReady: true, voiceDetection: 'ready' }); await h.w(300);
    ok('nothing about voice detection while it works', !/Voice detection/.test(await h.p.textContent('#set-models')));
    await h.send({ type: 'state', now: noon, people: [], accounts: [], ext: {}, res: {}, model: 'm', modelReady: true, voiceDetection: 'waiting' });
    ok('Settings says when voice detection is still missing', await h.until(() => /couldn't be loaded.*keeps trying/.test(document.querySelector('#set-models').textContent)), await h.p.textContent('#set-models'));
    ok('and on a computer that can\'t run Granite', /couldn't be loaded/.test(await h.p.evaluate(() => { modelsInfo = { fallback: true, models: [] }; return modelsHtml('set'); })));
    ok('the page is no wider than the phone', await h.p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }),
  () => page('long names and words on a phone', { recs: [...base(), L('ha', noon - 40000, 'ha'.repeat(150))] }, async (h) => {
    const id = '100000000000000011', name = 'Bartholomew Featherstonehaugh-Cholmondeley the Third', server = 'A server with a remarkably long name that keeps going and going';
    h.st.people = [{ id, name, username: 'barth', names: [name], lines: 40, first: noon - 60000, last: noon }];
    const pp = { id, name, lines: 900, share: 40, wpl: 9, wpt: 9, asked: 0, answered: 0, askedAnswered: 0, signature: [], phrases: [] };
    h.st.insights = { from: noon - 60000, to: noon, servers: [{ key: 's', name: server }], totals: { lines: 900, words: 9000, people: 1, calls: 1, channels: 1, minutes: 60, talk: 3600 }, people: [pp], pairs: [], days: [], hours: Array(24).fill(1), words: [], rising: [], phrases: [], heat: [], swearWords: [], busiest: null, longest: null,
      channels: [{ name: 'general voice chat for everybody', server, lines: 900, people: 1, peakHour: 20, top: [{ id, name, share: 40 }, { id: '100000000000000012', name, share: 30 }] }] };
    await h.shows(3); await h.p.setViewportSize({ width: 390, height: 800 }); await h.w(200);
    // (inside a box that scrolls sideways is fine)
    const off = (root) => h.p.evaluate((root) => [...document.querySelectorAll(root + ' *')].filter((x) => { const r = x.getBoundingClientRect(); return r.width && r.right > innerWidth + 1 && !x.closest('.itable-wrap, svg'); }).map((x) => x.tagName + '.' + x.className).slice(0, 5), root);
    ok('a word longer than the screen goes on on the next line', !(await off('#feed')).length, await off('#feed'));
    await h.p.evaluate(() => showView('study'));
    for (const [i, what] of [[0, 'Overview'], [2, 'How people talk']]) {
      await h.until((i) => document.querySelectorAll('#view-study .subnav button').length > i, i); await h.p.evaluate((i) => document.querySelectorAll('#view-study .subnav button')[i].click(), i);
      ok(what + ' has its table', await h.until(() => document.querySelector('#view-study .stable')), await h.p.textContent('#view-study'));
      ok('and stays on the screen', !(await off('#view-study')).length, await off('#view-study'));
    }
    ok('a long name leaves room for the numbers', await h.p.evaluate(() => document.querySelector('.itable [data-person]').offsetWidth <= 130), await h.p.evaluate(() => document.querySelector('.itable [data-person]').offsetWidth));
  }),
  () => page('before the first call', { recs: [] }, async (h) => {
    await h.w(300); ok('nothing to save yet', await h.p.isDisabled('#export'));
    await h.p.evaluate(() => showView('people')); await h.until(() => document.querySelector('#plist .empty-box'));
    ok('People: nobody has spoken, not "Nobody matches"', /Nobody has spoken yet/.test(await h.p.textContent('#plist')), await h.p.textContent('#plist'));
    h.st.insights = { servers: [], totals: { lines: 0, people: 0 }, people: [] }; await h.p.evaluate(() => showView('study'));
    ok('Study says when it fills in', await h.until(() => /fills in after the first call/.test(document.querySelector('#view-study').textContent)) && !(await h.p.$('#view-study [data-i="srv"]')), await h.p.textContent('#view-study'));
  }),
  () => page('a line the read already had', { recs: base() }, async (h) => {
    await h.shows(2);
    const calls = await h.p.evaluate(() => JSON.stringify(calls));
    const n = L('n1', noon + 500, 'read first, announced second'); h.st.recs.push(n);
    await h.p.evaluate(async (c) => { calls = JSON.parse(c); rebuildChannels(); await showCall(true); }, calls);
    await h.send({ type: 'line', ...n }); await h.w(200);
    const f = await h.feed();
    ok('shown once', f.filter((x) => x === n.text).length === 1, f);
  }),
  () => page('the first sentence arrives last', { recs: base() }, async (h) => {
    await h.shows(2);
    await h.line(L('e1', noon - 75000, 'the long opening sentence')); await h.w(200);
    ok('it shows, in spoken order', same(await h.feed(), ['the long opening sentence', 'old one', 'old two']), await h.feed());
  }),
  () => page('a rewrite, then a new line', { recs: base() }, async (h) => {
    await h.shows(2);
    const one = L('a1r', noon - 60000, 'rewritten one');
    // two rewrites: the second one's redraw waits its turn, and a new line lands in between
    await h.send({ type: 'replace', ids: ['zz'], lines: [] });
    await h.p.evaluate(([r, l]) => { __ws.onmessage({ data: JSON.stringify(r) }); __ws.onmessage({ data: JSON.stringify(l) }); },
      [{ type: 'replace', ids: ['a1', 'a2'], lines: [one] }, { type: 'line', ...L('n1', noon + 500, 'new line') }]);
    ok('drawn right at once', same(await h.feed(), ['rewritten one', 'new line']), await h.feed());
    await h.w(1000);
    ok('and still right after the redraw', same(await h.feed(), ['rewritten one', 'new line']), await h.feed());
  }),
  () => { const mid = new Date(2026, 10, 21).getTime();
    return page('past midnight', { at: mid - 1500, recs: [L('b1', mid - 20000, 'other channel', C2), L('a1', mid - 30000, 'before midnight')] }, async (h) => {
      await h.w(400); await h.p.evaluate(() => openCall(channels.find((c) => c.chName === 'V1').id));
      await h.p.evaluate(() => { selected = channels.find((c) => c.chName === 'V1').id; });
      await h.w(Math.max(0, mid + 200 - await h.now()));
      await h.line(L('n1', await h.now(), 'after midnight')); await h.shows(2);
      ok('an open channel keeps filling after midnight', same(await h.feed(), ['before midnight', 'after midnight']), await h.feed());
    }); },
  () => page('a sync', { recs: [L('y1', noon - 86400000, 'yesterday'), ...base()] }, async (h) => {
    await h.shows(3); h.st.reads.length = 0; h.st.dayDelay = 300;
    const s = L('s1', noon - 55000, 'from the other computer'); h.st.recs.push(s);
    await h.send({ type: 'sync', days: [dayOf(noon)] }); await h.line(L('n1', noon + 500, 'live meanwhile'));
    const mid = await h.feed();
    ok('the transcript never goes blank while a sync is read', mid.length >= 4, mid);
    await h.until(() => document.querySelectorAll('#feed .line').length >= 5);
    ok('its lines appear', (await h.feed()).includes(s.text), await h.feed());
    ok('only the days it changed are read again', !h.st.reads.includes(dayOf(noon - 86400000)) && h.st.reads.length > 0, h.st.reads);
  }),
  () => page('reading far back in a long log', { recs: Array.from({ length: 6000 }, (_, i) => L('k' + i, noon - 6100000 + i * 1000, 'line ' + i)) }, async (h) => {
    await h.shows(600);
    await h.p.evaluate((t) => openCall(channels[0].id, t), noon - 6100000 + 500000);
    const at = () => h.p.evaluate(() => { const f = document.querySelector('#feed'), m = f.getBoundingClientRect(), e = document.elementFromPoint(m.left + 60, m.top + m.height / 2)?.closest('.line'); return e?.querySelector('.text').textContent || ''; });
    const near = (s) => Math.abs(Number(s.replace(/\D/g, '')) - 500) < 30;
    ok('opens at the line asked for', near(await at()), await at());
    let n = await h.p.evaluate(() => document.querySelectorAll('#feed .line').length);
    ok('without drawing the whole log', n <= 2000, n);
    await h.line(L('n1', noon + 500, 'the newest line')); await h.w(100);
    ok('a new line leaves the reading place alone', near(await at()), await at());
    ok('and offers the way down', await h.p.evaluate(() => document.querySelector('#jump').style.display === 'block' && !!document.querySelector('#later')));
    await h.p.evaluate(() => showCall(true)); await h.w(50);
    ok('reading the days again (a sync, a reconnect) leaves it alone too', near(await at()), await at());
    const last = await h.p.evaluate(() => [...document.querySelectorAll('#feed .line .text')].at(-1).textContent);
    await h.p.evaluate(() => document.querySelector('#later').click());
    ok('"Show later lines" goes on from there', await h.p.evaluate((l) => { const a = [...document.querySelectorAll('#feed .line .text')].map((x) => x.textContent), i = a.indexOf(l); return i >= 0 && a.length - i > 500; }, last));
    await h.p.focus('#jump'); await h.p.keyboard.press('Enter'); await h.w(200);
    ok('the button goes, and the focus stays in the transcript', await h.p.evaluate(() => document.activeElement.id === 'feed'), await h.p.evaluate(() => document.activeElement.tagName));
    const f = await h.feed();
    ok('"New lines" goes to the newest', f.at(-1) === 'the newest line' && f.length <= 901, [f.length, f.at(-1)]);
  }),
  () => page('a channel with hundreds of calls', { settings: { qaLinks: true }, split: 3600000,
    recs: Array.from({ length: 300 }, (_, i) => L('q' + i, noon - 60000 - (299 - i) * 7200000, 'is this a question, number ' + i + '?')) }, async (h) => {
    await h.until(() => document.querySelectorAll('#feed .line').length >= 300); await h.w(200);
    const q = h.st.asked.filter((u) => u.startsWith('/api/qa'));
    ok('its questions are asked for with an address the server takes', q.length > 0 && q.every((u) => u.length < 8000), q.map((u) => u.length));
  }),
  () => page('keyboard', { recs: [...base(), L('w', noon - 40000, 'elephant elephant elephant', C1, { user: '100000000000000012', speaker: 'Bob' })] }, async (h) => {
    await h.shows(3);
    for (const [what, sel] of [['a name in Talk time', '#bars .bar-row .name'], ['a name under Activity', '#act-legend [data-k]']]) {
      await h.p.focus(sel); await h.p.keyboard.press('Enter');
      ok(`${what} filters with Enter`, await h.p.evaluate(() => !!filter));
      ok('and keeps focus through the redraw', await h.p.evaluate((s) => document.activeElement.matches(s), sel), await h.p.evaluate(() => document.activeElement.outerHTML.slice(0, 80)));
      await h.p.keyboard.press(' '); ok('Space takes the filter off', await h.p.evaluate(() => !filter));
    }
    await h.p.evaluate(() => changeLayout((L) => L.cols[1].panels.push({ id: 'words', grow: 0 })));   // (this panel is off by default)
    await h.p.focus('#words .word'); await h.p.keyboard.press('Enter');
    ok('a word under Most said searches for it', await h.p.evaluate(() => query === 'elephant' && document.querySelectorAll('#feed .line').length === 1));
    await h.p.focus('#calls .more'); await h.p.evaluate(() => renderCalls());
    ok('a row\'s options button keeps focus when the list redraws', await h.p.evaluate(() => document.activeElement.classList.contains('more')));
  }),
  () => page('the shared view of one account', { url: '/?view=share&ch=' + C1.ch, recs: base() }, async (h) => {
    const state = { type: 'state', now: noon, people: [{ user: 'u1', name: 'Alice', talking: true, lastSeen: noon, ch: C1.ch }, { user: 'u2', name: 'Zed Elsewhere', talking: true, lastSeen: noon, ch: C2.ch }], accounts: [], ext: { inCall: true, channel: { id: C2.ch, name: 'V2', guildName: 'S1' } }, res: {} };
    await h.shows(2); await h.send(state); await h.line(L('z1', noon + 400, 'said in the other channel', C2, { user: '100000000000000012', speaker: 'Zed Elsewhere' }));
    await h.line(L('n1', noon + 500, 'said here')); await h.shows(3); await h.w(1200);
    const body = await h.p.evaluate(() => document.body.innerText + JSON.stringify(calls));
    ok('shows its call', (await h.feed()).at(-1) === 'said here', await h.feed());
    ok('and nothing and nobody from another one', !/Elsewhere|other channel|V2/.test(body), body.match(/.{40}(Elsewhere|other channel|V2).{20}/s)?.[0]);
  }),
  () => page('scrolling the shared view by keyboard', { url: '/?view=share&ch=' + C1.ch, recs: Array.from({ length: 200 }, (_, i) => L('k' + i, noon - 300000 + i * 1000, 'line ' + i)) }, async (h) => {
    await h.shows(200); let n = 0; while (n++ < 40 && !await h.p.evaluate(() => document.activeElement.id === 'feed')) await h.p.keyboard.press('Tab');
    const top = () => h.p.evaluate(() => document.querySelector('#feed').scrollTop), was = await top(); await h.p.keyboard.press('PageUp'); await h.w(500);
    ok('Tab reaches the transcript, and Page Up scrolls it', await top() < was - 50, [n, was, await top()]);
  }),
  () => page('the shared view before anyone speaks', { url: '/?view=share&ch=' + C1.ch, recs: [L('b1', noon - 60000, 'in the other call', C2)] }, async (h) => {
    await h.w(400);
    await h.send({ type: 'state', now: noon, people: [], accounts: [{ id: 'm', inCall: true, channel: { id: C1.ch, name: 'V1', guildName: 'S1' } }], ext: { inCall: true, channel: { id: C2.ch, name: 'V2' } }, res: {} });
    await h.w(100); const where = await h.p.evaluate(() => document.querySelector('#where').innerText);
    ok('waits in its own channel', /V1/.test(where) && !(await h.feed()).length, [where, await h.feed()]);
  }),
  () => page('the shared view of a merged call', { url: '/?view=share&ch=' + C1.ch, recs: base() }, async (h) => {
    const [x, y] = callsOf(base()).sort((a, b) => a.start - b.start), pt = (c) => ({ ...c.parts[0], chName: c.chName, guild: c.guild, guildName: c.guildName });
    const v1 = x.ch === C1.ch ? x : y, v2 = { ...(x.ch === C1.ch ? y : x), chName: 'Secret', guildName: 'Elsewhere', guild: 'g9' };
    h.st.calls = [{ ...v2, merged: true, parts: [pt(v1), { ...pt(v2), end: noon }] }]; await h.p.evaluate(async () => { await loadCalls(); await showCall(true); });
    const where = await h.p.evaluate(() => document.querySelector('#where').innerText);
    ok('has its own channel\'s name', /V1/.test(where) && !/Secret|Elsewhere/.test(where), where);
  }),
  () => { const mid = new Date(2026, 10, 21).getTime();
    return page('the shared view just after midnight', { url: '/?view=share&ch=' + C1.ch, at: mid + 60000, recs: [L('a1', mid - 30000, 'before midnight')] }, async (h) => {
      ok('still shows the call', await h.shows(1), await h.feed());
    }); },
  () => page('typing while the live call changes', { recs: base() }, async (h) => {
    await h.shows(2); await h.p.focus('#q'); await h.p.keyboard.type('old'); await h.w(200);
    h.st.recs.push(L('c1', noon + 100, 'a new channel', { ...C1, ch: '900000000000000003', chName: 'V3' })); await h.p.evaluate(async () => { await loadCalls(); await showCall(true); });
    ok('keeps what you typed', await h.p.evaluate(() => document.querySelector('#q').value === 'old'));
  }),
  () => page('two people\'s direct calls', { recs: [L('d1', noon - 90000, 'with Ana', { ch: '900000000000000008', chName: 'Private call' }), L('d2', noon - 60000, 'with Bo', { ch: '900000000000000009', chName: 'Private call' })] }, async (h) => {
    await h.shows(1); const f = await h.feed();
    ok('and told apart by who is in them', await h.p.evaluate(() => [...document.querySelectorAll('#calls .call .ch')].every((x) => /Alice/.test(x.textContent))));
    ok('are kept apart', f.length === 1 && await h.p.evaluate(() => channels.length) === 2, f);
  }),
  () => page('saving a file while a day can\'t be read', { recs: [L('y1', noon - 86400000, 'yesterday'), ...base()] }, async (h) => {
    await h.shows(3);
    const save = () => h.p.evaluate(async () => { window.saved = []; saveFile = (n, t) => saved.push([n, t]); await exportCalls({ label: 'x', calls: currentCall().calls }, 'txt'); return saved; });
    h.st.dayFail = true; await h.p.evaluate(() => dayCache.clear());
    ok('saves nothing rather than a part', !(await save()).length);
    h.st.dayFail = false; const [[name, text]] = await save();
    ok('its dates say the day, not Today', !/Today|Yesterday/.test(text) && /2026/.test(text) && name.includes('2026-11-19-to-2026-11-20'), [name, text.slice(0, 80)]);
    ok('a line break in a line stays in its entry', await h.p.evaluate(() => { const c = currentCall().calls[0]; return render('srt', [{ call: c, lines: [{ t: 1, end: 2, speaker: 'A\n9\nB', text: 'x\n\n2\ny' }] }], 't'); }) === '1\n00:00:00,000 --> 00:00:00,800\nA 9 B: x 2 y\n');
  }),
  () => page('the list of calls fails to load once', { recs: base() }, async (h) => {
    await h.shows(2); h.st.callsFail = true; await h.p.evaluate(async () => { await loadCalls(); await showCall(); });
    ok('what is shown stays', (await h.feed()).length === 2, await h.feed());
    h.st.callsFail = false; h.st.recs.push(L('c1', noon - 5000, 'a new channel', { ...C1, ch: '900000000000000003', chName: 'V3' })); await h.p.evaluate(() => { __ws.readyState = 1; });
    ok('and it is read again soon', await h.until(() => /V3/.test(document.querySelector('#calls').innerText)));
  }),
  () => page('an archive or delete the server refuses', { recs: base() }, async (h) => {
    await h.shows(2); h.st.refuse = true;
    for (const [a, said] of [['archive', /Could not archive/], ['delete', /Could not delete/]]) {
      await h.p.click('#calls .call', { button: 'right' }); await h.p.click(`#ctx button[data-a="${a}"]`); await h.w(400);
      const t = await h.p.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => !e.children.length && /Could not (archive|delete)/.test(e.textContent)).map((e) => e.textContent).join());
      ok(`${a}: says it didn't work`, said.test(t), t);
    }
  }),
  () => page('switching to another call', { recs: base() }, async (h) => {
    await h.shows(2); await h.p.fill('#q', 'nothing says this'); await h.p.evaluate(() => document.activeElement.blur()); await h.w(300);
    await h.p.evaluate(() => { selected = channels.find((c) => c.chName === 'V2').id; return showCall(); });
    ok('drops the search typed for the one before', (await h.feed()).length === 1 && await h.p.evaluate(() => document.querySelector('#q').value === ''), await h.feed());
  }),
  () => page('the shared view and the keyboard', { url: '/?view=share&ch=' + C1.ch, recs: base() }, async (h) => {
    await h.shows(2); await h.p.evaluate(() => { localStorage.setItem('ct-closed', '["g:other"]'); localStorage.setItem('ct-tl-range', '5'); });
    for (const k of ['Control+Shift+K', 'Meta+Shift+K', 'Meta+Shift+F', 'Meta+\\']) await h.p.keyboard.press(k);
    await h.p.evaluate(() => { document.querySelector('#toggle-compact').click(); document.querySelector('#toggle-side').click(); }); await h.w(200);
    ok('no key or button opens the calls list or search', await h.p.evaluate(() => !document.querySelector('.side').getClientRects().length && document.activeElement.id !== 'hq' && document.body.classList.contains('compact')));
    await h.p.evaluate(() => { reveal(channels[0]); document.querySelector('#tl-range button').click(); saveLayout(); });
    ok('and it changes nothing you saved for yourself', await h.p.evaluate(() => localStorage.getItem('ct-closed') === '["g:other"]' && localStorage.getItem('ct-tl-range') === '5' && !Object.keys(localStorage).some((k) => k.startsWith('ct-layout-'))), await h.p.evaluate(() => ({ ...localStorage })));
  }),
  () => page('private panels in the shared view', { url: '/?view=share&ch=' + C1.ch, recs: base(), settings: { personality: true }, layout: { kpis: true, cols: [{ w: 1, panels: ['transcript', 'resources', 'persona', 'live'].map((id) => ({ id, grow: 1 })) }, { w: 1, panels: [{ id: 'spot:100000000000000011', grow: 1 }, { id: 'spot:name:Alice', grow: 1 }] }] } }, async (h) => {
    await h.shows(2);
    await h.send({ type: 'state', now: noon, people: [], accounts: [{ id: 'x', label: 'MyOtherAccount', audioLost: true, inCall: true, channel: { id: C2.ch, name: 'V2' } }], ext: { inCall: true, channel: { id: C1.ch, name: 'V1' } }, res: { cpu: 5 } });
    await h.w(700);
    const shown = await h.p.evaluate(() => [...document.querySelectorAll('[data-panel]')].filter((e) => e.getClientRects().length).map((e) => e.dataset.panel));
    ok('a saved layout can\'t put them there', shown.includes('transcript') && !shown.includes('resources') && !shown.includes('persona'), shown);
    const body = await h.p.evaluate(() => document.body.innerText);
    ok('nor is another account\'s trouble shown', !/MyOtherAccount|decrypt/.test(body));
    ok('a read that failed doesn\'t say why', shown.filter((x) => x.startsWith('spot:')).length === 2 && !/API key/.test(body) && /No read yet/.test(body), [shown, body.match(/.{0,40}API key/)?.[0]]);
    ok('and watching never starts a read', !h.st.asked.some((u) => u.startsWith('/api/persona') && /ask=1|fresh=1|start/.test(u)), h.st.asked.filter((u) => u.includes('persona')));
  }),
  () => page('the shared view after a change elsewhere', { url: '/?view=share&ch=' + C1.ch, recs: base(), settings: { background: 'show' } }, async (h) => {
    h.st.recs.push(L('bg1', noon - 20000, 'a video in the room', C1, { bg: true })); await h.p.evaluate(() => { dayCache.clear(); return loadCalls().then(() => showCall(true)); });
    ok('background voices are shown at first', await h.shows(3), await h.feed());
    h.st.settings.background = 'hide'; await h.p.evaluate(() => dispatchEvent(new StorageEvent('storage', { key: 'ct-settings-changed', newValue: '1' }))); await h.w(400);
    ok('background voices you just hid go from it', !(await h.feed()).includes('a video in the room'), await h.feed());
    h.st.recs = h.st.recs.filter((r) => r.id !== 'a1'); await h.send({ type: 'sync', days: [], deleted: 1 }); await h.w(900);
    ok('and lines you just deleted', !(await h.feed()).includes('old one') && (await h.feed()).includes('old two'), await h.feed());
  }),
  () => page('a reconnect', { recs: base() }, async (h) => {
    await h.shows(2); const day = dayOf(noon - 86400000);
    h.st.dayFail = true; await h.p.evaluate((d) => { dayCache.set(d, []); return __ws.onopen(); }, day); await h.w(200);
    ok('days that aren\'t on screen are read again when opened', !(await h.p.evaluate((d) => dayCache.has(d), day)));
    ok('what is on screen stays', (await h.feed()).length === 2);
  }),
  () => page('a rewrite while a button in the transcript has the focus', { recs: Array.from({ length: 700 }, (_, i) => L('k' + i, noon - 700000 + i * 900, 'line ' + i)) }, async (h) => {
    await h.shows(600); await h.p.focus('#earlier');
    await h.send({ type: 'replace', ids: ['k690'], lines: [L('k690b', noon - 700000 + 690 * 900, 'rewritten')] }); await h.w(1000);
    ok('the button keeps it', (await h.feed()).includes('rewritten') && await h.p.evaluate(() => document.activeElement.id === 'earlier'), await h.p.evaluate(() => document.activeElement.tagName));
    await h.p.evaluate(() => toast('Saved it')); await h.w(200);
    ok('a message is read out by a screen reader', await h.p.evaluate(() => { const s = document.querySelector('#said'); return s.getAttribute('role') === 'status' && s.textContent === 'Saved it' && getComputedStyle(s).display !== 'none'; }));
  }),
  () => page('focus on one of two buttons', { recs: [L('p1', noon - 60000, 'first?'), L('p2', noon - 60000, 'middle, what about you?'), L('p3', noon - 50000, 'last')] }, async (h) => {
    await h.shows(3);
    const go = (title) => h.p.evaluate(async (title) => {
      const feed = document.querySelector('#feed'), draw = () => { document.querySelectorAll('#feed .line').forEach((l) => l.querySelectorAll('button.qa').forEach((b) => b.remove())); const l = [...document.querySelectorAll('#feed .line')].find((x) => shownLines[+x.dataset.li].id === 'p2');
        for (const t of ['Go to the question this answers', 'Go to the answer']) { const b = document.createElement('button'); b.className = 'qa'; b.title = t; b.textContent = t; l.append(b); } };
      draw(); [...feed.querySelectorAll('button.qa')].find((b) => b.title === title).focus({ preventScroll: true });
      const back = keepFocus(feed); draw(); const top = feed.scrollTop; back(); return document.activeElement.title + (feed.scrollTop === top ? '' : ' moved');
    }, title);
    ok('the same one of the two gets it back, also with two lines at the same moment', await go('Go to the answer') === 'Go to the answer' && await go('Go to the question this answers') === 'Go to the question this answers', [await go('Go to the answer')]);
    await h.p.evaluate(() => toastUndo('Archived it', () => {})); await h.w(200);
    ok('a message with Undo is read out too', await h.p.evaluate(() => document.querySelector('#said').textContent === 'Archived it'));
    await h.p.evaluate(() => showView('settings')); await h.until(() => document.querySelector('select[data-set="background"], [data-set="splitLines"]'));
    await h.p.route('**/api/settings?*', (r) => r.fulfill({ contentType: 'application/json', body: '{"ok":true}' }));
    await h.p.evaluate(() => document.querySelector('select[data-set="background"], [data-set="splitLines"]').dispatchEvent(new Event('change')));
    ok('changing a setting tells the other windows', await h.until(() => !!localStorage.getItem('ct-settings-changed')));
  }),
  () => page('archiving a channel', { recs: base() }, async (h) => {
    await h.shows(2); const [v1, v2] = await h.p.evaluate(() => ['V1', 'V2'].map((n) => channels.find((c) => c.chName === n).chKeys[0]));
    let on = new Set(), said = 0, slow = 0;
    await h.p.route('**/api/archive?*', async (r) => {
      const u = new URL(r.request().url()).searchParams; u.get('on') === '1' ? on.add(u.get('key')) : on.delete(u.get('key'));
      h.st.calls = callsOf(h.st.recs).map((c) => { const k = c.ch === C1.ch ? v1 : v2; return on.has(k) ? { ...c, archived: 'channel:' + k } : c; });
      if (slow) await h.w(slow);
      said++; await h.send({ type: 'sync', days: [], deleted: 0 });                        // (the server tells every window, this one too, before it answers)
      await r.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
    });
    await h.p.evaluate(() => { const real = showCall; window.draws = 0; showCall = (...a) => { draws++; return real(...a); }; });
    const undo = () => h.p.evaluate(() => { const b = [...document.querySelectorAll('.undo')].find((x) => x.getClientRects().length); return !b ? 'gone' : document.activeElement === b ? 'focused' : 'there'; });
    const names = () => h.p.evaluate(() => [...document.querySelectorAll('#calls .call')].map((x) => x.dataset.label));
    const before = await names();
    await h.p.focus('#calls .call'); await h.p.keyboard.press('Shift+F10'); await h.p.evaluate(() => { if (document.querySelector('#ctx').style.display !== 'block') document.activeElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    await h.p.focus('#ctx [data-a="archive"]'); await h.p.keyboard.press('Enter');
    ok('with the keyboard: Undo gets the focus', await h.until(() => document.activeElement.classList.contains('undo')), await undo());
    await h.w(1300); ok('one change, one redraw', said === 1 && await h.p.evaluate(() => draws) === 1, [said, await h.p.evaluate(() => draws)]);
    await h.w(7000); ok('Undo stays while it has the focus', await undo() === 'focused', await undo());
    await h.p.keyboard.press('Enter'); await h.until((n) => document.querySelectorAll('#calls .call').length === n, before.length); await h.w(900);
    ok('Undo puts it back, in one redraw', on.size === 0 && same(await names(), before) && await h.p.evaluate(() => draws) === 2, [await names(), await h.p.evaluate(() => draws)]);
    ok('and the focus is on a call, not lost', await h.p.evaluate(() => !!document.activeElement.closest('#calls')), await h.p.evaluate(() => document.activeElement.tagName));
    await h.p.click('#calls .call', { button: 'right' }); await h.p.click('#ctx button[data-a="archive"]'); await h.w(700);
    ok('with the mouse: Undo is there, without the focus', await undo() === 'there', await undo());
    ok('and the focus is in the list', await h.p.evaluate(() => !!document.activeElement.closest('#calls, #hq')), await h.p.evaluate(() => document.activeElement.tagName));
    const box = await h.p.locator('.undo').boundingBox(); await h.p.mouse.move(box.x + 3, box.y + 3); await h.w(7300); ok('it stays under the pointer', await undo() === 'there', await undo());
    await h.p.mouse.move(5, 5); await h.until(() => ![...document.querySelectorAll('.undo')].some((x) => x.getClientRects().length)); ok('it goes by itself', await undo() === 'gone', await undo());
    slow = 500; await h.p.click('#calls .call', { button: 'right' }); await h.p.focus('#ctx [data-a="archive"]'); await h.p.keyboard.press('Enter'); await h.p.focus('#hq'); await h.p.keyboard.type('two', { delay: 10 }); await h.until(() => [...document.querySelectorAll('.undo')].some((x) => x.getClientRects().length)); await h.p.keyboard.type(' words');
    ok('typing elsewhere while it is archived goes on, and doesn\'t press Undo', await h.p.evaluate(() => document.querySelector('#hq').value === 'two words') && on.size > 0, [await h.p.evaluate(() => document.querySelector('#hq').value), on.size]);
    slow = 0; await h.p.fill('#hq', ''); await h.w(400); on = new Set(); h.st.calls = null; await h.p.evaluate(() => reloadNow());
    await h.p.click('#calls .call', { button: 'right' }); await h.p.focus('#ctx [data-a="archive"]'); await h.p.keyboard.press('Enter'); await h.until(() => document.activeElement.classList.contains('undo')); await h.w(300); await h.p.keyboard.press('Escape');
    ok('Escape takes Undo away, and the focus goes back to the list', await undo() === 'gone' && await h.p.evaluate(() => !!document.activeElement.closest('#calls, #hq')), await h.p.evaluate(() => document.activeElement.tagName));
    on = new Set(); h.st.calls = null; await h.p.evaluate(() => reloadNow()); await h.p.evaluate(() => openCall(channels.find((c) => c.chName === 'V1').id));
    h.st.recs.push(L('s1', noon - 20000, 'from the other computer')); h.st.callsFail = true; await h.p.evaluate(() => { __ws.readyState = 1; });
    await h.send({ type: 'sync', days: [dayOf(noon)] }); await h.p.evaluate(() => reloadNow()); h.st.callsFail = false;
    h.st.recs.push(L('s2', noon - 19000, 'and one more')); h.st.dayFail = true; await h.send({ type: 'sync', days: [dayOf(noon)] }); await h.p.evaluate(() => reloadNow()); h.st.dayFail = false;
    ok('also when only the day can\'t be read just then', await h.until(() => /and one more/.test(document.querySelector('#feed').textContent)));
    ok('a sync that came just before still shows when the list can\'t be read just then', await h.until(() => /from the other computer/.test(document.querySelector('#feed').textContent)));
  }),
  () => page('scrolling in a window under 900 px', { recs: Array.from({ length: 60 }, (_, i) => L('n' + i, noon - 600000 + i * 5000, 'line ' + i)), size: { width: 850, height: 600 } }, async (h) => {
    h.st.people = Array.from({ length: 40 }, (_, i) => ({ id: String(100000000000000100n + BigInt(i)), name: 'Person ' + i, names: ['Person ' + i], lines: 5, words: 20, last: noon - i * 60000 }));
    h.st.insights = { from: noon - 9e7, to: noon, servers: [], totals: { lines: 900, words: 9000, people: 1, calls: 1, channels: 1, hours: 2 }, people: [], pairs: [], days: [{ day: '2026-11-19', lines: 3, words: 9, people: 1 }, { day: '2026-11-20', lines: 4, words: 9, people: 1 }], hours: Array(24).fill(1), words: [], rising: [], phrases: [], phrases3: [], heat: [], swearWords: [], channels: Array.from({ length: 12 }, (_, i) => ({ name: 'Room ' + i, server: 'S1', lines: 9, people: 1, peakHour: 20, top: [] })) };
    await h.shows(60);
    const top = () => h.p.evaluate(() => Math.round(document.body.scrollTop)), go = (v) => h.p.evaluate((v) => showView(v), v), wheel = async (y) => { for (let i = 0; i < 4; i++) { await h.p.mouse.wheel(0, y); await h.w(40); } await h.w(150); };
    await h.p.mouse.move(400, 30); await wheel(120); const was = await top();
    for (const v of ['people', 'study', 'settings']) {
      await go(v); await h.until((v) => document.querySelector(`#view-${v} .page`) && !document.querySelector(`#view-${v} .pwait`), v); await h.w(150);
      ok(`${v} opens at its top`, await top() === 0, await top());
      await h.p.mouse.move(400, 30); await wheel(200); ok(`${v}: the wheel scrolls the page`, await top() > 150, await top());
      ok(`${v}: nothing sticks out at the side`, await h.p.evaluate(() => document.body.scrollWidth <= innerWidth), await h.p.evaluate(() => document.body.scrollWidth));
    }
    await go('calls'); await h.w(200); ok('the calls are where you left them', was > 100 && await top() === was, [was, await top()]);
  }),
  () => page('a column with a short list in it', { recs: base(), size: { width: 1320, height: 480 } }, async (h) => {
    await h.shows(2); const box = await h.p.locator('#bars').boundingBox(), col = () => h.p.evaluate(() => { const c = document.querySelector('#bars').closest('.lcol'); return [c.scrollTop, c.scrollHeight - c.clientHeight]; });
    await h.p.mouse.move(box.x + 30, box.y + 5); for (let i = 0; i < 4; i++) { await h.p.mouse.wheel(0, 60); await h.w(40); } await h.w(150);
    ok('scrolls with the pointer over that list', (await col())[0] > 50, await col());
  }),
  () => page('searching every call while the calls list is hidden', { recs: base() }, async (h) => {
    h.st.insights = { from: noon - 9e7, to: noon, servers: [], totals: { lines: 900, words: 9000, people: 1, calls: 1, channels: 1, hours: 2 }, people: [], pairs: [], days: [], hours: Array(24).fill(1), words: [{ w: 'old', n: 9 }], rising: [], phrases: [], phrases3: [], heat: [], swearWords: [], channels: [] };
    h.st.hits = [{ ...L('a1', noon - 60000, 'old one'), day: dayOf(noon), call: dayOf(noon) + C1.ch }]; await h.shows(2);
    const found = () => h.until(() => [...document.querySelectorAll('#calls .hit')].some((x) => x.checkVisibility({ visibilityProperty: true }) && x.getBoundingClientRect().left >= 0)), at = () => h.p.evaluate(() => [document.activeElement.id, document.querySelector('#hq').value]);
    const again = (v) => h.p.evaluate((v) => { const q = document.querySelector('#hq'); q.value = ''; q.dispatchEvent(new Event('input')); document.activeElement.blur(); document.querySelector('#shell').classList.remove('side-open'); studyTab = 'words'; showView(v); }, v);
    for (const [when, set] of [['hidden', () => h.p.evaluate(() => document.querySelector('#shell').classList.add('collapsed'))], ['in Compact view', () => h.p.evaluate(() => setCompact(true))], ['in a window under 1000 px', async () => { await h.p.evaluate(() => setCompact(false)); await h.p.setViewportSize({ width: 920, height: 700 }); }]]) {
      await again('study'); await set(); await h.w(150); await h.p.keyboard.press('Control+Shift+F'); await h.w(100); await h.p.keyboard.type('old');
      ok(`${when}: the shortcut opens the list, and what you type is found there`, await found() && same(await at(), ['hq', 'old']), await at());
      await h.p.click('#calls .hit'); await h.w(250); ok(`${when}: a match you pick is not under the list`, await h.p.evaluate((f) => !f || !document.querySelector('#shell').classList.contains('side-open'), when !== 'hidden') && await h.p.evaluate(() => document.querySelector('#feed .line.new .text')?.textContent === 'old one'));
      await again('study'); await h.p.evaluate((c) => c && document.querySelector('#shell').classList.add('collapsed'), when === 'hidden'); await h.p.click('.ibrow');
      ok(`${when}: so does a word picked in Study`, await found() && same(await at(), ['hq', 'old']), await at());
      await again('calls'); await h.p.evaluate((c) => c && document.querySelector('#shell').classList.add('collapsed'), when === 'hidden'); await h.p.evaluate(MENU.search); await h.w(100); await h.p.keyboard.type('old');
      ok(`${when}: and the app's menu`, await found() && same(await at(), ['hq', 'old']), await at());
    }
  }),
  () => page('a row under Archived', { recs: [] }, async (h) => {
    const R = (n) => ({ ch: '90000000000000010' + n, chName: 'Room ' + n, guild: 'g1', guildName: 'Server 1' }), K = (n) => 'channel:g:g1|' + R(n).ch, day = 86400000;
    const all = [L('r1', noon - 9e6, 'one', R(1)), L('r1b', noon - 9e6 - day, 'one, the day before', R(1)), L('r2', noon - 60000, 'two', R(2)), L('r3', noon - 5e6, 'three', R(3)), L('o1', noon - 7e6, 'elsewhere', { ...R(4), guild: 'g2', guildName: 'Server 2' })];
    const keys = new Set(), asked = [], J = (r, o) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(o) });
    // as server.py marks, archives and deletes them
    const view = () => { h.st.calls = callsOf(h.st.recs).map((c) => { const srvKey = 'g:' + c.guild, chKey = srvKey + '|' + c.ch; return { ...c, srvKey, chKey, archived: ['call:' + c.id, 'channel:' + chKey, 'server:' + srvKey].find((k) => keys.has(k)) || null }; }); };
    await h.p.route('**/api/archive?*', (r) => { const u = new URL(r.request().url()).searchParams, k = u.get('kind') + ':' + u.get('key'); u.get('on') === '1' ? keys.add(k) : keys.delete(k); view(); return J(r, { ok: true }); });
    await h.p.route('**/api/delete?*', (r) => {
      const u = new URL(r.request().url()).searchParams, k = u.get('key'), f = { call: 'id', channel: 'chKey', server: 'srvKey' }[u.get('kind')], hit = h.st.calls.filter((c) => c[f] === k), n = { calls: hit.length, lines: hit.reduce((t, c) => t + c.total, 0) };
      if (u.get('dry') !== '1') { asked.push(u.get('kind') + ':' + k); h.st.recs = h.st.recs.filter((x) => !hit.some((c) => c.id === dayOf(x.t) + x.ch)); view(); }
      return J(r, n);
    });
    const set = async (...k) => { h.st.recs = [...all]; keys.clear(); k.forEach((x) => keys.add(x)); asked.length = 0; view(); await h.p.evaluate(() => { archOpen = true; closedGroups.clear(); return reloadNow(); }); };
    const menu = async (sel) => { await h.p.click(sel, { button: 'right' }); return h.p.evaluate(() => [...document.querySelectorAll('#ctx button')].map((b) => b.textContent)); };
    const pick = async (a) => { await h.p.click(`#ctx [data-a="${a}"]`); await h.w(200); }, said = () => h.p.evaluate(() => document.querySelector('#modal .modal').innerText.replace(/\s+/g, ' '));
    const left = () => h.st.recs.map((r) => r.id).sort().join(), del = async () => { await pick('delete'); const q = await said(); await h.p.click('#modal .danger'); await h.w(300); return q; };
    const arch = () => h.p.evaluate(() => channels.filter((c) => c.archived).map((c) => c.chName).sort().join()), SRV = '.archived-tree .srv', TOP = '#calls > .srv[data-key="g:g1"]';
    await set(K(1)); let m = await menu(SRV), q;
    ok('the menu says it is about the archived channel', same(m, ['Save archived channel as file…', 'Unarchive channel', 'Delete archived channel…']), m);
    await h.p.evaluate(() => renderCalls()); await h.p.keyboard.press('Escape'); ok('and the focus goes back to that row, not to the server\'s other one', await h.p.evaluate(() => !!document.activeElement.closest('.archived-tree')), await h.p.evaluate(() => document.activeElement.className));
    await menu(SRV); await pick('export'); q = await said(); ok('saving has only what is under it', /2 calls · 2 lines/.test(q), q); await h.p.keyboard.press('Escape');
    await menu(SRV); q = await del();
    ok('deleting takes only what is under it', left() === 'o1,r2,r3' && same(asked, [K(1)]), [left(), asked]);
    ok('and the question says so', /archived channel of “Server 1”.*2 calls \(2 lines\).*aren't archived stay/.test(q), q);
    await set(K(1)); m = await menu(TOP); q = await del();
    ok('above the archive: what was archived stays', left() === 'o1,r1,r1b' && /2 calls \(2 lines\).*What you archived from it stays/.test(q), [left(), q]);
    await set('server:g:g1'); m = await menu(SRV); q = await del();
    ok('a server archived whole goes whole', left() === 'o1' && same(asked, ['server:g:g1']) && m.includes('Delete server…') && !/stay/.test(q), [left(), asked, m, q]);
    await set(K(1), K(2), K(3)); m = await menu(SRV); await pick('unarchive'); ok('unarchiving the server brings all its channels back', await arch() === '' && !keys.size && m.includes('Unarchive server'), [await arch(), m]);
    await set(K(2), 'server:g:g1'); await menu(SRV); await pick('unarchive'); ok('also one that was archived before its server', await arch() === '' && !keys.size, [await arch(), [...keys]]);
    await set(K(2), 'server:g:g1'); m = await menu('.archived-tree .call[data-label^="Room 2"]'); await pick('unarchive'); ok('or from that channel, which says the server comes back', await arch() === '' && m.includes('Unarchive the whole server'), [await arch(), m]);
    // (older versions could archive a single call)
    const one = 'call:' + dayOf(noon) + R(1).ch; await set(one); m = await menu('.archived-tree .call'); q = await del();
    ok('one archived call of a channel goes alone', left() === 'o1,r1b,r2,r3' && m.includes('Delete archived call…') && /archived call in “Room 1/.test(q), [left(), m, q]);
    await set(one); await menu('#calls > .call-row > .call[data-label^="Room 1"]'); await del(); ok('and stays when the rest of its channel goes', left() === 'o1,r1,r2,r3', left());
  }),
  () => page('selected words while the transcript redraws', { recs: base() }, async (h) => {
    await h.shows(2);
    const pick = (a, i, b, j) => h.p.evaluate(([a, i, b, j]) => { const t = [...document.querySelectorAll('#feed .line .text')].map((x) => x.firstChild); getSelection().setBaseAndExtent(t[a], i, t[b], j); return getSelection().toString(); }, [a, i, b, j]);
    const sel = () => h.p.evaluate(() => getSelection().toString());
    const redraw = async (id) => { await h.send({ type: 'replace', ids: [id || 'zz'], lines: id ? [L(id + 'x', noon - 50000, 'other words')] : [] }); await h.p.evaluate(() => showCall(true)); await h.w(100); };
    for (const [what, at, want] of [['inside a line', [0, 4, 0, 7], 'one'], ['across lines', [0, 4, 1, 3], null], ['backwards', [1, 3, 0, 4], null]]) {
      const was = await pick(...at); await redraw(); ok(`stay selected: ${what}`, was.length > 2 && await sel() === was && (!want || was === want), [was, await sel()]);
    }
    ok('and backwards stays backwards', await h.p.evaluate(() => { const s = getSelection(); return s.anchorNode.data !== s.focusNode.data && !!(s.anchorNode.compareDocumentPosition(s.focusNode) & Node.DOCUMENT_POSITION_PRECEDING); }));
    await h.p.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('#feed')); getSelection().removeAllRanges(); getSelection().addRange(r); });
    await redraw(); ok('everything selected: it still redraws', (await h.feed()).length === 2);
    await pick(1, 0, 1, 3); h.st.recs = h.st.recs.filter((r) => r.id !== 'a2'); h.st.recs.push(L('a2x', noon - 50000, 'other words')); await redraw('a2');
    ok('a line that is gone takes no other words with it', await sel() === '', await sel());
  }),
  () => page('names in the transcript by keyboard', { recs: [...base(), L('w', noon - 40000, 'Bob here', C1, { user: '100000000000000012', speaker: 'Bob' })] }, async (h) => {
    await h.shows(3); const stops = () => h.p.evaluate(() => { const w = [...document.querySelectorAll('#feed .who.link')]; return [w.length, w.filter((x) => x.tabIndex === 0).length, w.indexOf(document.activeElement), w.every((x) => x.getAttribute('role') === 'button')]; });
    let s = await stops(); ok('one Tab stop for all names, and they are buttons', s[0] >= 2 && s[1] === 1 && s[3], s);
    await h.p.focus('#feed .who.link[tabindex="0"]'); s = await stops(); ok('the newest first', s[2] === s[0] - 1, s);
    await h.p.keyboard.press('ArrowUp'); let u = await stops(); ok('Up goes to the one before', u[2] === s[2] - 1 && u[1] === 1, u);
    await h.p.evaluate(() => { showCall(true); }); await h.w(100); ok('and it stays through a redraw', same(await stops(), u), await stops());
    await h.p.keyboard.press('ArrowDown'); u = await stops(); ok('Down goes to the next', u[2] === s[2], u);
    let at = noon + 1000; const add = async (n) => { for (let i = 0; i < n; i++) await h.line(L('m' + at, at += 100, 'more ' + i, C1, i % 2 ? {} : { user: '100000000000000012', speaker: 'Bob' })); await h.w(300); }, gap = () => h.p.evaluate(() => { const f = document.querySelector('#feed'); return Math.round(f.scrollHeight - f.scrollTop - f.clientHeight); });
    await add(60); const vis = await h.p.evaluate(() => { const r = document.activeElement.getBoundingClientRect(), f = document.querySelector('#feed').getBoundingClientRect(); return document.activeElement.matches('.who.link') && r.top > f.top - 5 && r.top < f.bottom - 5; });
    ok('the name you are on stays in view while lines come in', vis); ok('leaving it, the transcript follows again', await gap() > 40 && await h.p.evaluate(() => { document.querySelector('#q').focus(); return new Promise((r) => setTimeout(r, 200)); }).then(gap) < 5, await gap());
    await add(6); ok('and goes on doing so', await gap() < 5, await gap());
    await h.p.keyboard.press('Shift+Tab'); await h.p.focus('#feed .who.link[tabindex="0"]'); const on = () => h.p.evaluate(() => { const r = document.activeElement.getBoundingClientRect(), f = document.querySelector('#feed').getBoundingClientRect(); return document.activeElement.matches('.who.link') && r.top > f.top - 5 && r.top < f.bottom - 5; });
    await add(60); ok('reached with Tab: it stays in view too', await on()); await h.p.focus('#q'); await h.w(100); ok('and following goes on after it', await gap() < 5, await gap());
    s = await stops(); ok('coming back starts at the newest name', await h.p.evaluate(() => { const w = [...document.querySelectorAll('#feed .who.link')]; return w.at(-1).tabIndex === 0; }) && s[1] === 1, s);
    await h.p.focus('#feed .who.link[tabindex="0"]'); await h.p.keyboard.press('ArrowUp'); const late = () => h.p.evaluate(() => { document.querySelector('#feed').dispatchEvent(new Event('scroll')); }); await late(); await h.p.focus('#q'); await late(); await h.w(100); await late(); await add(5); ok('leaving from an older name, it stays there', await gap() > 5, await gap());
    await h.p.hover('#feed'); await h.p.mouse.wheel(0, 100000); await h.w(400); await add(3); ok('scrolling to the end yourself, it follows again', await gap() < 5, await gap());
    await h.p.focus('#feed .who.link[tabindex="0"]'); await h.p.keyboard.press('End');
    await h.p.keyboard.press('Enter'); ok('Enter opens the person', await h.until(() => curView === 'people'));
  }),
  () => page('a phone-width window', { recs: Array.from({ length: 6 }, (_, i) => L('w' + i, noon - 60000 + i * 900, 'line ' + i)) }, async (h) => {
    await h.shows(6); await h.p.setViewportSize({ width: 390, height: 800 }); await h.p.waitForTimeout(300);
    const m = await h.p.evaluate(() => { const x = (e) => Math.round(e.getBoundingClientRect().left), t = [...document.querySelectorAll('#feed .line .text')]; return { text: [...new Set(t.map((e) => x(e.parentElement)))], lines: t.length, over: document.documentElement.scrollWidth - innerWidth, q: document.querySelector('#q').getBoundingClientRect().width }; });
    ok('phone width: every line starts at the same edge', m.lines === 6 && m.text.length === 1, m); ok('nothing sticks out, and the search field has room for its hint', m.over <= 0 && m.q > 200, m);
  }),
  () => page('pressing the mouse on a name', { recs: Array.from({ length: 60 }, (_, i) => L('k' + i, noon - 60000 + i * 900, 'line ' + i, C1, i % 2 ? {} : { user: '100000000000000012', speaker: 'Bob' })) }, async (h) => {
    await h.shows(60); let t = noon; const more = async () => { for (let i = 0; i < 12; i++) await h.line(L('m' + t, t += 100, 'more ' + i)); await h.w(300); return h.p.evaluate(() => { const f = document.querySelector('#feed'); return f.scrollHeight - f.scrollTop - f.clientHeight; }); };
    const name = async () => { const b = await h.p.locator('#feed .who.link').last().boundingBox(); await h.p.mouse.move(b.x + 4, b.y + b.height / 2); return b; };
    let b = await name(); await h.p.mouse.down(); await h.p.mouse.move(b.x + 150, b.y + b.height / 2, { steps: 4 }); await h.p.mouse.up(); await h.p.waitForTimeout(1600); let g = await more();
    ok('selecting text from a name: the transcript goes on following', g < 5, g);
    await name(); await h.p.mouse.click(b.x + 4, b.y + b.height / 2, { button: 'right' }); await h.p.keyboard.press('Escape'); await h.p.waitForTimeout(1600); g = await more(); ok('so does a right click on one', g < 5, g);
  }),
  () => page('editing the layout by keyboard', { recs: base() }, async (h) => {
    await h.shows(2); await h.p.focus('#customize'); await h.p.keyboard.press('Enter');
    ok('the button says it is on', await h.p.evaluate(() => document.querySelector('#customize').getAttribute('aria-pressed') === 'true'));
    const at = (id) => h.p.evaluate((id) => curLayout.cols.map((c) => c.panels.findIndex((p) => p.id === id)), id), here = () => h.p.evaluate(() => [document.activeElement.closest('[data-panel]')?.dataset.panel, document.activeElement.dataset.p || document.activeElement.dataset.l]);
    const id = await h.p.evaluate(() => curLayout.cols.find((c) => c.panels.length > 1).panels[0].id), a = await at(id);
    const press = async (what) => { await h.p.focus(`#layout [data-panel="${id}"] .pctl [data-p="${what}"]`); await h.p.keyboard.press('Enter'); };
    ok('only the ways it can go are offered', await h.p.evaluate((id) => document.querySelector(`#layout [data-panel="${id}"] [data-p="up"]`).disabled && !document.querySelector(`#layout [data-panel="${id}"] [data-p="down"]`).disabled, id));
    ok('every control has a name', await h.p.evaluate(() => [...document.querySelectorAll('#layout .pctl select, #layout .pctl button')].every((x) => x.getAttribute('aria-label'))));
    await press('down'); const b = await at(id); ok('Down: one place down', b.some((x, i) => x === a[i] + 1 && a[i] === 0), [a, b]);
    ok('and the button keeps the focus', (await here())[0] === id && ['down', 'up'].includes((await here())[1]), await here());
    await press('up'); ok('Up: back', same(await at(id), a), await at(id)); ok('at the top "Up" is off, and the focus stays with the panel', (await here())[0] === id, await here());
    const from = a.findIndex((x) => x >= 0), way = from ? 'left' : 'right', other = from + (from ? -1 : 1); await press(way); const c = await at(id); ok('to the next column: at its end', c[other] > 0 && c.filter((x) => x >= 0).length === 1 && c[other] === await h.p.evaluate((o) => curLayout.cols[o].panels.length - 1, other), [a, c]);
    await h.p.evaluate((id) => { const L = curLayout.cols.find((c) => c.panels.some((p) => p.id === id)); L.panels.splice(L.panels.findIndex((p) => p.id === id), 0, { id: 'gone-plugin', grow: 1 }); saveLayout(); applyLayout(); }, id);
    const seen = () => h.p.evaluate((id) => { const x = [...document.querySelector(`#layout [data-panel="${id}"]`).parentElement.querySelectorAll(':scope > [data-panel]')].map((e) => e.dataset.panel); return x.indexOf(id); }, id), v = await seen(); await press('up'); ok('a panel that isn\'t loaded doesn\'t take a step', await seen() === v - 1, [v, await seen()]);
    await h.p.focus('#layout-bar [data-l="reset"]'); await h.p.keyboard.press('Enter'); ok('Reset keeps the focus', (await here())[1] === 'reset', await here());
    await h.p.focus('#layout-bar [data-l="which"]'); await h.p.selectOption('#layout-bar [data-l="which"]', 'share'); ok('so does choosing the screen', (await here())[1] === 'which', await here()); await h.p.selectOption('#layout-bar [data-l="which"]', 'mine');
    await h.p.focus(`#layout [data-panel="${id}"] .pctl [data-p="hide"]`); await h.p.keyboard.press('Enter'); ok('hidden: the focus goes to "Add a panel"', same(await here(), [undefined, 'add']) || (await here())[1] === 'add', await here());
    await h.p.focus('#layout-bar [data-l="done"]'); await h.p.keyboard.press('Enter'); ok('Done: back to the button, which says it is off', await h.p.evaluate(() => document.activeElement.id === 'customize' && document.activeElement.getAttribute('aria-pressed') === 'false'));
  }),
  () => page('shortcuts and an open question', { recs: base() }, async (h) => {
    await h.shows(2); const state = () => h.p.evaluate(() => [curView, document.body.className, document.querySelector('#shell').className, document.activeElement.id]);
    await h.p.evaluate(() => { confirmBox('Delete it?', 'text', '', 'Delete'); }); await h.w(100); const was = await state();
    ok('a question is open', await h.p.evaluate(() => window.dialogOpen()));
    for (const k of ['Meta+,', 'Control+,', 'Control+Shift+K', 'Meta+\\', 'Control+\\', 'Meta+Shift+F']) { await h.p.keyboard.press(k); await h.w(30); ok(`${k} does nothing behind it`, same(await state(), was), [was, await state()]); }
    await h.p.keyboard.press('Escape'); await h.w(100); const side = () => h.p.evaluate(() => document.querySelector('#toggle-side').getAttribute('aria-label')), s = await side();
    await h.p.keyboard.press('Control+\\'); await h.w(400); ok('closed: Ctrl+\\ shows or hides the list', await h.p.evaluate(() => !window.dialogOpen()) && await side() !== s, [s, await side()]);
    ok('the open channel is marked for a screen reader', await h.p.evaluate(() => [...document.querySelectorAll('#calls [aria-current="true"]')].length === 1 && document.querySelector('#calls [aria-current]').classList.contains('on')));
  }),
  () => page('settings', { recs: base() }, async (h) => {
    await h.shows(2); h.st.infoDelay = 1200; await h.p.evaluate(() => { showView('settings'); }); await h.w(150);
    ok('says it is loading, not a blank page', /Loading settings/.test(await h.p.textContent('#view-settings')));
    ok('then shows them', await h.until(() => document.querySelector('#view-settings .subnav') && !/Loading settings/.test(document.querySelector('#view-settings').textContent)));
    const cuts = (...r) => h.p.evaluate((r) => insFindings({ people: r.map((o, i) => ({ id: 'p' + i, name: 'P' + i, lines: 300, share: 30, overRate: o })), totals: {}, pairs: [], hours: Array(24).fill(0), rising: [] }).filter((x) => /cuts in most/.test(x)).length, r);
    ok('nobody "cuts in most" when all do it equally', await cuts(0, 0, 0) === 0 && await cuts(9, 4, 0) === 1);
  }),
  () => page('inside the app', { recs: base(), app: { state: { autoJoin: true, accounts: [], unsaved: ['the channels you flagged', 'the app settings'] }, channelFlags: {}, appSettings: { autoJoin: true },
    accounts: { accounts: [{ id: 'main', label: 'harbor', signedIn: true, inCall: true, capturing: true, channel: { id: '1' } }], guilds: [{ id: '9', name: 'Stone Harbor', channels: [{ id: '1', name: 'General voice' }] }] },
    sync: { name: 'Mac', port: 8767, listenError: 'Port 8767 is in use by another program.', peers: [{ id: 'b', name: 'PC', addrs: [], last: { okAt: noon - 90000, tryAt: noon - 90000, got: 12, sent: 3 } }] } } }, async (h) => {
    await h.shows(2); await h.until(() => appState.unsaved);
    const s = await h.p.evaluate(() => { const st = { ext: { connected: true, discordTab: true }, accounts: [], modelReady: true }, a = statusSummary(st); window.__state({ unsaved: [] }); const b = statusSummary(st); window.__state({ unsaved: ['the channels you flagged'] }); return [a, b, statusSummary(st)]; });
    ok('changes the disk refused are said, by name', s[0][1] === 'Changes not saved' && /save the channels you flagged and the app settings\./.test(s[0][2]) && s[1][1] === 'Not in a call' && /save the channels you flagged\./.test(s[2][2]), s);
    await h.p.setViewportSize({ width: 390, height: 800 }); await h.p.evaluate(() => openTranscribe()); await h.until(() => document.querySelector('.tr .tc em'));
    const c = await h.p.evaluate(() => { const n = document.querySelector('.tr .tc:has(em) > span'); return [n.scrollWidth <= n.clientWidth, document.querySelector('.modal .notice')?.textContent || '']; });
    ok('on a phone a channel in use keeps its whole name, and the dialog says the flags aren\'t saved', c[0] && /can't save the channels you flagged/.test(c[1]), c);
    ok('and that goes away once they are', await h.p.evaluate(() => { window.__state({ unsaved: [] }); return document.querySelector('.modal .notice').hidden; }));
    ok('accounts that can\'t be saved until a restart: it says to open Earshot again', /Quit Earshot and open it again/.test(await h.p.evaluate(() => { window.__state({ unsaved: [], reopen: true }); return statusSummary({ ext: { connected: true, discordTab: true }, accounts: [], modelReady: true })[2]; })));
    await h.p.keyboard.press('Escape');
    const f = await h.p.evaluate(() => { document.querySelector('#p-status').click(); const pop = document.querySelector('#pop').getBoundingClientRect(), rail = document.querySelector('.rail').getBoundingClientRect(); closePop();
      upd = { applied: { ok: true, version: '9.9.9' } }; renderBanner(); const n = document.querySelector('#banner .notes'), one = n.scrollWidth <= n.clientWidth;
      upd = { available: true, latest: 'v9.9.9', notes: 'A first line of notes that is a good deal longer than a phone is wide, as they often are' }; renderBanner(); const m = document.querySelector('#banner .notes'), b = document.querySelector('#banner'); return [pop.left >= rail.right, pop.right <= innerWidth, one, m.scrollWidth <= m.clientWidth, b.scrollWidth <= b.clientWidth]; });
    ok('on a phone the status is beside the bar, not under it, and the banner says all of it', f.every(Boolean), f);
    const g = await h.p.evaluate(() => { const b = document.querySelector('#banner'), at = (notes) => { upd = { available: true, latest: 'v9.9.9', notes }; renderBanner(); const n = b.querySelector('.notes'), u = document.querySelector('#b-update').getBoundingClientRect(), r = b.getBoundingClientRect(); return [!!n, !n || n.scrollWidth <= n.clientWidth, Math.round(r.bottom - u.bottom), Math.round(r.right - u.right), !n || n.getBoundingClientRect().top >= u.bottom]; };
      return [at('W'.repeat(120)), at(''), at('short')]; });
    ok('a very long word in the notes is broken, and without notes there is no empty line', g[0][0] && g[0][1] && !g[1][0] && g[1][2] <= 20 && g[1][3] <= 16, g); ok('the notes have a line of their own under the buttons', g.every((x) => x[4]), g);
    await h.p.setViewportSize({ width: 1200, height: 800 });
    const w = await h.p.evaluate(() => { const b = document.querySelector('#banner'); return ['', 'short'].map((notes) => { upd = { available: true, latest: 'v9.9.9', notes }; renderBanner(); return Math.round(b.getBoundingClientRect().right - document.querySelector('#b-update').getBoundingClientRect().right); }); });
    ok('on a wide window the buttons stay on the right without notes', w[0] === w[1], w); await h.p.setViewportSize({ width: 390, height: 800 });
    // "Restart now" while the app asks about unsaved changes
    const b = await h.p.evaluate(async () => { const t = () => { const x = document.querySelector('#b-restart'); return x.textContent + (x.ariaDisabled === 'true' ? ' (off)' : ''); }, out = [], calls = []; desk.relaunch = () => calls.push(1);
      liveState = null; upd = { applied: { ok: true, version: '9.9.9' } }; window.__state({ unsaved: [], stayed: 0 }); renderBanner(); out.push(t());
      const press = async () => { document.querySelector('#b-restart').click(); await new Promise((r) => setTimeout(r, 20)); };
      await press(); window.__state({ unsaved: ['the app settings'], stayed: 0 }); renderBanner(); out.push(t()); await press(); out.push(calls.length);
      window.__state({ unsaved: [], stayed: 1 }); out.push(t()); await press(); out.push(t(), calls.length);
      window.__state({ unsaved: [] }); await press(); window.__state({ unsaved: [] }); out.push(t()); upd = null; renderBanner(); return out; });
    ok('"Restarting…" stays until the app says it didn\'t restart, and is pressed once', b.join() === 'Restart now,Restarting… (off),1,Restart now,Restarting… (off),2,Restart now', b);
    await h.p.evaluate(() => showView('settings')); await h.until(() => document.querySelector('#sync-box [data-s="now"]'));
    const y = await h.p.evaluate(() => { const row = document.querySelector('#sync-box .srow:has([data-s="now"])'), t = document.createRange(); t.selectNodeContents(row.querySelector('small')); const a = t.getBoundingClientRect(), b = row.querySelector('.keyin').getBoundingClientRect();
      return [a.bottom <= b.top || a.right <= b.left, document.querySelector('#sync-box .notice')?.textContent || '']; });
    ok('the sync status isn\'t under its buttons, and a taken port is said', y[0] && /tries again every 30 seconds/.test(y[1]), y);
  }),
  // ---- a call going on: what the page shows while it does, and once it is over
  ...[['America/New_York', Date.UTC(2026, 2, 9, 4, 30)], ['America/New_York', Date.UTC(2026, 10, 2, 4, 30)], ['Europe/Madrid', Date.UTC(2026, 2, 29, 22, 30)]].map(([tz, at]) => () => page('yesterday around a clock change, ' + tz, { recs: [], tz, at }, async (h) => {
    const d = await h.p.evaluate(() => [0, 1, 2].map((n) => { const x = new Date(); x.setDate(x.getDate() - n); return dayLabel(dayOf(x), 'short'); }));
    ok('is the day before today', d[0] === 'Today' && d[1] === 'Yesterday' && /^\w{3}, \w{3} \d+$/.test(d[2]), d);
  })),
  () => page('the box over a chart', { recs: [L('a1', noon - 240000, 'the first thing'), { ...L('a2', noon - 100000, 'a long answer', C1, { user: BOB, speaker: 'Bob' }), end: noon - 60000 }] }, async (h) => {
    await h.shows(2); await h.until(() => document.querySelectorAll('#tl .u').length === 2);
    const says = () => h.p.evaluate(() => getComputedStyle(document.querySelector('#tip')).display === 'none' ? null : document.querySelector('#tip').textContent);
    const over = async (q) => { await h.p.mouse.move(5, 5); const b = await h.p.locator(q).last().boundingBox(); await h.p.mouse.move(b.x + b.width / 2, b.y + b.height / 2); return says(); };
    const draw = (m) => h.p.evaluate((m) => { tlRange = m; renderTimeline(stats()); }, m);
    ok('says who spoke and what', /Bob.*a long answer/.test(await over('#tl .u')), await says());
    await draw(10); ok('stays when the chart is drawn again under the pointer', /Bob.*a long answer/.test(await says()), await says());
    await draw(60); ok('goes when the bar is no longer there', await says() === null, await says());
    await draw(10); await over('#tl .u'); await h.p.keyboard.press('Escape'); ok('goes with Escape', await says() === null, await says());
    await over('#tl .u'); await h.p.keyboard.press('ControlOrMeta+4'); await h.until(() => curView === 'settings'); ok('doesn\'t stay over another page', await says() === null, await says());
    await h.p.evaluate(() => showView('calls')); await h.until(() => document.querySelector('#act .hit'));
    ok('Activity has one too', /Bob: /.test(await over('#act .hit[data-i="9"], #act .hit[data-i="8"], #act .hit[data-i="6"]') || '') || await h.p.evaluate(() => [...document.querySelectorAll('#act .hit')].some((x) => /Bob: /.test(document.querySelector('#act').__tip?.(x) || ''))), await says());
  }),
  () => page('the server stops in a call', { recs: base() }, async (h) => {
    await h.shows(2);
    const st = live([{ user: ALICE, name: 'Alice', talking: true }, { user: BOB, name: 'Bob' }], { accounts: [{ account: 'm', label: 'Main', inCall: true, audioLost: true, channel: { id: C1.ch, name: 'V1' } }] });
    const look = () => h.p.evaluate(() => [document.querySelectorAll('#now .chip').length, document.querySelector('#nowmeta').textContent, !document.querySelector('#audio-lost').hidden]);
    await h.send(st); const on = await look();
    ok('in the call: who talks, and that no audio comes through', same(on, [2, '1 talking · 2 heard recently', true]), on);
    await h.p.evaluate(() => { const gone = __ws.onclose; window.WebSocket = class { constructor() { window.__ws = this; } }; gone(); });
    const off = await look();
    ok('nobody is shown as talking any more', same(off, [0, '', false]) && /Server not running/.test(await h.p.textContent('#now')), off);
    await h.send(st); ok('they are back with the server', same(await look(), on), await look());
  }),
  () => page('the keyboard in the list of who is talking', { recs: base() }, async (h) => {
    await h.shows(2);
    const P = (n, talking = false) => ({ user: '2000000000000000' + String(n).padStart(2, '0'), name: 'Person number ' + n, talking });
    const on = () => h.p.evaluate(() => { const a = document.activeElement; return a.closest('#now') ? a.textContent : a.tagName; });
    await h.send(live([P(1), P(2), P(3)])); await h.p.locator('#now .chip', { hasText: 'number 3' }).focus();
    await h.send(live([P(3, true), P(1), P(2)])); ok('stays on the person when the list changes', await on() === 'Person number 3', await on());
    await h.send(live([P(1, true), P(2)])); ok('and in the list when they are gone from it', /^Person/.test(await on()), await on());
    await h.p.evaluate(() => { document.activeElement.blur(); setCompact(true, false); });
    const many = (t) => live(Array.from({ length: 30 }, (_, i) => P(i, i === t)));
    await h.send(many(0)); await h.until(() => /^\+\d+$/.test(document.querySelector('#now .more')?.textContent || ''));
    await h.p.locator('#now .more').focus(); await h.send(many(5)); ok('stays on "+N"', /^\+\d+$/.test(await on()), await on());
    await h.p.setViewportSize({ width: 1400, height: 900 }); await h.w(100); ok('also when the window changes', /^\+\d+$/.test(await on()), await on());
    await h.p.keyboard.press('Enter'); ok('and on the button when it opens the list', await on() === 'less', await on());
  }),
  () => page('a call whose first sentence came last', { recs: [L('o1', noon - 3 * 3600000, 'an older call')], split: 'server' }, async (h) => {
    await h.shows(1);
    await h.line(L('b', noon + 3000, 'yeah', C1, { user: BOB, speaker: 'Bob' })); await h.shows(2);      // the call is read from the server now, under this line's time
    await h.line({ ...L('a', noon, 'a very long first sentence'), end: noon + 8000 });
    for (let i = 0; i < 60; i++) await h.line(L('n' + i, noon + 10000 + i * 1000, i === 5 ? 'the walrus arrives' : 'more talk ' + i));
    const marked = () => h.p.evaluate(() => document.querySelector('#feed .line.new[data-t="' + window.__t + '"] .text')?.textContent);
    const hit = async (r, call) => { h.st.hits = [{ day: dayOf(r.t), t: r.t, speaker: r.speaker, text: r.text, chName: r.chName, guildName: r.guildName, call }]; await h.p.evaluate((t) => { window.__t = t; }, r.t); await h.p.fill('#hq', ''); await h.p.fill('#hq', r.text); await h.until((c) => hqHits[0]?.call === c && !!document.querySelector('#calls .hit'), call); };
    const w = h.st.recs.find((r) => /walrus/.test(r.text));
    await hit(w, serverCalls(h.st.recs).find((c) => c.start === noon).id); await h.p.click('#calls .hit'); await h.w(150);
    ok('a search hit in it opens at its line', await marked() === w.text, await marked());
    // a call from the other computer that this page hasn't heard of
    const far = L('z', noon - 86400000, 'said on the other computer', C2); h.st.recs.push(far);
    await hit(far, serverCalls(h.st.recs).find((c) => c.ch === C2.ch).id); await h.p.click('#calls .hit'); await h.until((t) => document.querySelector(`#feed .line.new[data-t="${t}"]`), far.t);
    ok('a hit in a call it didn\'t know opens too', await marked() === far.text, await marked());
    await hit(far, '2020-01-01@1'); await h.p.evaluate(() => { feedFollow = true; }); await h.p.click('#calls .hit'); await h.until(() => /not in your transcripts/.test(document.querySelector('#toast')?.textContent || ''));
    ok('a call that is gone is said, and nothing else changes', await h.p.evaluate(() => /not in your transcripts any more/.test(document.querySelector('#toast')?.textContent || '') && feedFollow));
  }),
  () => page('reading back with another page open', { recs: Array.from({ length: 2400 }, (_, i) => L('k' + i, noon - 2460000 + i * 1000, 'line ' + i)) }, async (h) => {
    await h.shows(600);
    const first = () => h.p.evaluate(() => { const f = document.querySelector('#feed'), top = f.getBoundingClientRect().top; return [...f.querySelectorAll('.line')].find((x) => x.getBoundingClientRect().bottom > top + 1)?.querySelector('.text').textContent; });
    await h.p.evaluate(() => goToLine(lines[700].t)); await h.p.evaluate(() => { feedFollow = false; }); const was = await first();
    await h.p.evaluate(() => showView('settings'));
    await h.send({ type: 'replace', ids: ['k2390'], lines: [L('k2390', noon - 70000, 'written again')] }); await h.w(1000);
    await h.line(L('late', noon - 65500, 'came in late')); await h.line(L('new', noon, 'the newest'));
    await h.p.evaluate(() => showView('calls')); await h.until(() => lastRenderedCount > 0 && document.querySelector('#feed').clientHeight > 0); await h.w(150);
    ok('the place is kept', await first() === was && /line (69\d|70\d|68\d)/.test(was), [was, await first()]);
    await h.p.click('#jump'); await h.until(() => document.querySelector('#feed').textContent.includes('the newest'));
    const f = await h.feed(); ok('and what came meanwhile is there', ['written again', 'came in late', 'the newest'].every((x) => f.includes(x)), f.slice(-4));
  }),
  () => page('two calls at once', { recs: [L('x', noon - 500000, 'hi'), L('y', noon - 400000, 'hi', C2), L('o', noon - 86400000, 'old', { ...C1, ch: '900000000000000003', chName: 'V3' })], split: 'server' }, async (h) => {
    await h.shows(1);
    await h.send(live([], { accounts: [C1, C2].map((c, i) => ({ account: 'a' + i, role: i ? 'listener' : 'main', inCall: true, channel: { id: c.ch, name: c.chName } })) }));
    const order = new Set();
    for (let i = 0; i < 6; i++) { await h.line(L('l' + i, noon - 5000 + i * 800, 'line', i % 2 ? C1 : C2)); order.add(await h.p.evaluate(() => { renderCalls(); return [...document.querySelectorAll('#calls .call .ch')].map((x) => x.textContent).join(); })); }
    ok('they keep their places in the list', same([...order], ['V2,V1,V3']), [...order]);
  }),
  () => page('a call that is over', { recs: [L('y', noon - 86400000, 'yesterday'), L('a', noon - 3000, 'today')], split: 'server' }, async (h) => {
    await h.shows(2);
    const sep = () => h.p.evaluate(() => [[...document.querySelectorAll('.callsep')].at(-1)?.textContent, /now/.test(document.querySelector('#tl').textContent)]);
    const on = await sep(); await h.p.evaluate(() => __later(3 * 3600000));
    await h.until(() => !/to now/.test([...document.querySelectorAll('.callsep')].at(-1)?.textContent));
    ok('says from when to when, no longer "to now"', /^Today · .* to now$/.test(on[0]) && on[1] && /^Today · .* to .*· 1s$/.test((await sep())[0]) && !(await sep())[1], [on, await sep()]);
    await h.p.evaluate(() => __later(12 * 3600000)); await h.until(() => /^Yesterday/.test([...document.querySelectorAll('.callsep')].at(-1)?.textContent));
    ok('and the next day that it was yesterday', /^Yesterday · /.test((await sep())[0]), await sep());
  }),
  () => page('a hidden window', { recs: base() }, async (h) => {
    await h.shows(2);
    await h.p.evaluate(() => { window.__hide = true; Object.defineProperty(document, 'hidden', { get: () => window.__hide }); window.__drawn = 0; for (const f of ['renderAll', 'renderFeed', 'renderCalls']) { const was = window[f]; window[f] = (...a) => { window.__drawn++; return was(...a); }; } });
    await h.line(L('n', noon, 'first try')); h.st.recs.pop(); h.st.recs.push(L('n2', noon, 'second try'));
    await h.send({ type: 'replace', ids: ['n'], lines: [L('n2', noon, 'second try')] }); await h.w(1000);
    ok('draws nothing for a line that is written again', await h.p.evaluate(() => window.__drawn) === 0, await h.p.evaluate(() => window.__drawn));
    await h.p.evaluate(() => { window.__hide = false; document.dispatchEvent(new Event('visibilitychange')); });
    ok('and shows it when it is back', same(await h.feed(), ['old one', 'old two', 'second try']), await h.feed());
  }),
  () => page('a call that begins elsewhere', { recs: [L('a1', noon - 60000, 'old one'), L('a2', noon - 50000, 'old two')], split: 'server' }, async (h) => {
    await h.shows(2); let t = noon;
    const V = (n) => ({ ...C1, ch: '90000000000000000' + n, chName: 'V' + n }), where = () => h.p.evaluate(() => currentCall().chName);
    const says = async (n) => { t += 1000; const k = await h.p.evaluate(() => callsGot); await h.line(L('v' + n + t, t, 'hello from V' + n, V(n))); return k; };
    const begins = async (n) => { const k = await says(n); await h.until((k) => callsGot > k, k); await h.w(100); };
    const are = (main, ...others) => h.send(live([], { accounts: [main, ...others].map((n, i) => ({ account: 'a' + i, role: i ? 'listener' : 'main', inCall: !!n, channel: n ? { id: V(n).ch, name: 'V' + n } : null })) }));
    await are(1, 2); await begins(2); ok('doesn\'t take the page from the call you are in', await where() === 'V1' && /V2.*LIVE/s.test(await h.p.textContent('#calls')), await where());
    await are(3, 2); await h.until(() => currentCall().chName === 'V2'); await begins(3); ok('your own next call is shown', await where() === 'V3', await where());
    await begins(4); await are(4, 2); await h.until(() => currentCall().chName === 'V4'); ok('also when its first words come before the server says you moved', await where() === 'V4', await where());
    await are(0, 2, 5); await begins(5); ok('with you in none, the next one is', await where() === 'V5', await where());
    await are(1, 2, 5); await h.p.fill('#q', 'hello'); await h.until(() => query === 'hello'); await h.p.evaluate(() => __later(16 * 60000)); t += 16 * 60000; await says(5);
    await begins(1); ok('not even your own takes you out of a search', await where() === 'V5' && await h.p.inputValue('#q') === 'hello', await where());
    await h.p.evaluate(() => __later(16 * 60000)); t += 16 * 60000; await begins(2); ok('until that call is over', await where() === 'V2', await where());
  }),
  () => page('the shared view opened from the menu', { url: '/?view=share', recs: [L('a1', noon - 60000, 'planning the party'), L('x0', noon - 50000, 'not for them', ELSE, { user: BOB, speaker: 'Cara' })], split: 'server' }, async (h) => {
    const look = () => h.p.evaluate(() => [document.querySelector('#where b')?.textContent, [...document.querySelectorAll('#feed .line .text')].map((x) => x.textContent).join(), [...document.querySelectorAll('#now .chip')].map((x) => x.textContent).join()]);
    await h.until(() => callsGot > 0); await h.w(200); ok('shows nothing before it knows which call is yours', !(await h.feed()).length, await look());
    const st = (main, lag = 0, at = 0) => live([{ user: ALICE, name: 'Alice', talking: true }, { user: BOB, name: 'Cara', ch: ELSE.ch }], { accounts: [{ account: 'l', role: 'listener', inCall: true, lastReport: noon, channel: { id: ELSE.ch, name: 'Secret' } }, { account: 'm', role: 'main', inCall: !!main && !lag, lastReport: noon + at - lag, channel: main && !lag ? { id: main.ch, name: main.chName } : null }], now: noon + at });
    await h.send(st(C1)); await h.shows(1); ok('then the call your main account is in', same(await look(), ['V1', 'planning the party', 'Alice']), await look());
    await h.line(L('x1', noon + 1000, 'still not for them', ELSE, { user: BOB, speaker: 'Cara' })); await h.w(600); await h.send(st(C1, 60000)); await h.line(L('a2', noon + 2000, 'bring the cake')); await h.w(400);
    ok('and stays with it while another of your accounts hears another one', same(await look(), ['V1', 'planning the party,bring the cake', 'Alice']), await look());
    await h.send(st(null, 0, 1000)); await h.send(st(null, 0, 3000)); await h.w(300); ok('also when your account seems to be in no call for a moment', (await look())[0] === 'V1', await look());
    await h.send(st(C2)); await h.until(() => /V2/.test(document.querySelector('#where').textContent) || !document.querySelector('#feed .line')); await h.line(L('b1', noon + 3000, 'over here', C2)); await h.shows(1);
    ok('it goes with your main account', same((await look()).slice(0, 2), ['V2', 'over here']), await look());
    await h.send(st(null, 0, 4000)); await h.line(L('c1', noon + 5000, 'a call without it', { ...C1, ch: '900000000000000003', chName: 'V3' })); await h.w(600); const before = await look();
    await h.send(st(null, 0, 15000)); await h.until(() => /V3/.test(document.querySelector('#where').textContent));
    ok('with it in no call for a while, it shows what is live', before[0] === 'V2' && (await look())[0] === 'V3', [before, await look()]);
  }),
  () => page('a nickname in another server', { recs: [L('a', noon - 90000, 'at home', C1, { speaker: 'Mum' }), L('p', noon - 80000, 'hi', C1, { user: BOB, speaker: 'user-0012' }), L('b', noon - 3600000, 'raid time', ELSE, { speaker: 'DragonSlayer99' })], split: 'server' }, async (h) => {
    await h.shows(2); await h.send(live([{ user: ALICE, name: 'DragonSlayer99', ch: ELSE.ch }])); await h.p.evaluate((b) => { names[b] = 'Bob'; renderAll(); }, BOB);
    const who = () => h.p.evaluate(() => [...document.querySelectorAll('#feed .who')].map((x) => x.textContent.trim()));
    ok('isn\'t shown in this one', same(await who(), ['Mum', 'Bob']), await who());
    const save = () => h.p.evaluate(async () => { let out = ''; saveFile = (n, t) => { out = t; }; await exportCalls({ label: 'x', calls }, 'txt'); return out; }), file = await save();
    ok('nor in a file', /Mum: at home/.test(file) && /DragonSlayer99: raid time/.test(file) && /Bob: hi/.test(file), file);
    h.st.people = [{ id: ALICE, name: 'Mum', names: ['Mum', 'DragonSlayer99', 'Alice'], username: 'alice_7', display: 'Alice' }]; await h.p.evaluate(() => { serverSettings = { ...serverSettings, nameStyle: 'username' }; return loadPeople(); });
    const by = [await who(), await save()]; await h.p.evaluate(() => { serverSettings.nameStyle = 'nick'; renderAll(); });
    ok('with Names set to Username, the file has those as the page does', same(by[0], ['alice_7', 'Bob']) && /alice_7: at home/.test(by[1]) && /alice_7: raid time/.test(by[1]) && /Bob: hi/.test(by[1]), by);
    await h.send(live([{ user: ALICE, name: 'Mummy' }])); await h.p.evaluate(() => renderAll()); ok('a new one in this server is', same(await who(), ['Mummy', 'Bob']), await who());
  }),
  () => page('a newer call on the other computer', { recs: [L('a1', noon - 60000, 'old one'), L('a2', noon - 50000, 'old two')], split: 'server' }, async (h) => {
    await h.shows(2); const where = () => h.p.evaluate(() => currentCall().chName);
    const acc = (c) => live([], { accounts: c ? [{ account: 'a', inCall: true, channel: { id: c.ch, name: c.chName } }] : [] });
    await h.send(acc()); h.st.recs.push(L('b', noon - 5000, 'said over there', C2)); const k = await h.p.evaluate(() => callsGot);
    await h.send({ type: 'sync', days: [dayOf(noon)] }); await h.until((k) => callsGot > k, k); await h.w(150);
    ok('doesn\'t take over', await where() === 'V1', await where());
    const V3 = { ...C1, ch: '900000000000000003', chName: 'V3' };
    await h.send(acc(V3)); await h.line(L('c', noon, 'a call here', V3)); await h.until(() => currentCall().chName === 'V3');
    ok('a call that begins here is still shown', await where() === 'V3', await where());
  }),
  () => page('typing when the next call begins', { recs: [L('a1', noon - 3600000, 'old one')], split: 'server' }, async (h) => {
    await h.shows(1); await h.p.focus('#q'); await h.p.keyboard.type('old'); await h.w(200);
    const V3 = { ...C1, ch: '900000000000000003', chName: 'V3' }; await h.line(L('c1', noon, 'a new channel', V3)); await h.until(() => currentCall().chName === 'V3');
    ok('keeps what you typed', await h.p.inputValue('#q') === 'old' && await h.p.evaluate(() => currentCall().chName) === 'V3');
  }),
  // ---- a log of many days
  ...[[3, 3], [14, 5], [60, 3], [400, 3]].map(([days, least]) => () => page(`the charts of a log of ${days} days`, { recs: Array.from({ length: days }, (_, i) => [L('m' + i, noon - (days - 1 - i) * 86400000 - 7200000, 'good morning'), L('e' + i, noon - (days - 1 - i) * 86400000 - 3600000, 'good evening')]).flat(), split: 'server' }, async (h) => {
    await h.shows(4); await h.p.evaluate(() => { document.querySelector('#act-range [data-r="0"]').click(); document.querySelector('#tl-range [data-m="0"]').click(); });
    for (const q of ['#tl', '#act']) {
      const t = await h.p.evaluate((q) => { const s = document.querySelector(q), r = s.getBoundingClientRect(); return [...s.querySelectorAll('text[text-anchor="middle"]')].map((x) => { const b = x.getBoundingClientRect(); return [x.textContent, b.left - r.left, b.right - r.left, r.width]; }).sort((a, b) => a[1] - b[1]); }, q);
      const apart = t.every((x, i) => (!i || x[1] - t[i - 1][2] >= 4) && x[1] >= 0 && x[2] <= x[3] + 1);
      ok((q === '#tl' ? 'Timeline' : 'Activity') + ' has dates that can be read', apart && t.length >= least && t.filter((x) => /^[A-Z][a-z]{2} \d+$/.test(x[0])).length >= 2, t.map((x) => x[0]));
    }
    const bars = await h.p.evaluate(() => { const s = document.querySelector('#act'), hit = [...s.querySelectorAll('.hit')]; return [hit.length, Math.round(s.__geo.b), hit.map((x) => s.__tip(x)).filter((x) => !/Quiet/.test(x)).length, s.__tip(hit.at(-1))]; });
    ok('Activity has no more bars than fit, each with its day', bars[0] <= 101 && bars[1] >= noon && bars[2] >= Math.min(days, 50) && /Today|Nov \d+/.test(bars[3]), bars);
  })),
  () => page('bars of whole days when the clocks change', { recs: [], tz: 'America/New_York', at: Date.UTC(2026, 2, 20, 16) }, async (h) => {
    const d = await h.p.evaluate(() => { const ls = []; for (let i = 0; i < 38; i++) for (const hour of [0, 23]) { const t = new Date(2026, 1, 10 + i, hour, 30).getTime(); ls.push({ t, end: t + 60000, user: '100000000000000011', speaker: 'Alice', text: 'x' }); }
      allLines = lines = ls; rebuildKeys(); range = 0; renderActivity(stats()); const s = document.querySelector('#act'); return [...s.querySelectorAll('.hit')].map((x) => s.__tip(x)); });
    ok('each day has its own lines', d.length === 38 && d.every((x) => /Alice: 2m 00s/.test(x)) && /Mar 8</.test(d[26]), d.map((x) => x.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).slice(24, 30));
  }),
  () => page('"Most said" while it isn\'t shown', { recs: [L('a', noon - 60000, 'pineapple pineapple'), L('b', noon - 50000, 'don’t say pineapple')] }, async (h) => {
    await h.shows(2);
    const words = () => h.p.evaluate(() => [...document.querySelectorAll('#words .word b')].map((x) => x.textContent));
    ok('counts nothing', !(await h.p.evaluate(() => panelShown('words'))) && same(await words(), []), await words());
    await h.p.evaluate(() => changeLayout((L) => L.cols[1].panels.push({ id: 'words', grow: 0 }))); await h.until(() => document.querySelector('#words .word'));
    ok('and is filled once it is', same(await words(), ['pineapple']), await words());
  }),
  () => page('the status box while it is open', { recs: base() }, async (h) => {
    await h.shows(2); await h.send(live([], { uptime: 100 })); await h.p.click('#p-status'); await h.until(() => document.querySelector('#pop button'));
    const up = () => h.p.evaluate(() => document.querySelector('#pop').textContent.match(/Running for\s*(\S+ \S+)/)[1]);
    await h.p.evaluate(() => { const b = document.querySelector('#pop button'); b.focus(); window.__b = b; }); const was = await up();
    await h.send(live([], { uptime: 161, queue: 1 })); await h.send(live([], { uptime: 162, accounts: [{ account: 'm', inCall: true, channel: { id: C1.ch, name: 'V1' } }] }));
    ok('the button you are on stays that button while the times change', await up() !== was && await h.p.evaluate(() => document.activeElement === window.__b && window.__b.isConnected), [was, await up()]);
    ok('and a new call is listed', /V1/.test(await h.p.textContent('#pop .st-calls')));
  }),
  () => page('someone who changed their name', { recs: [L('a', noon - 3 * 86400000, 'one'), L('b', noon - 86400000, 'two', C1, { speaker: 'Ali' }), L('c', noon - 60000, 'three', C1, { speaker: 'alice (afk)' }), L('d', noon - 50000, 'hi', C1, { user: BOB, speaker: 'Bob' })], split: 'server' }, async (h) => {
    await h.shows(4); const n = () => h.p.evaluate(() => document.querySelector('#calls .t3n').textContent.split(' · ')[0]);
    h.st.people = [{ id: ALICE, name: 'alice (afk)', names: ['alice (afk)', 'Ali', 'Alice'] }, { id: BOB, name: 'Bob', names: ['Bob'] }]; await h.p.evaluate(() => loadPeople());
    ok('is one person in the list of channels', await n() === '2 people', await n());
    h.st.people[0].name = 'Mum elsewhere'; h.st.people[0].names.unshift('Mum elsewhere'); await h.p.evaluate(() => loadPeople());
    ok('under the last name they had there', same((await h.p.getAttribute('#calls .call', 'title')).split('.')[0].split(', ').sort(), ['Bob', 'alice (afk)']), await h.p.getAttribute('#calls .call', 'title'));
  }),
  () => page('Channels and Webshare proxy list keep scroll, focus and typing', { recs: base(), app: { state: {}, accounts: { accounts: [{ id: 'a1', label: 'Main', role: 'main', inCall: false }], guilds: Array.from({ length: 8 }, (_, g) => ({ id: 'g' + g, name: 'Server ' + g, channels: Array.from({ length: 6 }, (_, c) => ({ id: `c${g}_${c}`, name: `Room ${g}-${c}` })) })) }, channelFlags: {}, appSettings: { autoJoin: true }, webshare: { hasKey: true }, webshareList: { proxies: Array.from({ length: 60 }, (_, i) => ({ id: 'w' + i, host: `10.0.0.${i + 1}`, port: 8000, country: 'US', city: `City ${i}`, valid: true, usedBy: [] })) } } }, async (h) => {
    await h.p.evaluate(() => openTranscribe());
    await h.until(() => document.querySelector('#tlist .flag'));
    await h.p.evaluate(() => { const l = document.querySelector('#tlist'); l.scrollTop = l.scrollHeight; });
    const topBefore = await h.p.evaluate(() => document.querySelector('#tlist').scrollTop);
    const btnSel = '#tlist .flag[data-c="c7_5"][data-key="auto"]';
    await h.p.focus(btnSel); await h.p.click(btnSel); await h.w(100);
    const chAfter = await h.p.evaluate(() => ({ top: document.querySelector('#tlist').scrollTop, c: document.activeElement?.dataset?.c, k: document.activeElement?.dataset?.key }));
    ok('Channels keeps scroll and focus when flagging a channel far down', topBefore > 100 && chAfter.top === topBefore && chAfter.c === 'c7_5' && chAfter.k === 'auto', [topBefore, chAfter]);
    await h.p.focus('#tq'); await h.p.keyboard.type('bc'); await h.p.keyboard.press('ArrowLeft'); await h.p.keyboard.press('ArrowLeft'); await h.p.keyboard.type('ax');
    ok('Channels search keeps cursor position when editing mid-word', await h.p.inputValue('#tq') === 'axbc', await h.p.inputValue('#tq'));
    await h.p.click('#modal [data-a="close"]');
    // Channels opened before servers arrive fills in automatically
    await h.p.evaluate(() => {
      let ready = false;
      desk.accounts = async () => ({ accounts: [{ id: 'a1', label: 'Main', role: 'main', inCall: false }], guilds: ready ? [{ id: 'g1', name: 'Late Server', channels: [{ id: 'c1', name: 'Late Room' }] }] : [] });
      setTimeout(() => { ready = true; }, 400);
      openTranscribe();
    });
    await h.until(() => /No servers yet/.test(document.querySelector('#tlist')?.textContent || ''));
    ok('Channels polls and fills in once servers arrive', await h.until(() => /Late Server/.test(document.querySelector('#tlist')?.textContent || '')));
    await h.p.click('#modal [data-a="close"]');
    // Webshare proxy chooser
    await h.p.evaluate(() => {
      desk.accounts = async () => ({ accounts: [{ id: 'a1', label: 'Main', role: 'main', proxy: null }] });
      openProxy('a1');
    });
    await h.until(() => document.querySelector('.wslist .wsrow'));
    await h.p.evaluate(() => { const l = document.querySelector('.wslist'); l.scrollTop = l.scrollHeight; });
    const wsTop = await h.p.evaluate(() => document.querySelector('.wslist').scrollTop);
    await h.p.focus('[data-wsid="w55"]'); await h.p.click('[data-wsid="w55"]'); await h.w(100);
    const wsAfter = await h.p.evaluate(() => ({ top: document.querySelector('.wslist').scrollTop, id: document.activeElement?.dataset?.wsid }));
    ok('Webshare keeps scroll and focus when picking a proxy far down', wsTop > 100 && wsAfter.top === wsTop && wsAfter.id === 'w55', [wsTop, wsAfter]);
    await h.p.focus('#wsq'); await h.p.keyboard.type('bc'); await h.p.keyboard.press('ArrowLeft'); await h.p.keyboard.press('ArrowLeft'); await h.p.keyboard.type('ax');
    ok('Webshare search keeps cursor position when editing mid-word', await h.p.inputValue('#wsq') === 'axbc', await h.p.inputValue('#wsq'));
    await h.p.focus('[data-mode="other"]'); await h.p.click('[data-mode="other"]');
    ok('Proxy tabs keep keyboard focus when switched', await h.p.evaluate(() => document.activeElement?.dataset?.mode === 'other'));
  }),
  () => page('Settings plugin refresh and failed server reads', { recs: base() }, async (h) => {
    let plugs = [], down = false;
    await h.p.route(/\/api\/plugins/, (r) => {
      const u = new URL(r.request().url());
      if (u.pathname === '/api/plugins/enable') {
        const p = plugs.find((x) => x.id === u.searchParams.get('id'));
        if (p) p.enabled = u.searchParams.get('on') === '1';
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      }
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify(plugs) });
    });
    await h.p.route(/\/api\/settings/, (r) => down ? r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'down' }) }) : r.fulfill({ contentType: 'application/json', body: JSON.stringify({ personality: false, qaLinks: false, vocabulary: 'hotzone\nCWIS' }) }));
    await h.p.route(/\/api\/people/, (r) => down ? r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'down' }) }) : r.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: ALICE, name: 'Alice', names: ['Alice'], lines: 2, words: 5, last: noon }]) }));
    await h.p.evaluate(() => showView('settings'));
    await h.until(() => /No plugins installed/.test(document.querySelector('#view-settings').innerText));
    plugs = [{ id: 'demo', name: 'Demo plugin', description: 'Test', enabled: false, main: 'main.js' }];
    await h.p.evaluate(() => { showView('calls'); showView('settings'); });
    await h.until(() => document.querySelector('#view-settings [data-set="plugin:demo"]'));
    ok('reopening Settings picks up newly added plugins', !await h.p.isChecked('[data-set="plugin:demo"]'));
    await h.p.click('[data-set="plugin:demo"]');
    await h.w(150);
    await h.p.evaluate(() => { showView('calls'); showView('settings'); });
    await h.until(() => document.querySelector('#view-settings [data-set="plugin:demo"]'));
    ok('a toggled plugin stays checked after reopening Settings', await h.p.isChecked('[data-set="plugin:demo"]'));
    down = true;
    await h.p.evaluate(() => { showView('calls'); showView('settings'); });
    await h.until(() => document.querySelector('#set-retry'));
    ok('failed /api/settings shows retry instead of an empty word list', !await h.p.evaluate(() => !!document.querySelector('[data-set="vocabulary"]')));
    down = false;
    await h.p.evaluate(() => window.__ws.onopen());
    await h.until(() => document.querySelector('[data-set="vocabulary"]'));
    ok('reconnecting redraws Settings with the saved word list', await h.p.inputValue('[data-set="vocabulary"]') === 'hotzone\nCWIS');
    down = true;
    await h.p.evaluate(() => { peopleLoaded = false; peopleById = new Map(); showView('people'); });
    await h.until(() => document.querySelector('#ppl-retry'));
    ok('failed /api/people does not say Nobody has spoken yet', !/Nobody has spoken yet/.test(await h.p.textContent('#view-people')));
    down = false;
    await h.p.evaluate(() => window.__ws.onopen());
    await h.until(() => document.querySelector('#view-people .prow'));
    ok('reconnecting redraws People', await h.p.locator('#view-people .prow').count() === 1);
  }),
  () => page('Study focus, table scroll, chart labels and 24-hour clock', { recs: base(), size: { width: 760, height: 700 } }, async (h) => {
    const hrs = Array(24).fill(1); hrs[23] = 50;
    const mk = (id, name, share) => ({ id, name, lines: 50, share, wpl: 5, wordsPerTurn: 10, qRate: 2, asked: 0, askedAnswered: 0, answered: 0, overRate: 1, swearRate: 0, selfShare: 50, variety: 40, peakHour: 23, topReply: { id: BOB, name: 'Bob', n: 5 }, signature: [], phrases: [] });
    h.st.insights = { from: noon - 9e7, to: noon, servers: [{ key: 'g:g1', name: 'S1' }], totals: { lines: 900, words: 9000, people: 2, calls: 2, channels: 1, hours: 2, vocab: 200, questions: 0, answered: 0, swears: 0 }, people: [mk(ALICE, 'Alice', 60), mk(BOB, 'Bob', 40)], pairs: [], days: [{ day: '2026-11-19', lines: 400, words: 4000, people: 2 }, { day: '2026-11-20', lines: 500, words: 5000, people: 2 }], hours: hrs, words: [], rising: [], phrases: [], phrases3: [], heat: [], swearWords: [], channels: [{ name: 'V1', server: 'S1', lines: 900, people: 2, peakHour: 23, top: [{ id: ALICE, name: 'Alice', share: 60 }] }] };
    await h.p.evaluate(() => showView('study'));
    await h.until(() => document.querySelector('#view-study [data-i="period"]'));
    const svgs = await h.p.evaluate(() => [...document.querySelectorAll('#view-study svg[role="img"]')].map((s) => s.getAttribute('aria-label')));
    ok('every Study chart svg has an aria-label', svgs.length === 2 && svgs.every((x) => x && x.length > 0), svgs);
    await h.p.focus('#view-study [data-i="period"]');
    await h.p.selectOption('#view-study [data-i="period"]', '7d');
    await h.until(() => document.querySelector('#view-study [data-i="period"]')?.value === '7d');
    ok('changing Time span keeps focus on that menu', await h.p.evaluate(() => document.activeElement?.dataset?.i === 'period'), await h.p.evaluate(() => document.activeElement?.tagName));
    await h.p.click('#view-study [data-tab="talk"]');
    await h.until(() => document.querySelector('#view-study [data-sort="reply"]'));
    await h.p.evaluate(() => { const w = document.querySelector('#view-study .itable-wrap'); w.scrollLeft = 200; document.querySelector('#view-study [data-sort="reply"]').focus(); });
    const leftBefore = await h.p.evaluate(() => document.querySelector('#view-study .itable-wrap').scrollLeft);
    await h.p.keyboard.press('Enter');
    await h.w(100);
    const afterSort = await h.p.evaluate(() => ({ sort: document.activeElement?.dataset?.sort, left: document.querySelector('#view-study .itable-wrap').scrollLeft }));
    ok('sorting keeps focus on the column heading and keeps scrollLeft', afterSort.sort === 'reply' && afterSort.left === leftBefore && leftBefore > 0, [leftBefore, afterSort]);
    // 24-hour clock format check (simulate a 24h locale where hour: 'numeric' returns a bare number)
    const hr24 = await h.p.evaluate(() => {
      const orig = Date.prototype.toLocaleTimeString;
      Date.prototype.toLocaleTimeString = function (loc, opts) { return opts?.minute ? '23:00' : '23'; };
      try { return hourName(23); } finally { Date.prototype.toLocaleTimeString = orig; }
    });
    ok('24-hour clock formats bare hour numbers with minutes', hr24 === '23:00', hr24);
  }),
  () => page('Settings Sync status message and focus', { recs: base(), app: { state: {}, sync: { name: 'Mac', peers: [{ id: 'p1', name: 'PC', last: {} }], busy: false } } }, async (h) => {
    await h.p.evaluate(() => {
      let cur = { name: 'Mac', peers: [{ id: 'p1', name: 'PC', last: {} }], busy: false };
      desk.sync = async () => cur;
      desk.syncNow = async () => { cur = { ...cur, peers: [{ id: 'p1', name: 'PC', last: { tryAt: Date.now() - 1000, error: 'Couldn\'t reach PC.' } }] }; return { p1: { error: 'Couldn\'t reach PC.' } }; };
      window.__pushSync = (v) => { cur = v; desk.sync = async () => v; window.__sync?.(v); };
      showView('settings');
    });
    await h.until(() => document.querySelector('#sync-box [data-s="now"]'));
    await h.p.focus('#sync-box [data-s="now"]');
    await h.p.click('#sync-box [data-s="now"]');
    await h.until(() => /Couldn't reach PC/.test(document.querySelector('#sync-msg').textContent));
    ok('keeps focus on Sync now after it redraws', await h.p.evaluate(() => document.activeElement?.dataset?.s === 'now'), await h.p.evaluate(() => document.activeElement?.tagName));
    await h.p.evaluate(() => window.__pushSync({ name: 'Mac', peers: [{ id: 'p1', name: 'PC', last: { okAt: Date.now(), got: 4, sent: 0 } }], busy: false }));
    await h.until(() => document.querySelector('#sync-msg').textContent === '');
    ok('clears the old error once a newer round succeeds', await h.p.textContent('#sync-msg') === '', await h.p.textContent('#sync-msg'));
    await h.p.click('#sync-box [data-s="now"]');
    await h.until(() => /Couldn't reach PC/.test(document.querySelector('#sync-msg').textContent));
    const immediate = await h.p.evaluate(() => { showView('calls'); showView('settings'); return document.querySelector('#sync-msg')?.textContent; });
    await h.until(() => document.querySelector('#sync-box [data-s="now"]'));
    ok('clears the old message when Settings is reopened', immediate === '' && await h.p.textContent('#sync-msg') === '', [immediate, await h.p.textContent('#sync-msg')]);
  }),
  () => page('Edit layout column width on a wide window', { recs: base(), size: { width: 1920, height: 1000 } }, async (h) => {
    await h.shows(2);
    await h.p.evaluate(() => setEditing(true));
    const sel = '#layout .lcol[data-col="0"] .lcol-head select';
    const before = await h.p.evaluate((s) => ({ val: document.querySelector(s).value, w: document.querySelector('#layout .lcol[data-col="0"]').getBoundingClientRect().width }), sel);
    ok('shows the widest column\'s real width instead of 0.5×', before.val === '1.3', before);
    await h.p.selectOption(sel, '0.5');
    const after = await h.p.evaluate((s) => ({ val: document.querySelector(s).value, w: document.querySelector('#layout .lcol[data-col="0"]').getBoundingClientRect().width }), sel);
    ok('choosing 0.5× makes that column narrower', after.val === '0.5' && after.w < before.w * 0.7, [before, after]);
  }),
  () => page('Make main while an account is in a call', { recs: base(), app: { state: { accounts: [{ id: 'a1', label: 'Main', role: 'main', open: true, signedIn: true, inCall: true, capturing: true, channel: { id: C1.ch, name: 'V1' } }, { id: 'a2', label: 'Helper', role: 'listener', open: true, signedIn: true, inCall: false }] }, accounts: { accounts: [] } } }, async (h) => {
    await h.p.evaluate(() => { window.__roles = []; desk.setRole = async (id, role) => { window.__roles.push([id, role]); }; showView('settings'); });
    await h.until(() => document.querySelector('[data-acct-main="a2"]'));
    await h.p.click('[data-acct-main="a2"]');
    await h.until(() => /Make Helper the main account/.test(document.querySelector('#modal').innerText));
    ok('asks before reloading Discord while in a call', (await h.p.evaluate(() => window.__roles.length)) === 0);
    await h.p.click('#modal [data-r="0"]');
    ok('cancelling leaves roles alone', (await h.p.evaluate(() => window.__roles.length)) === 0);
    await h.p.click('[data-acct-main="a2"]'); await h.until(() => document.querySelector('#modal .danger'));
    await h.p.click('#modal .danger'); await h.until(() => window.__roles.length === 1);
    ok('confirming makes it main', same(await h.p.evaluate(() => window.__roles), [['a2', 'main']]));
    await h.p.evaluate(() => { window.__roles = []; window.__state({ accounts: [{ id: 'a1', label: 'Main', role: 'main', open: true, signedIn: true, inCall: false }, { id: 'a2', label: 'Helper', role: 'listener', open: true, signedIn: true, inCall: false }] }); });
    await h.w(100); await h.p.click('[data-acct-main="a2"]'); await h.until(() => window.__roles.length === 1);
    ok('with nobody in a call, switches at once', same(await h.p.evaluate(() => window.__roles), [['a2', 'main']]));
  }),
  () => page('a personality read being made when another dialog opens', { recs: base(), app: { state: {}, accounts: { accounts: [{ id: 'a1', label: 'Main', role: 'main', inCall: false }], guilds: [{ id: 'g1', name: 'S1', channels: [{ id: 'c1', name: 'V1' }] }] }, channelFlags: {}, appSettings: { autoJoin: false } } }, async (h) => {
    await h.p.route(/\/api\/persona\/person/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ reads: [], state: 'reading', working_model: 'Claude', lines: 50, first: 40, next: 440 }) }));
    await h.p.evaluate((u) => personReadModal(u, 'Alice'), ALICE);
    await h.until(() => /reading what Alice said/.test(document.querySelector('#modal').innerText));
    await h.p.evaluate(() => openTranscribe());
    await h.until(() => document.querySelector('#modal #tq'));
    await h.p.fill('#tq', 'V1');
    await h.w(2000);
    const r = await h.p.evaluate(() => ({ title: document.querySelector('#modal-h')?.textContent, q: document.querySelector('#tq')?.value }));
    ok('the read stops and leaves the new dialog alone', r.title === 'Channels' && r.q === 'V1', r);
    await h.p.click('#modal [data-a="close"]');
    ok('and Close still closes it', await h.p.evaluate(() => getComputedStyle(document.querySelector('#modal')).display === 'none'));
  }),
  () => page('updating after pressing Later on the banner', { recs: base() }, async (h) => {
    let upd = { current: '1.13.17', latest: 'v1.13.18', available: true, notes: 'Fixes', checked: noon / 1000 - 60, error: null, busy: false, applied: null };
    let applied = 0;
    await h.p.route(/\/api\/update/, (r) => {
      const u = new URL(r.request().url());
      if (u.pathname === '/api/update/apply') { applied++; return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, version: '1.13.18' }) }); }
      if (u.pathname === '/api/update/check') return r.fulfill({ contentType: 'application/json', body: JSON.stringify(upd) });
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify(upd) });
    });
    await h.p.evaluate(() => loadUpdate()); await h.until(() => getComputedStyle(document.querySelector('#banner')).display !== 'none');
    await h.p.click('#b-later');
    ok('Later hides the banner', await h.p.evaluate(() => getComputedStyle(document.querySelector('#banner')).display === 'none'));
    await h.p.evaluate(() => showView('settings')); await h.until(() => document.querySelector('#set-upd [data-a="update"]'));
    await h.p.click('#set-upd [data-a="update"]');
    await h.until(() => document.querySelector('#shell').dataset.view === 'calls' && /Updated to v1\.13\.18/.test(document.querySelector('#banner').innerText));
    ok('Update now in Settings installs it and shows the banner', applied === 1 && await h.p.evaluate(() => !localStorage.getItem('ct-upd-dismissed')), applied);
  }),
  () => page('a plugin that never finishes starting', { recs: base(), plugins: [{ id: 'stuck', name: 'Stuck', enabled: true, main: 'main.js', js: 'export default () => new Promise(() => {});' }, { id: 'fine', name: 'Fine', enabled: true, main: 'main.js', js: 'export default () => { window.__fine = true; };' }] }, async (h) => {
    ok('doesn\'t hold up the next one', await h.p.waitForFunction(() => window.__fine, null, { timeout: 14000 }).then(() => true, () => false));
  }),
  () => page('floating drawer, tooltips, and popovers clamp to viewport', { recs: base(), size: { width: 320, height: 600 } }, async (h) => {
    await h.shows(2);
    await h.send(live([{ user: ALICE, name: 'Alice' }]));
    await h.p.route(/\/api\/voice/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ watch: 'recorded', updatedAt: noon, guilds: [{ id: C1.guild, name: 'S1', channels: [{ id: C1.ch, name: C1.chName, recording: true, count: 1, people: [{ id: ALICE, name: 'Alice' }] }] }] }) }));
    await h.p.evaluate(() => { loadVoice(true); });
    await h.p.click('#toggle-side');
    await h.until(() => document.querySelector('#shell').classList.contains('side-open') && document.querySelector('[data-vcall]'));
    const sideRect = await h.p.evaluate(() => document.querySelector('.side').getBoundingClientRect().right);
    ok('floating drawer fits inside a 320px viewport', sideRect <= 320.5, sideRect);
    await h.p.click('[data-vcall]');
    const afterVcall = await h.p.evaluate(() => ({ open: document.querySelector('#shell').classList.contains('side-open'), label: document.querySelector('#toggle-side').getAttribute('aria-label') }));
    ok('clicking a voice-now button closes the drawer and syncs Show calls label', !afterVcall.open && afterVcall.label === 'Show calls', afterVcall);
    const tipBottom = await h.p.evaluate(() => {
      const svg = document.querySelector('#act');
      svg.__tip = () => '<div>Tall<br>tip<br>lines</div>';
      chartTip(svg, 310, 595, svg);
      return document.querySelector('#tip').getBoundingClientRect().bottom;
    });
    ok('chart tooltip near viewport bottom flips above cursor', tipBottom <= 600, tipBottom);
    const popCheck = await h.p.evaluate(() => {
      const btn = document.querySelector('#res-pick');
      btn.scrollIntoView({ block: 'end' });
      btn.click();
      const pop = document.querySelector('#pop'), rail = document.querySelector('#rail');
      const pr = pop.getBoundingClientRect(), rr = rail.getBoundingClientRect(), br = btn.getBoundingClientRect();
      const pz = Number(getComputedStyle(pop).zIndex), rz = Number(getComputedStyle(rail).zIndex);
      const opened = getComputedStyle(pop).display === 'block';
      btn.click();
      const closed = getComputedStyle(pop).display === 'none';
      return { opened, closed, pz, rz, leftOk: pr.left >= rr.right, rightOk: pr.right <= 320.5, flippedOrFits: pr.bottom <= 600.5 || pr.bottom <= br.top };
    });
    ok('#res-pick popover stays above rail, fits viewport, and toggles closed on second click', popCheck.opened && popCheck.closed && popCheck.pz > popCheck.rz && popCheck.leftOk && popCheck.rightOk && popCheck.flippedOrFits, popCheck);
  }),
  () => page('proxy and account modals, labels, Edit layout, and header pills', { recs: base(), app: { state: { autoJoin: true, muted: false, accounts: [{ id: 'a1', label: 'Main', role: 'main', open: true, signedIn: true, proxy: '1.2.3.4:80', autoStopped: [{ guildId: 'g1', guildName: 'S1' }] }] }, accounts: { accounts: [{ id: 'a1', label: 'Main', role: 'main', proxy: '1.2.3.4:80', proxyMode: 'proxy' }] }, webshare: { hasKey: true }, webshareList: { proxies: [{ id: 'p1', host: '1.2.3.4', port: 80, country: 'US', city: 'NY', valid: true, usedBy: [{ id: 'a1', label: 'Main' }] }, { id: 'p2', host: '5.6.7.8', port: 80, country: 'DE', city: 'Berlin', valid: true, usedBy: [] }] } } }, async (h) => {
    await h.shows(2);
    const pills = await h.p.evaluate(() => {
      const a1 = document.querySelector('#p-auto').getAttribute('aria-label');
      const m1 = document.querySelector('#p-mute').title;
      window.__state({ muted: true, autoJoin: false, accounts: [] });
      const a2 = document.querySelector('#p-auto').getAttribute('aria-label');
      const m2 = document.querySelector('#p-mute').title;
      return { a1, a2, m1, m2 };
    });
    ok('Auto-join aria-label and Mute call title update with state', pills.a1 === 'Auto-join, 1 stopped' && pills.a2 === 'Auto-join' && /Mute the call/.test(pills.m1) && /Turn the call sound back on/.test(pills.m2), pills);
    await h.p.evaluate(() => {
      window.__sent = [];
      desk.setProxy = async (id, v) => { window.__sent.push(['proxy', id, v]); return { ok: true }; };
      desk.setWebshareKey = async (k) => { window.__sent.push(['wskey', k]); return { error: 'bad' }; };
      desk.accountDetails = async () => ({ label: 'Main', creds: { email: 'a@b.co' } });
      openProxy('a1');
    });
    await h.until(() => document.querySelector('.wsrow.on'));
    const wsPre = await h.p.evaluate(() => ({ tab: document.querySelector('.pxmode .on')?.dataset?.mode, sel: document.querySelector('.wsrow.on')?.dataset?.wsid, role: document.querySelector('#pxymsg')?.getAttribute('role') }));
    ok('openProxy opens Webshare tab with account proxy pre-selected', wsPre.tab === 'webshare' && wsPre.sel === 'p1' && wsPre.role === 'status', wsPre);
    await h.p.click('[data-ws="changekey"]');
    await h.p.fill('#wskey', 'my-key');
    await h.p.press('#wskey', 'Enter');
    await h.until(() => window.__sent.some((x) => x[0] === 'wskey'));
    await h.p.click('[data-mode="other"]');
    await h.p.fill('#pxy', 'http://h.example:8080');
    await h.p.press('#pxy', 'Enter');
    await h.until(() => getComputedStyle(document.querySelector('#modal')).display === 'none');
    ok('Enter submits both #wskey and #pxy in openProxy', await h.p.evaluate(() => window.__sent.some((x) => x[0] === 'wskey' && x[1] === 'my-key') && window.__sent.some((x) => x[0] === 'proxy' && x[2] === 'http://h.example:8080')));
    await h.p.evaluate(() => openDetails('a1'));
    await h.until(() => document.querySelector('input[data-k="email"]'));
    const det = await h.p.evaluate(() => {
      const ae = document.activeElement?.dataset?.k;
      const badLabel = document.querySelector('label button');
      const copyLbl = document.querySelector('[data-d="copy"][data-k="email"]')?.getAttribute('aria-label');
      const sb = document.querySelector('[data-d="show"]');
      const p0 = sb.getAttribute('aria-label') + sb.hasAttribute('aria-pressed');
      sb.click();
      const p1 = sb.getAttribute('aria-label') + sb.hasAttribute('aria-pressed');
      return { ae, badLabel: !!badLabel, copyLbl, p0, p1, dmsg: document.querySelector('#dmsg')?.getAttribute('role'), derr: document.querySelector('#derr')?.getAttribute('role') };
    });
    ok('openDetails focuses email, uses valid labels, a Show button that says its state once, and status roles', det.ae === 'email' && !det.badLabel && det.copyLbl === 'Copy email' && det.p0 === 'Show passwordfalse' && det.p1 === 'Hide passwordfalse' && det.dmsg === 'status' && det.derr === 'status', det);
    await h.p.click('#modal [data-a="close"]');
    // Edit layout: valid group, disabled bounds with focus fallback, only .pctl draggable, Escape refocuses #customize
    await h.p.evaluate(() => setEditing(true));
    const ed = await h.p.evaluate(() => {
      const grp = !!document.querySelector('#layout-bar [role="group"][aria-label="Columns"]');
      const cardDrag = document.querySelector('.card[data-panel]').draggable;
      const pctlDrag = document.querySelector('.card[data-panel] .pctl').draggable;
      while (!document.querySelector('#layout-bar [data-l="col-"]').disabled) {
        document.querySelector('#layout-bar [data-l="col-"]').focus();
        document.querySelector('#layout-bar [data-l="col-"]').click();
      }
      const atMin = document.querySelector('#layout-bar [data-l="col-"]').disabled && document.activeElement?.dataset?.l === 'col+';
      return { grp, cardDrag, pctlDrag, atMin };
    });
    ok('Edit layout uses column group, disables at 1 col with focus fallback, and makes only .pctl draggable', ed.grp && !ed.cardDrag && ed.pctlDrag && ed.atMin, ed);
    await h.p.keyboard.press('Escape');
    ok('Escape exits Edit layout and refocuses #customize', await h.p.evaluate(() => !editing && document.activeElement?.id === 'customize'));
    // Leaving Calls while in editingShare exits both and restores compact
    await h.p.evaluate(() => { setCompact(false, false); setEditing(true); setEditShare(true); showView('settings'); });
    const leftShare = await h.p.evaluate(() => ({ editing, editingShare, compact }));
    ok('switching view during shared-view editing exits editing and restores compact', !leftShare.editing && !leftShare.editingShare && !leftShare.compact, leftShare);
  }),
  () => page('focus preservation, Settings updates, Study partial failure, and test score confirmation', { recs: base(), settings: { personality: true } }, async (h) => {
    await h.shows(2);
    // #talk-clear with personality: false restores focus to .name
    await h.p.evaluate(() => { document.documentElement.classList.add('no-persona'); document.querySelector('#bars .bar-row').click(); });
    await h.p.click('#talk-clear');
    ok('#talk-clear restores focus to speaker .name even when personality reads are off', await h.p.evaluate(() => document.activeElement?.classList?.contains('name')));
    await h.p.evaluate(() => document.documentElement.classList.remove('no-persona'));
    // setPers preserves focus on .pers-rest .tog across redraws
    const persFocus = await h.p.evaluate(() => {
      const box = document.querySelector('#pers');
      box.dataset.html = '';
      setPers(box, '<div class="pers-rest"><button class="tog">+2 more</button></div>');
      box.querySelector('.pers-rest .tog').focus();
      setPers(box, '<div class="pers-rest"><button class="tog">+3 more</button></div>');
      return document.activeElement?.classList?.contains('tog');
    });
    ok('setPers keeps focus on .pers-rest .tog across redraws', persFocus);
    // Jumping from People (.pline) to Calls preserves .new flash across rAF
    const firstCall = await h.p.evaluate(() => ({ id: calls[0].id, t: lines[0].t, text: lines[0].text }));
    await h.p.route(/\/api\/people/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: ALICE, name: 'Alice', username: 'alice', names: ['Alice'], lines: 2, last: firstCall.t }]) }));
    await h.p.route(/\/api\/person\b/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: ALICE, name: 'Alice', username: 'alice', names: ['Alice'], lines: [{ t: firstCall.t, end: firstCall.t + 500, speaker: 'Alice', text: firstCall.text, ch: C1.ch, chName: C1.chName, guild: C1.guild, guildName: 'S1', call: firstCall.id }] }) }));
    await h.p.route(/\/api\/persona\/person/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ reads: [], lines: 10, first: 40, next: 40 }) }));
    let clearCalls = 0;
    await h.p.route(/\/api\/study\/test/, (r) => { if (r.request().url().includes('clear=1')) clearCalls++; return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tests: {} }) }); });
    await h.p.route(/\/api\/study$/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ method: 'm1', people: [], tests: { [ALICE]: { O: 4, C: 4, E: 3, A: 4, S: 4, instrument: 'BFI-2' } } }) }));
    await h.p.evaluate((u) => { studyCache = null; openPeople(u); }, ALICE);
    await h.until(() => document.querySelector('#view-people [data-a="cleartest"]') && document.querySelector('#view-people .pline'));
    await h.p.click('#view-people [data-a="cleartest"]');
    await h.until(() => /Remove Alice's test scores/.test(document.querySelector('#modal').innerText));
    await h.p.click('#modal [data-r="0"]');
    ok('cancelling Remove test scores does not clear them', clearCalls === 0);
    await h.p.click('#view-people [data-a="cleartest"]');
    await h.until(() => document.querySelector('#modal .danger'));
    await h.p.click('#modal .danger');
    await h.until(() => !document.querySelector('#view-people [data-a="cleartest"]'));
    ok('confirming Remove test scores sends clear=1', clearCalls === 1);
    await h.p.click('#view-people .pline');
    await h.until(() => document.querySelector('#shell').dataset.view === 'calls' && document.querySelector('#feed .line.new'));
    await h.p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    ok('jumping from People to Calls keeps .line.new highlight after rAF', await h.p.evaluate(() => !!document.querySelector('#feed .line.new')));
    // Settings: Save key disables in-flight and re-enables on error; loadUpdate updates #set-upd live
    let releaseKey;
    await h.p.route(/\/api\/persona\/key/, (r) => new Promise((res) => { releaseKey = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify({ error: 'Invalid key' }) })); }));
    let updNow = { current: '1.13.19', latest: 'v1.13.19', available: false, checked: noon / 1000 };
    await h.p.route(/\/api\/update$/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(updNow) }));
    await h.p.evaluate(() => showView('settings'));
    await h.until(() => document.querySelector('#view-settings [data-a="savekey"]'));
    await h.p.fill('#view-settings [data-k="key"]', 'sk-ant-testkey123');
    await h.p.click('#view-settings [data-a="savekey"]');
    const busyDis = await h.p.evaluate(() => document.querySelector('#view-settings [data-a="savekey"]').disabled);
    releaseKey();
    await h.until(() => !document.querySelector('#view-settings [data-a="savekey"]').disabled);
    ok('Settings Save key disables while checking and re-enables on error', busyDis);
    updNow = { current: '1.13.19', latest: 'v1.13.20', available: true, checked: noon / 1000 };
    await h.p.evaluate(() => loadUpdate());
    await h.until(() => document.querySelector('#view-settings #set-upd [data-a="update"]'));
    ok('loadUpdate while Settings is open refreshes #set-upd with Update now', /v1\.13\.20 is available/.test(await h.p.textContent('#view-settings #set-upd')));
    // Study partial failure: /api/study fails 500, insights tabs still work with aria-sort, Compare people shows #study-retry
    await h.p.unroute(/\/api\/study$/);
    await h.p.route(/\/api\/study$/, (r) => r.fulfill({ status: 500, body: 'err' }));
    await h.p.route(/\/api\/insights/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({
      period: 'all', servers: [], totals: { lines: 40, words: 200, hours: 1, calls: 2, people: 2, channels: 1, questions: 0, answered: 0, swears: 0, vocab: 50 },
      days: [{ day: '2026-11-10', lines: 40, words: 200, people: 2 }], hours: Array(24).fill(0), heat: [], channels: [],
      words: [], phrases: [], phrases3: [], rising: [], swearWords: [], pairs: [],
      people: [{ id: ALICE, name: 'Alice', share: 60, wpl: 5, wordsPerTurn: 10, qRate: 5, asked: 0, askedAnswered: 0, answered: 0, overRate: 0, swearRate: 0, selfShare: 50, variety: 50, peakHour: 12, topReply: null, signature: [], phrases: [] }]
    }) }));
    await h.p.evaluate(() => { studyCache = null; insCache = null; studyTab = 'overview'; showView('study'); });
    await h.until(() => document.querySelector('#view-study .itiles'));
    await h.p.click('#view-study [data-tab="words"]');
    await h.until(() => /Not enough words/.test(document.querySelector('#view-study').textContent));
    await h.p.click('#view-study [data-tab="talk"]');
    await h.until(() => document.querySelector('#view-study th[aria-sort="descending"]'));
    await h.p.click('#view-study [data-sort="share"]');
    const sortAsc = await h.p.evaluate(() => !!document.querySelector('#view-study th[aria-sort="ascending"]'));
    await h.p.click('#view-study [data-tab="group"]');
    await h.until(() => document.querySelector('#view-study #study-retry'));
    ok('Study insights tabs work when /api/study fails, toggle aria-sort, and Compare people offers retry', sortAsc && !!await h.p.$('#view-study #study-retry'));
    // esc(undefined/null), speakerOf fallback, insBars >= 75 days no negative path h, SRT multi-call ordering
    const extra = await h.p.evaluate(() => {
      const escOk = esc(undefined) === '' && esc(null) === '' && esc('<a&b>') === '&lt;a&amp;b&gt;';
      const spkOk = earshot.data.speakerOf({ user: '100000000000000011', speaker: 'Alice' }) === '100000000000000011'
        && earshot.data.speakerOf({ speaker: 'Guest' }) === 'name:Guest';
      const svg = insBars(Array.from({ length: 100 }, (_, i) => i + 1), Array(100).fill(''), Array(100).fill('t'), 150, '100d');
      const noNegH = !/h-/.test(svg);
      const srt = render('srt', [
        { call: { day: '2026-11-10', start: 10000, end: 20000, chName: 'V1', guildName: 'S1' }, lines: [{ t: 15000, end: 16000, speaker: 'Alice', text: 'later start' }] },
        { call: { day: '2026-11-10', start: 12000, end: 18000, chName: 'V2', guildName: 'S1' }, lines: [{ t: 13000, end: 14000, speaker: 'Bob', text: 'earlier kept' }] },
      ], 'S1');
      const srtOk = srt.indexOf('Bob: earlier kept') < srt.indexOf('Alice: later start') && srt.includes('00:00:02,000 --> 00:00:03,000');
      const tipZ = Number(getComputedStyle(document.querySelector('#tip')).zIndex);
      const railZ = Number(getComputedStyle(document.querySelector('#rail')).zIndex);
      return { escOk, spkOk, noNegH, srtOk, tipAboveRail: tipZ > railZ };
    });
    ok('esc handles nullish, speakerOf falls back, 100-day insBars avoids negative width, SRT sorts concurrent calls, #tip sits above #rail', extra.escOk && extra.spkOk && extra.noNegH && extra.srtOk && extra.tipAboveRail, extra);
  }),
  () => page('a11y polish: unnested .more, floating drawer dialog, Webshare roving focus, Settings revert & Sync draft', { recs: base(), size: { width: 820, height: 640 }, settings: { personality: true, splitLines: true, vocabulary: 'alpha' }, app: { state: { accounts: [{ id: 'a1', label: 'Main', role: 'main', open: true, signedIn: true, inCall: false }], muted: false, autoJoin: false }, accounts: { accounts: [{ id: 'a1', label: 'Main', role: 'main', open: true, signedIn: true, inCall: false }] }, sync: { name: 'Mac', peers: [{ id: 'p1', name: 'PC', last: {} }], busy: false }, webshare: { hasKey: true }, webshareList: { proxies: [{ id: 'w1', host: '1.1.1.1', port: 80, country: 'US', city: 'New York', valid: true, usedBy: [] }, { id: 'w2', host: '2.2.2.2', port: 80, country: 'DE', city: 'Berlin', valid: true, usedBy: [] }] } } }, async (h) => {
    await h.shows(2);
    // 1. Unnested .call-row > button.call + sibling button.more
    const rowDom = await h.p.evaluate(() => {
      const r = document.querySelector('#calls .call-row'), c = r?.querySelector(':scope > button.call'), m = r?.querySelector(':scope > button.more');
      return { ok: !!r && !!c && !!m && !c.contains(m) && /Channel options for/.test(m.getAttribute('aria-label') || '') };
    });
    ok('.call-row renders unnested sibling button.call and button.more with channel name label', rowDom.ok, rowDom);

    // 2. Floating drawer opens as dialog, focuses #hq; Escape inside #ctx closes #ctx only and returns to .more; next Escape closes drawer and restores #toggle-side focus
    await h.p.click('#toggle-side');
    const drawerOpen = await h.p.evaluate(() => ({
      role: document.querySelector('#side').getAttribute('role'),
      modal: document.querySelector('#side').getAttribute('aria-modal'),
      exp: document.querySelector('#toggle-side').getAttribute('aria-expanded'),
      active: document.activeElement?.id,
    }));
    ok('floating Calls drawer sets dialog/modal/expanded and focuses #hq', drawerOpen.role === 'dialog' && drawerOpen.modal === 'true' && drawerOpen.exp === 'true' && drawerOpen.active === 'hq', drawerOpen);
    await h.p.click('#calls .call-row .more');
    await h.until(() => document.querySelector('#ctx').style.display === 'block');
    await h.p.keyboard.press('Escape');
    const afterCtxEsc = await h.p.evaluate(() => ({
      ctxOpen: document.querySelector('#ctx').style.display === 'block',
      sideOpen: document.querySelector('#shell').classList.contains('side-open'),
      onMore: document.activeElement?.classList?.contains('more'),
    }));
    ok('Escape while #ctx is open inside floating drawer closes only #ctx and keeps drawer open', !afterCtxEsc.ctxOpen && afterCtxEsc.sideOpen && afterCtxEsc.onMore, afterCtxEsc);
    await h.p.keyboard.press('Escape');
    const drawerClosed = await h.p.evaluate(() => ({
      open: document.querySelector('#shell').classList.contains('side-open'),
      role: document.querySelector('#side').getAttribute('role'),
      exp: document.querySelector('#toggle-side').getAttribute('aria-expanded'),
      active: document.activeElement?.id,
    }));
    ok('Escape closes floating Calls drawer, clears dialog role, and refocuses #toggle-side', !drawerClosed.open && !drawerClosed.role && drawerClosed.exp === 'false' && drawerClosed.active === 'toggle-side', drawerClosed);

    // 3. #toggle-compact and #p-mute say their state once, in their label; earshot.ui.toast does not clobber active toastUndo; earshot.ui.modal focuses close
    const uiA11y = await h.p.evaluate(() => {
      setCompact(true, false);
      const said = (q) => { const b = document.querySelector(q); return b.textContent.trim() + '|' + b.hasAttribute('aria-pressed'); };
      const cpOn = said('#toggle-compact');
      setCompact(false, false);
      const cpOff = said('#toggle-compact');
      window.__state({ muted: true });
      const muOn = said('#p-mute');
      window.__state({ muted: false }); const muOff = said('#p-mute');
      toastUndo('Archived item', () => {});
      earshot.ui.toast('Background notice');
      const undoKept = !!document.querySelector('#toast .undo');
      document.querySelector('#toast').style.display = 'none';
      earshot.ui.modal('Plug', '<p>Hi</p>');
      const modalCloseFocused = document.activeElement?.dataset?.a === 'close';
      document.querySelector('#modal [data-a="close"]').click();
      return { cpOn, cpOff, muOn, muOff, undoKept, modalCloseFocused };
    });
    ok('the compact and mute buttons say what they do next, toast preserves active Undo toast, plugin modal focuses Close', uiA11y.cpOn === 'Full view|false' && uiA11y.cpOff === 'Compact|false' && uiA11y.muOn === 'Unmute call|false' && uiA11y.muOff === 'Mute call|false' && uiA11y.undoKept && uiA11y.modalCloseFocused, uiA11y);

    // 4. Webshare roving tabindex + arrow keys + changekey/cancelkey focus
    await h.p.evaluate(() => openProxy('a1'));
    await h.until(() => document.querySelector('#modal .pxmode [data-mode="network"]'));
    await h.p.focus('#modal .pxmode [data-mode="network"]');
    await h.p.keyboard.press('ArrowRight');
    await h.until(() => document.querySelector('#modal .wslist [data-wsid]'));
    const wsCheck = await h.p.evaluate(() => ({
      tab: document.querySelector('#modal .pxmode [data-mode="webshare"]')?.getAttribute('aria-selected'),
      tabIdx0: document.querySelector('#modal .pxmode [data-mode="webshare"]')?.tabIndex,
      tabIdxNet: document.querySelector('#modal .pxmode [data-mode="network"]')?.tabIndex,
      rowTabs: [...document.querySelectorAll('#modal .wslist [data-wsid]')].map((x) => x.tabIndex),
    }));
    await h.p.focus('#modal .wslist [data-wsid]');
    const wsBefore = await h.p.evaluate(() => document.activeElement?.dataset?.wsid);
    await h.p.keyboard.press('ArrowDown');
    const wsAfter = await h.p.evaluate(() => document.activeElement?.dataset?.wsid);
    const wsMoved = !!wsBefore && !!wsAfter && wsAfter !== wsBefore;
    await h.p.click('#modal [data-ws="changekey"]');
    const keyFocused = await h.p.evaluate(() => document.activeElement?.id === 'wskey');
    await h.p.click('#modal [data-ws="cancelkey"]');
    const backFocused = await h.p.evaluate(() => document.activeElement?.dataset?.ws === 'changekey');
    await h.p.click('#modal [data-a="close"]');
    ok('Webshare proxy tabs and listbox use roving tabindex with arrow keys and key-form focus restore', wsCheck.tab === 'true' && wsCheck.tabIdx0 === 0 && wsCheck.tabIdxNet === -1 && wsCheck.rowTabs[0] === 0 && wsCheck.rowTabs[1] === -1 && wsMoved && keyFocused && backFocused, { wsCheck, wsMoved, keyFocused, backFocused });

    // 5. Settings: revert on error, live How reads work toggle, dirty vocabulary flush on leave, Sync draft & aria-disabled
    let savedVocab = null;
    await h.p.route(/\/api\/settings\?/, (r) => {
      const u = new URL(r.request().url()).searchParams;
      if (u.get('key') === 'splitLines') return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ error: 'Disk full' }) });
      if (u.get('key') === 'vocabulary') { savedVocab = u.get('value'); return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, vocabulary: u.get('value') }) }); }
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await h.p.evaluate(() => showView('settings'));
    await h.until(() => document.querySelector('#view-settings [data-set="splitLines"]') && document.querySelector('#sync-box [data-s="code"]'));
    await h.p.click('#view-settings [data-set="splitLines"]');
    await h.until(() => /Disk full/.test(document.querySelector('#view-settings .smsg')?.textContent || ''));
    const reverted = await h.p.evaluate(() => document.querySelector('#view-settings [data-set="splitLines"]').checked === true);
    await h.p.click('#view-settings [data-set="personality"]');
    await h.until(() => document.querySelector('#view-settings [data-how-row]')?.hidden === true);
    const howHid = await h.p.evaluate(() => document.querySelector('#view-settings [data-how-row]').hidden === true);
    // Sync code draft survives redraw; Sync now stays focusable via aria-disabled when busy
    await h.p.fill('#sync-box [data-s="code"]', '100.64.1.2 ABCD-EFGH');
    await h.p.evaluate(() => { document.activeElement.blur(); renderSync({ name: 'Mac', peers: [{ id: 'p1', name: 'PC', last: {} }], busy: true }); });
    const syncUi = await h.p.evaluate(() => ({
      draft: document.querySelector('#sync-box [data-s="code"]')?.value,
      nowDis: document.querySelector('#sync-box [data-s="now"]')?.disabled,
      nowAria: document.querySelector('#sync-box [data-s="now"]')?.getAttribute('aria-disabled'),
    }));
    // Dirty vocabulary flushes when leaving Settings
    await h.p.fill('#view-settings textarea[data-set="vocabulary"]', 'alpha\nbeta');
    await h.p.evaluate(() => showView('calls'));
    for (let i = 0; i < 200 && savedVocab !== 'alpha\nbeta'; i++) await h.w(50);
    ok('Settings reverts failed toggles, toggles How reads work live, flushes dirty vocabulary on leave, and Sync preserves code draft and focusable busy button', reverted && howHid && syncUi.draft === '100.64.1.2 ABCD-EFGH' && !syncUi.nowDis && syncUi.nowAria === 'true' && savedVocab === 'alpha\nbeta', { reverted, howHid, syncUi, savedVocab });
  }),
  () => page('a scroll over a chart', { recs: Array.from({ length: 60 }, (_, i) => L('w' + i, noon - 3000000 + i * 50000, 'line ' + i)), size: { width: 880, height: 600 } }, async (h) => {
    await h.shows(20); await h.p.waitForFunction(() => document.querySelector('#act').__geo);
    const top = () => h.p.evaluate(() => document.body.scrollTop), view = () => h.p.evaluate(() => !!chartView.act || !!chartView.tl);
    await h.p.evaluate(() => { const b = document.querySelector('#act').getBoundingClientRect(); document.body.scrollTop += b.top - 300; }); await h.w(100);
    const b = await h.p.evaluate(() => { const r = document.querySelector('#act').getBoundingClientRect(), c = document.querySelector('#act').closest('.card').querySelector('.head').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, hy: c.y + 8 }; });
    const was = await top();
    await h.p.mouse.move(b.x, b.hy);                                   // begins on the title, and the chart comes under the pointer
    for (let i = 0; i < 12; i++) { await h.p.mouse.wheel(0, -4); await h.p.mouse.move(b.x, b.y); await h.w(15); }
    ok('a scroll that began beside a chart goes on over it', was - await top() > 20 && !await view(), [was, await top(), await view()]);
    await h.w(400); await h.p.mouse.wheel(0, -60); await h.w(150);
    ok('one that begins on the chart still zooms it', await view(), await view());
  }),
  () => page('the floating list keeps the keyboard', { recs: base(), size: { width: 880, height: 700 } }, async (h) => {
    await h.shows(2); await h.p.click('#toggle-side'); await h.p.focus('#calls .call[data-kind="channel"], #calls .call'); await h.p.keyboard.press('Enter');
    ok('a call picked with Enter: the list closes and the keyboard is in the transcript', await h.until(() => !document.querySelector('#shell').classList.contains('side-open') && document.querySelector('#feed').contains(document.activeElement)), await h.p.evaluate(() => document.activeElement.outerHTML.slice(0, 80)));
    await h.p.click('#toggle-side'); await h.p.locator('#calls .call-row .more').first().click({ force: true }); await h.p.click('#ctx [data-a="delete"]');
    await h.until(() => dialogOpen()); ok('Delete in a row\'s menu leaves the list open behind its question', await h.p.evaluate(() => document.querySelector('#shell').classList.contains('side-open')));
    await h.p.keyboard.press('Escape');
    ok('and Cancel goes back to that row', await h.p.evaluate(() => document.querySelector('#shell').classList.contains('side-open') && document.querySelector('#side').contains(document.activeElement)), await h.p.evaluate(() => document.activeElement.outerHTML.slice(0, 80)));
    await h.p.focus('#hq'); const ends = await h.p.evaluate(() => { const fs = [...document.querySelectorAll('#side ' + POP_FOCUSABLE.split(', ').join(', #side '))].filter((x) => x.offsetParent !== null); window.__ends = [fs[0], fs.at(-1)]; fs.at(-1).focus(); return fs.length; });
    await h.p.keyboard.press('Tab'); const fwd = await h.p.evaluate(() => document.activeElement === __ends[0]); await h.p.keyboard.press('Shift+Tab');
    ok('Tab goes round inside the open list, both ways', ends > 2 && fwd && await h.p.evaluate(() => document.activeElement === __ends[1]), [ends, fwd]);
    await h.p.mouse.click(860, 690); await h.p.setViewportSize({ width: 1400, height: 800 }); await h.until(() => !sideFloats()); await h.p.focus('#hq'); await h.p.evaluate(() => toggleSide());
    ok('hiding the list on a wide window moves the keyboard to its button', await h.p.evaluate(() => document.activeElement.id === 'toggle-side'));
  }),
  () => page('what is drawn every second leaves a press alone', { recs: base() }, async (h) => {
    await h.shows(2); await h.p.evaluate(() => { const d = document.createElement('div'); d.id = 'set-models'; document.body.append(d);
      window.__html = (n, on) => `<div class="hint">${n}× real time</div><label><input type="radio" name="t" data-mlive="a" ${on === 'a' ? 'checked' : ''}></label><label><input type="radio" name="t" data-mlive="b" ${on === 'b' ? 'checked' : ''}></label>`;
      paintInline(d, __html(1, 'a')); });
    const r = await h.p.evaluate(() => { const d = document.querySelector('#set-models'), x = d.querySelector('[data-mlive="a"]'); x.focus(); paintInline(d, __html(2, 'a')); const same = document.activeElement === x && /2×/.test(d.textContent);
      d.querySelector('[data-mlive="b"]').click(); paintInline(d, __html(3, 'a')); const back = x.checked; paintInline(d, __html(4, 'b')); return { same, back, on: d.querySelector(':checked').dataset.mlive }; });
    ok('a speech model you are on stays that control while the speed changes', r.same, r);
    ok('and the one shown as chosen is the one the server uses', r.back && r.on === 'b', r);
    ok('nothing in it is replaced while it is pressed', await h.p.evaluate(() => { const d = document.querySelector('#set-models'); d.querySelector('input').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); paintInline(d, __html(5, 'b')); const held = /4×/.test(d.textContent); dispatchEvent(new PointerEvent('pointercancel')); paintInline(d, __html(5, 'b')); return held && /5×/.test(d.textContent); }));
    const box = await h.p.locator('#bars .name').first().boundingBox(); await h.p.mouse.move(box.x + 5, box.y + 5); await h.p.mouse.down();
    const kept = await h.p.evaluate(() => { const b = document.querySelector('#bars .name'), s = stats(); s.per[0].talk += 60000; renderBars(s); return b.isConnected; }); await h.p.mouse.up();
    ok('nor a name in Talk time', kept);
  }),
  () => page('boxes that float close with their page', { recs: base() }, async (h) => {
    await h.shows(2); await h.p.click('#p-status'); await h.p.evaluate(() => showView('people'));
    ok('the status box goes when you go to People, and the keyboard to its tab', await h.p.evaluate(() => document.querySelector('#pop').style.display === 'none' && document.activeElement.dataset.view === 'people'), await h.p.evaluate(() => document.activeElement.outerHTML.slice(0, 80)));
    await h.p.evaluate(() => showView('calls')); await h.p.locator('#calls .call').first().click({ button: 'right' }); await h.p.evaluate(() => showView('settings'));
    ok('and so does a row\'s menu', await h.p.evaluate(() => document.querySelector('#ctx').style.display === 'none'));
  }),
  () => page('letting go outside a dialog', { recs: base(), app: { state: { accounts: [] }, accountDetails: { creds: { email: 'someone@example.com' } }, setAccountDetails: { ok: true } } }, async (h) => {
    const open = () => h.p.evaluate(() => dialogOpen());
    await h.p.evaluate(() => openDetails('a1')); await h.p.waitForSelector('#df-email'); await h.p.fill('#df-username', 'typed');
    const b = await h.p.locator('#df-username').boundingBox(); await h.p.mouse.move(b.x + 20, b.y + 8); await h.p.mouse.down(); await h.p.mouse.move(5, 5, { steps: 4 }); await h.p.mouse.up(); await h.w(100);
    ok('selecting text out of a field doesn\'t close it, and what you typed is still there', await open() && await h.p.inputValue('#df-username') === 'typed');
    await h.p.evaluate(() => { ctApp.setAccountDetails = async () => { throw new Error('gone'); }; }); await h.p.click('#modal [data-a="save"]');
    ok('the app not answering is said', await h.until(() => /didn't work/.test(document.querySelector('#derr').textContent)) && await open());
    await h.p.mouse.click(5, 5); ok('a click beside it does close it', !await open());
    await h.p.evaluate(() => { ctApp.addAccount = async () => { throw new Error('gone'); }; return openNewAccount('signin'); }); await h.p.click('#modal [data-a="go"]');
    ok('and the button to open a sign-in page can be pressed again', await h.until(() => { const b = document.querySelector('#modal [data-a="go"]'); return b && !b.disabled && /Open the sign-in page/.test(b.textContent) && /didn't work/.test(document.querySelector('#pxymsg').textContent); }));
  }),
  () => page('a Webshare key that is wrong', { recs: base(), app: { state: { accounts: [] }, accounts: { accounts: [{ id: 'a1', label: 'One' }] }, webshare: { hasKey: true }, webshareList: { proxies: [{ id: 'x', host: '10.0.0.1', port: 1, country: 'ES', city: 'M', valid: true, usedBy: [] }] }, setWebshareKey: { error: 'Webshare refused that key.' } } }, async (h) => {
    await h.p.evaluate(() => openProxy('a1')); await h.p.waitForSelector('#modal [data-wsid]');
    await h.p.click('#modal [data-ws="changekey"]'); await h.p.fill('#wskey', 'bad'); await h.p.click('#modal [data-ws="savekey"]');
    ok('the error shows', await h.until(() => /refused/.test(document.querySelector('#modal .pnote.bad')?.textContent || '')));
    await h.p.click('#modal [data-ws="cancelkey"]'); ok('Keep the saved key goes back to the list', await h.until(() => document.querySelector('#modal [data-wsid]') && !document.querySelector('#modal .pnote.bad')), await h.p.textContent('#modal'));
  }),
  () => page('a person while the server is away', { recs: base(), people: 1, settings: { personality: false } }, async (h) => {
    h.st.people = [{ id: ALICE, name: 'Alice', names: ['Alice'], lines: 2, first: noon - 1000, last: noon }]; let up = false;
    await h.p.route(/\/api\/person\?/, (r) => up ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ lines: [{ ...L('a1', noon - 60000, 'with a call'), day: dayOf(noon), call: dayOf(noon) + C1.ch }, { ...L('a9', noon - 50000, 'without one'), day: dayOf(noon), call: null }] }) }) : r.abort());
    await h.p.evaluate(() => loadPeople().then(() => showView('people'))); await h.p.waitForSelector('#pd-retry');
    up = true; await h.p.evaluate(() => __ws.onopen());
    ok('their lines are read when it is back', await h.until(() => /without one/.test(document.querySelector('#pdetail').textContent)));
    ok('only a line that is in a call is a button', await h.p.evaluate(() => [...document.querySelectorAll('.plines .pline')].map((x) => x.tagName).join()) === 'BUTTON,DIV');
    await h.p.focus('.plines'); await h.p.keyboard.press('Home'); await h.p.keyboard.press('Enter');
    ok('Enter on a line goes to it in its call, with the keyboard', await h.until(() => curView === 'calls' && document.activeElement.matches('#feed .who.link, #feed')), await h.p.evaluate(() => document.activeElement.outerHTML.slice(0, 80)));
  }),
  () => page('colours that can be told apart', { recs: base() }, async (h) => {
    const low = await h.p.evaluate(() => {
      const lum = (c) => { const v = c.match(/[\d.]+/g).slice(0, 3).map((x) => { x /= 255; return x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; }); return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]; };
      const d = document.createElement('div'); document.body.append(d); const at = (v) => { d.style.color = `var(${v})`; return lum(getComputedStyle(d).color); }, out = [];
      for (const th of ['light', 'dark']) { document.documentElement.dataset.theme = th; for (const v of ['--sig-1', '--sig-2', '--sig-3', '--sig-good', '--fav']) { const set = getComputedStyle(d).getPropertyValue(v), a = at(v), b = at('--surface-2'), r = !set ? 0 : (Math.max(a, b) + .05) / (Math.min(a, b) + .05); if (!(r >= 3)) out.push([th, v, r]); } }
      return out; });
    ok('the meters of a read and the star in Channels have 3:1 on both themes', !low.length, low);
  }),
];
(async () => {
  browser = await chromium.launch();
  await Promise.all([0, 1, 2].map(async () => { while (tests.length) await tests.shift()(); }));
  await browser.close();
  console.log(failed ? `\n${failed} FAILED` : '\nPASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
