// The call-audio tap (page-hook.js) in a hidden browser, with tones over real WebRTC
// connections: nothing is played or transcribed, no app, no Discord, no speech model.
//   node test/hook-test.js        (HOOK=<file> tests another copy)
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const HOOK = fs.readFileSync(process.env.HOOK || path.join(__dirname, '..', 'app', 'desktop', 'page-hook.js'), 'utf8');
let failed = 0;
const ok = (name, cond, extra) => { if (cond) console.log('  ok   ' + name); else { failed++; console.log('  FAIL ' + name + ' ' + JSON.stringify(extra)); } };

function setup() {
  window.got = []; window.U1 = '111111111111111111'; window.U2 = '222222222222222222';
  addEventListener('message', (e) => { if (e.data.__dtAudio) got.push({ u: e.data.user, at: Date.now(), t: e.data.t, n: e.data.name }); if (e.data.__dtStatus) window.st = e.data.s; });
  postMessage({ __dtControl: true, enabled: true }, location.origin);
  window.wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.recent = (ms) => got.filter((x) => Date.now() - x.at < ms);
  window.until = async (f, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (f()) return true; return false; };
  // a one-way call: `sid` is the stream name (Discord's is "<user id>-<n>"), `tid` the track id
  const name = (s, sid, tid) => s.replace(/a=msid:.*\r\n/g, `a=msid:${sid} ${tid}\r\n`).replace(/(a=ssrc:\d+ msid:).*\r\n/g, `$1${sid} ${tid}\r\n`);
  window.call = async (sid, tid, before) => {
    const a = new RTCPeerConnection(), z = new RTCPeerConnection(), qa = [], qz = [];
    a.onicecandidate = (e) => e.candidate && qa.push(e.candidate); z.onicecandidate = (e) => e.candidate && qz.push(e.candidate);
    const c = new AudioContext({ sampleRate: 48000 }), o = c.createOscillator(), g = c.createGain(), d = c.createMediaStreamDestination();
    g.gain.value = 0.3; o.connect(g).connect(d); o.start(); a.addTrack(d.stream.getAudioTracks()[0], d.stream);
    await a.setLocalDescription(await a.createOffer());
    before?.(+(a.localDescription.sdp.match(/a=ssrc:(\d+)/) || [])[1]);
    await z.setRemoteDescription({ type: 'offer', sdp: name(a.localDescription.sdp, sid, tid) });
    await z.setLocalDescription(await z.createAnswer()); await a.setRemoteDescription(z.localDescription);
    for (let i = 0; i < 50 && z.connectionState !== 'connected'; i++) { await wait(100); while (qa.length) await z.addIceCandidate(qa.shift()); while (qz.length) await a.addIceCandidate(qz.shift()); }
    if (z.connectionState !== 'connected') throw new Error('no connection');
    return { a, z, close: () => { a.close(); z.close(); } };
  };
}
// Discord's own records, as the page keeps them: one person, in voice in server A, who has a nickname there and another in server B
function discord() {
  const A = '800000000000000001', C = '900000000000000001', U1 = '111111111111111111', store = (n, o) => ({ exports: { x: { getName: () => n, ...o } } });
  window.inVoice = true;
  const c = { u: store('UserStore', { getCurrentUser: () => ({ id: '999999999999999999', username: 'me' }), getUser: (i) => (i === U1 ? { username: 'alice', globalName: 'Alice' } : null) }),
    v: store('VoiceStateStore', { getAllVoiceStates: () => ({ [A]: inVoice ? { [U1]: { channelId: C } } : {} }), getVoiceStateForUser: () => ({ channelId: C }), getVoiceStatesForChannel: () => ({}) }),
    m: store('GuildMemberStore', { getNick: (g, i) => (i !== U1 ? null : g === A ? 'Mum' : 'DragonSlayer99') }) };
  window.webpackChunkdiscord_app = { push(a) { a[2]({ c }); }, pop() {} };
}
const TESTS = {
  'someone who isn\'t on screen has the name they use in the server of the call': async () => {
    postMessage({ __dtNamesInit: { [U1]: 'DragonSlayer99', [U2]: 'Bob' } }, location.origin);      // (remembered from another day, and server B)
    await call(U1 + '-5', 'tk1'); await call(U2 + '-7', 'tk3'); await until(() => got.some((x) => x.u === U1) && got.some((x) => x.u === U2)); await wait(1500);
    const name = (u) => [...new Set(recent(600).filter((x) => x.u === u).map((x) => x.n))].join();
    const mum = name(U1), bob = name(U2);                                     // (Discord says nothing about Bob: he keeps the remembered name)
    window.inVoice = false; history.replaceState(null, '', '/channels/800000000000000002/1'); await wait(4000);      // gone from voice as far as it says, and you look at server B
    const row = document.createElement('div'); row.className = 'voiceUser-x'; row.innerHTML = `<div style="background-image:url(/avatars/${U1}/a.png)"></div><span class="usernameFont-x">Mummy</span>`;
    const later = name(U1); document.body.append(row); await wait(1500);      // on screen, the name there counts
    return { ok: mum === 'Mum' && bob === 'Bob' && later === 'Mum' && name(U1) === 'Mummy', mum, bob, later, row: name(U1) };
  },
  'a new connection with the same track id is read': async () => {
    const x = await call(U1 + '-5', 'tk1'); const first = await until(() => recent(1000).length);
    const y = await call(U1 + '-5', 'tk1'); x.close(); await wait(3500);
    return { ok: first && recent(1000).length > 0, state: y.z.connectionState };
  },
  'leaving a call lets go of its readers and says so': async () => {
    const x = await call(U1 + '-5', 'tk1'); await until(() => window.st?.tracks === 1); const before = { ...window.st };
    x.close(); const gone = await until(() => window.st.pcs <= 1 && window.st.tracks === 0, 9000);   // (the sending half is a connection too)
    return { ok: before.tracks === 1 && gone && __dtHook.live.length === 0, tracks: window.st.tracks, pcs: window.st.pcs };
  },
  'a voice number from an earlier call doesn\'t rename the person': async () => {
    const old = new WebSocket('wss://x.discord.media/');
    await call(U2 + '-7', 'tk3', (ssrc) => old.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: 5, d: { ssrc, user_id: U1 } }) })));
    await until(() => got.length); await wait(4500);
    const who = [...new Set(recent(1500).map((x) => x.u))];
    return { ok: who.length === 1 && who[0] === U2, who };
  },
  'an unnamed track is not misattributed by a stale earlier SSRC': async () => {
    const old = new WebSocket('wss://x.discord.media/');
    await call('unknown-stream', 'tk-anon', (ssrc) => old.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: 5, d: { ssrc, user_id: U1 } }) })));
    await wait(3500);
    return { ok: got.filter((x) => x.u === U1).length === 0, got: got.length };
  },
  'sound the browser paused starts again, at the right time': async () => {
    await call(U2 + '-7', 'tk3'); await until(() => got.length); await wait(300);
    const ctx = window.__ctxs.find((c) => c.__in); await ctx.suspend(); const n = got.length; await wait(2600);
    const back = await until(() => got.length > n + 3, 5000); await wait(1500);
    const off = got.at(-1).t - got.at(-1).at; return { ok: back && Math.abs(off) < 1000, back, off, state: ctx.state };
  },
  'nothing is dated by the clock from before a pause': async () => {
    await call(U2 + '-7', 'tk3'); await until(() => got.length); await wait(1200);
    const ctx = window.__ctxs.find((c) => c.__in), real = ctx.resume.bind(ctx); ctx.resume = () => Promise.reject();   // (only something else starts it again, as a click does)
    await ctx.suspend(); await wait(4000); const n = got.length; await real(); await until(() => got.length > n + 8);
    const off = got.slice(n + 1, n + 8).map((x) => Math.round(x.t - x.at)); return { ok: off.length === 7 && off.every((x) => Math.abs(x) < 1500), off };
  },
  'after an hour asleep, lines get the right time': async () => {
    await call(U2 + '-7', 'tk3'); await until(() => got.length); await wait(500);
    const off = got.at(-1).t - got.at(-1).at; return { ok: Math.abs(off) < 3000, off };
  },
};
(async () => {
  const clean = eval(HOOK.match(/const clean = (.*);.*/)[1]), cutName = clean('x'.repeat(59) + '\u{1F600}');
  ok('a long name is never cut in the middle of an emoji', cutName === 'x'.repeat(59), cutName);
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('x'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', ...require('./quiet')] });
  await Promise.all(Object.entries(TESTS).map(async ([name, fn]) => {
    let r;
    for (let i = 0; i < 4; i++) {                  // (a local connection sometimes isn't made: that says nothing about the hook)
      const p = await browser.newPage();
      await p.addInitScript(() => { window.WebSocket = class extends EventTarget {}; });
      if (/isn't on screen/.test(name)) await p.addInitScript(discord);
      if (/asleep/.test(name)) await p.addInitScript(() => { const t = performance.timeOrigin - 3600000; Object.defineProperty(performance, 'timeOrigin', { get: () => t }); });
      // (which of the page's audio contexts reads the call: the one given a remote stream)
      await p.addInitScript(() => { window.__ctxs = []; const A = AudioContext, f = A.prototype.createMediaStreamSource; window.AudioContext = class extends A { constructor(...a) { super(...a); __ctxs.push(this); } }; A.prototype.createMediaStreamSource = function (s) { this.__in = true; return f.call(this, s); }; });
      await p.addInitScript(HOOK);
      await p.goto(`http://127.0.0.1:${srv.address().port}/`); await p.evaluate(setup);
      r = await p.evaluate(fn).catch((e) => ({ ok: false, error: e.message })); await p.close();
      if (!/no connection/.test(r.error || '')) break;
    }
    ok(name, r.ok, r);
  }));
  // the audio-thread code on its own: a track that pauses with a piece half full
  let Capture; const sent = [], sound = (v) => [[new Float32Array(128).fill(v)]];
  const thread = { currentTime: 0, sampleRate: 16000, Float32Array, Int16Array, Math, registerProcessor: (_n, C) => { Capture = C; }, AudioWorkletProcessor: class { constructor() { this.port = { postMessage: (m) => sent.push(m) }; } } };
  require('vm').runInNewContext(/const WORKLET = `([\s\S]*?)`;/.exec(HOOK)[1], thread);
  const cap = new Capture(), feed = (v, n) => { for (let i = 0; i < n; i++) { cap.process(v === null ? [[]] : sound(v)); thread.currentTime += 128 / 16000; } };
  feed(0.3, 10); feed(null, 1000); const back = thread.currentTime; feed(0.3, 25);
  ok('speech after a pause has its own time, and what came before it is sent', sent.length === 2 && sent[0].t0 === 0 && sent[0].n === 1280 && sent[0].pcm.byteLength === 2560 && Math.abs(sent[1].t0 - back) < 1e-6 && sent[1].n === 3200, [back, sent.map((m) => [m.t0, m.n])]);
  // stereo worklet input with audio only on the right channel must not be dropped
  const sentStereo = []; const capS = new Capture();
  capS.port = { postMessage: (m) => sentStereo.push(m) };
  for (let i = 0; i < 25; i++) { capS.process([[new Float32Array(128), new Float32Array(128).fill(0.4)]]); thread.currentTime += 128 / 16000; }
  ok('worklet captures right-channel-only stereo audio', sentStereo.length === 1 && sentStereo[0].pcm && sentStereo[0].rms > 0.15, sentStereo.map((m) => ({ rms: m.rms, hasPcm: !!m.pcm })));
  // partial Discord stores and late webpack chunk must not lock out discovery
  {
    let clk = 10000; const tms = []; const stPosts = [];
    const stMake = (n, o) => ({ exports: { x: { getName: () => n, ...o } } });
    const partialCache = { a: stMake('UserStore', { getCurrentUser: () => ({ id: '999999999999999999', username: 'me' }), getUser: () => null }) };
    const w2 = { Date: class extends Date { static now() { return clk; } }, console: { error() {}, log() {} }, performance: { now: () => clk, timeOrigin: 0 },
      setInterval: (f, ms) => tms.push([f, ms, clk]), setTimeout, location: { origin: 'x', pathname: '/channels/@me' },
      document: { readyState: 'loading', querySelectorAll: () => [], addEventListener() {} }, addEventListener() {},
      postMessage: (m) => { if (m.__dtStatus) stPosts.push(m.s); }, WebSocket: class {}, URL, Blob };
    w2.window = w2; require('vm').runInNewContext(HOOK, w2);
    const step = (ms) => { for (const end = clk + ms; clk < end;) { clk += 1000; for (const t of tms) if (clk - t[2] >= t[1]) { t[2] = clk; t[0](); } } };
    step(1000); // runs before webpack exists (should NOT lock out for 15 s)
    w2.webpackChunkdiscord_app = { push(a) { a[2]({ c: partialCache }); }, pop() {} };
    step(2000); // discovers partial UserStore only
    const partialFound = w2.__dtHook.storeDiag.result === 'partial';
    partialCache.b = stMake('VoiceStateStore', { getAllVoiceStates: () => ({}), getVoiceStateForUser: () => ({ channelId: '900000000000000001' }), getVoiceStatesForChannel: () => ({}) });
    partialCache.c = stMake('SelectedChannelStore', { getVoiceChannelId: () => '900000000000000001' });
    partialCache.d = stMake('ChannelStore', { getChannel: () => ({ id: '900000000000000001', name: 'V', guild_id: '800000000000000001', type: 2 }) });
    partialCache.e = stMake('GuildStore', { getGuilds: () => ({ '800000000000000001': { id: '800000000000000001', name: 'G' } }), getGuild: () => ({ id: '800000000000000001', name: 'G' }) });
    partialCache.f = stMake('GuildChannelStore', { getChannels: () => ({ VOCAL: [{ channel: { id: '900000000000000001' } }] }) });
    step(6000);
    ok('late webpack + partial Discord stores complete discovery instead of locking out', partialFound && w2.__dtHook.storeDiag.result === 'ok' && w2.__dtHook.here() === '900000000000000001', [partialFound, w2.__dtHook.storeDiag, w2.__dtHook.here()]);
  }
  // one person, two tracks: their microphone is the one heard, whatever a stream of theirs plays
  {
    let clk = 50000; const out = [], a = HOOK.indexOf('const owner = new Map();'), b = HOOK.indexOf('async function readTrack', a);
    const c = { readers: new Map(), lastActive: new Map(), idName: new Map(), H: { chunks: 0 }, currentChannel: () => 'c', location: { origin: 'x' }, Date: { now: () => clk }, window: { postMessage: (m) => out.push(m.t) } };
    require('vm').runInNewContext(HOOK.slice(a, b) + '\nthis.emit = emit; this.gone = (e) => { readers.delete(e.trackId); releaseOwner(e); };', c);
    const add = (id, video, more = {}) => { const e = { trackId: id, userId: 'u', stream: { getVideoTracks: () => (video ? [1] : []) }, pc: { connectionState: 'connected' }, ...more }; c.readers.set(id, e); return e; };
    const heard = (...es) => { out.length = 0; for (const e of es) c.emit(e, e.trackId, {}, 0.1); clk += 200; return out.join(); };
    const cam = add('cam', true); ok('someone with their camera on, and one track, is heard', heard(cam) === 'cam', out);
    const mic = add('mic', false); ok('when their microphone comes as its own track it takes over at once', heard(mic) === 'mic', out);
    ok('and what their stream plays isn\'t written down as theirs', heard(cam, mic, cam) === 'mic', out);
    c.gone(mic); clk += 2000; ok('without it the other track is heard again', heard(cam) === 'cam', out);
    c.gone(cam); const was = add('old', false, { fromVoiceOp5: true }); heard(was); was.pc.connectionState = 'closed'; clk += 1600;
    ok('after a reconnect the new track isn\'t held back by the closed one', heard(add('new', false)) === 'new', out);
    // they leave and come back on the same connection: the old track goes out of its stream, but never ends
    for (const video of [false, true]) {
      c.readers.clear(); clk += 5000; const track = {}, left = add('left', false, { fromVoiceOp5: true, track }); let has = [track]; left.stream.getAudioTracks = () => has;
      const before = heard(left), back = add('back', video), held = heard(back); has = [];
      ok(`someone who comes back on the same connection is heard at once${video ? ', also with their camera on' : ''}`, before === 'left' && held === '' && heard(back) === 'back', [before, held, out]);
    }
  }
  // who the page says was in the call: someone who left isn't told about for days, under a name they had then
  const users = {}, timers = [], posts = [], G = '800000000000000001', C = '900000000000000001', at = (n) => String(100000000000000000n + BigInt(n));
  let clock = Date.now(), inCall = [];
  const store = (n, o) => ({ exports: { x: { getName: () => n, ...o } } });
  const cache = { a: store('UserStore', { getCurrentUser: () => ({ id: '999999999999999999', username: 'me' }), getUser: (i) => users[i] }),
    b: store('VoiceStateStore', { getAllVoiceStates: () => ({ [G]: Object.fromEntries(inCall.map((i) => [i, { channelId: C }])) }), getVoiceStateForUser: () => ({ channelId: C }), getVoiceStatesForChannel: () => Object.fromEntries(inCall.map((i) => [i, { userId: i }])) }),
    c: store('SelectedChannelStore', { getVoiceChannelId: () => C }), d: store('ChannelStore', { getChannel: () => ({ id: C, name: 'V', guild_id: G, type: 2 }) }), e: store('GuildStore', { getGuilds: () => ({ [G]: { id: G, name: 'G' } }), getGuild: () => ({ id: G, name: 'G' }) }),
    f: store('GuildMemberStore', { getNick: () => null }), g: store('GuildChannelStore', { getChannels: () => ({ VOCAL: [{ channel: { id: C } }] }) }) };
  const win = { Date: class extends Date { static now() { return clock; } }, console: { error() {}, log() {} }, performance: { now: () => clock, timeOrigin: 0 }, setInterval: (f, ms) => timers.push([f, ms, clock]), setTimeout, location: { origin: 'x', pathname: `/channels/${G}/${C}` },
    document: { readyState: 'loading', querySelectorAll: () => [], addEventListener() {} }, addEventListener() {}, postMessage: (m) => { if (m.__dtStatus) posts.push(m.s); }, WebSocket: class {}, webpackChunkdiscord_app: { push(a) { a[2]({ c: cache }); }, pop() {} }, URL, Blob };
  win.window = win; require('vm').runInNewContext(HOOK, win);
  const pass = (ms) => { for (const end = clock + ms; clock < end;) { clock += 1000; for (const t of timers) if (clock - t[2] >= t[1]) { t[2] = clock; t[0](); } } };
  users[at(1)] = { username: 'alex' }; users[at(2)] = { username: 'bo' }; inCall = [at(1), at(2)]; pass(20000);
  ok('the page says who is in the call', posts.at(-1).accounts[at(1)]?.u === 'alex' && posts.at(-1).accounts[at(2)]?.u === 'bo', posts.at(-1).accounts);
  inCall = [at(2)]; pass(20000); ok('and stops when they leave', !posts.at(-1).accounts[at(1)] && posts.at(-1).accounts[at(2)]?.u === 'bo', posts.at(-1).accounts);
  await browser.close(); srv.close();
  console.log(failed ? `\n${failed} FAILED` : '\nPASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
