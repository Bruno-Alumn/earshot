// The window that asks what to share in Discord: what gets shared is always the picture marked as
// chosen, and only when asked to. The real page with made-up sources, in a hidden browser.
//   node test/picker-test.js        (PICKER=<folder> tests another copy of picker.html and picker.js)
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');
const PAGE = pathToFileURL(path.join(path.resolve(process.env.PICKER || path.join(__dirname, '..', 'app', 'desktop')), 'picker.html')).href;
let failed = 0;
const ok = (name, cond, extra) => { console.log((cond ? '  ok   ' : '  FAIL ') + name + (cond || extra === undefined ? '' : ' ' + JSON.stringify(extra))); if (!cond) failed++; };
const SOURCES = { app: [{ id: 'app:share', name: 'Earshot (compact view)', placeholder: 'Earshot' }, { id: 'app:dash', name: 'Earshot dashboard', placeholder: 'Earshot' }],
  screens: [{ id: 'screen:1', name: 'Entire screen' }], windows: [{ id: 'window:7', name: 'Notes' }], note: '' };
const NONE = { app: [], screens: [], windows: [], note: 'No windows to share.' };

(async () => {
  const browser = await chromium.launch({ args: require('./quiet') });
  // what was shared (null: cancelled) after `does` ran, and the picture marked as chosen
  async function open(does, sources = SOURCES) {
    const p = await browser.newPage();
    await p.addInitScript((s) => { window.got = []; window.picker = { sources: async () => s, choose: (id) => window.got.push(id) }; }, sources);
    await p.goto(PAGE); await p.waitForFunction(() => !document.querySelector('#list').textContent.includes('Loading'));
    await does(p, (id) => p.locator('.src', { hasText: id }));
    const r = await p.evaluate(() => { const names = (q) => [...document.querySelectorAll(q)].map((x) => x.querySelector('.nm span').textContent); return { got: window.got, on: names('.src.on'), pressed: names('.src[aria-pressed="true"]'), off: document.querySelector('#go').disabled }; });
    await p.close(); return r;
  }
  const key = (k) => (p) => p.keyboard.press(k);
  const is = (r, got, on) => JSON.stringify(r.got) === JSON.stringify(got) && r.on.join() === on;
  const FIRST = 'Earshot (compact view)';

  let r = await open(async () => {});
  ok('the first one is chosen to begin with, and nothing is shared yet', is(r, [], FIRST) && !r.off, r);
  ok('and a screen reader hears which one that is', r.pressed.join() === FIRST, r);
  r = await open(key('Enter')); ok('Enter shares it, once', is(r, ['app:share'], FIRST), r);
  r = await open(key('Escape')); ok('Escape shares nothing', is(r, [null], FIRST), r);

  r = await open(async (p) => { await p.locator('#cancel').focus(); await p.keyboard.press('Enter'); });
  ok('Enter on Cancel cancels: nothing is shared', is(r, [null], FIRST), r);
  r = await open(async (p, src) => { await src('Notes').focus(); await p.keyboard.press('Enter'); });
  ok('Enter on another picture chooses it and shares nothing yet', is(r, [], 'Notes') && r.pressed.join() === 'Notes', r);
  r = await open(async (p, src) => { await src('Notes').focus(); await p.keyboard.press('Enter'); await p.keyboard.press('Enter'); });
  ok('and once more shares that one', is(r, ['window:7'], 'Notes'), r);
  r = await open(async (p, src) => { await src('Entire screen').focus(); await p.keyboard.press('Space'); await p.keyboard.press('Enter'); });
  ok('the same with the space bar first', is(r, ['screen:1'], 'Entire screen'), r);
  r = await open(async (p) => { await p.locator('#go').focus(); await p.keyboard.press('Enter'); });
  ok('Enter on Share shares once', is(r, ['app:share'], FIRST), r);

  r = await open(async (p) => {
    const c = await p.context().newCDPSession(p), held = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', autoRepeat: true };
    for (let i = 0; i < 3; i++) await c.send('Input.dispatchKeyEvent', { type: 'keyDown', ...held });
  });
  ok('Enter still held down from Discord\'s own window shares nothing', is(r, [], FIRST), r);

  r = await open(async (p, src) => { await src('Notes').click(); await p.locator('#go').click(); });
  ok('a click and Share', is(r, ['window:7'], 'Notes'), r);
  r = await open((p, src) => src('dashboard').dblclick()); ok('a double click shares it', is(r, ['app:dash'], 'Earshot dashboard'), r);
  r = await open(key('Enter'), NONE); ok('nothing to share: Enter does nothing and Share is off', is(r, [], '') && r.off, r);

  // empty list without a note shows fallback copy; lang="en" and truncated-name title are set
  {
    const p = await browser.newPage();
    await p.addInitScript((s) => { window.picker = { sources: async () => s, choose() {} }; }, SOURCES);
    await p.goto(PAGE); await p.waitForFunction(() => !document.querySelector('#list').textContent.includes('Loading'));
    const meta = await p.evaluate(() => ({ lang: document.documentElement.lang, titles: [...document.querySelectorAll('.src .nm')].map((x) => x.title), focusedFirst: document.activeElement === document.querySelector('.src') }));
    ok('picker sets lang="en", focuses the first source, and sets full name title on each source', meta.lang === 'en' && meta.focusedFirst && meta.titles.includes('Earshot (compact view)') && meta.titles.includes('Notes'), meta);
    await p.close();
  }
  {
    const p = await browser.newPage();
    await p.addInitScript(() => { window.picker = { sources: async () => ({ app: [], screens: [], windows: [], note: '' }), choose() {} }; });
    await p.goto(PAGE); await p.waitForFunction(() => !document.querySelector('#list').textContent.includes('Loading'));
    const res = await p.evaluate(() => ({ text: document.querySelector('#list').textContent, off: document.querySelector('#go').disabled, status: !!document.querySelector('#list [role="status"]') }));
    ok('empty sources with no note shows role="status" fallback copy and keeps Share disabled', /Nothing available to share/.test(res.text) && res.off && res.status, res);
    await p.close();
  }
  {
    const p = await browser.newPage();
    await p.addInitScript(() => { window.picker = { sources: async () => { throw new Error('boom'); }, choose() {} }; });
    await p.goto(PAGE); await p.waitForFunction(() => !document.querySelector('#list').textContent.includes('Loading'));
    const res = await p.evaluate(() => ({ text: document.querySelector('#list').textContent, off: document.querySelector('#go').disabled, status: !!document.querySelector('#list [role="status"]') }));
    ok('sources failure clears Loading, shows role="status" error message, and keeps Share disabled', /Couldn't list screens/.test(res.text) && res.off && res.status, res);
    await p.close();
  }

  r = await open(async (p) => { await p.keyboard.press('ArrowRight'); await p.keyboard.press('Enter'); });
  ok('the right arrow goes to the next picture, and choosing it is a separate press', is(r, [], 'Earshot dashboard'), r);
  r = await open(async (p) => { await p.keyboard.press('End'); await p.keyboard.press('ArrowUp'); await p.keyboard.press('Enter'); }); ok('End, then up a row', is(r, [], 'Entire screen'), r);
  r = await open(async (p) => { await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowLeft'); await p.keyboard.press('ArrowLeft'); await p.keyboard.press('ArrowLeft'); }); ok('the arrows alone choose and share nothing', is(r, [], FIRST), r);
  {
    const p = await browser.newPage(); await p.setViewportSize({ width: 420, height: 500 });
    await p.addInitScript((s) => { window.got = []; window.n = 0; window.picker = { sources: async () => { if (!window.n++) throw new Error('boom'); return s; }, choose: (id) => window.got.push(id) }; }, { ...SOURCES, windows: [{ id: 'w', name: 'A very long window name that cannot fit under its picture', note: 'a note' }] });
    await p.goto(PAGE); await p.waitForSelector('.again');
    ok('after a failure the keyboard is on Try again', await p.evaluate(() => document.activeElement.className === 'again' && !list.hasAttribute('aria-busy')));
    await p.keyboard.press('Enter'); await p.waitForSelector('.src');
    ok('which lists them, the first one chosen and nothing shared', await p.evaluate(() => document.querySelectorAll('.src').length === 4 && !go.disabled && !got.length && document.activeElement === document.querySelector('.src.on')));
    ok('a long name with a note under it ends in an ellipsis', await p.evaluate(() => { const x = [...document.querySelectorAll('.nm span')].at(-1); return x.scrollWidth > x.clientWidth && getComputedStyle(x).textOverflow === 'ellipsis'; }));
    await p.close();
    const q = await browser.newPage(); await q.addInitScript(() => { window.got = []; window.picker = { sources: async () => { throw new Error('boom'); }, choose: (id) => window.got.push(id) }; });
    await q.goto(PAGE); await q.waitForSelector('.again'); await q.keyboard.press('Escape'); ok('Escape still cancels after a failure', await q.evaluate(() => JSON.stringify(got) === '[null]')); await q.close();
  }

  await browser.close();
  console.log(failed ? `\n${failed} FAILED` : '\nPASS'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
