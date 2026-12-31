// The app's saved files: written whole, and a damaged one is never taken for "nothing saved".
//   node test/store-test.js
const fs = require('fs'), os = require('os'), path = require('path');
const { writeJson, readJson, isObject } = require('../app/desktop/store');
let failed = 0;
const ok = (name, cond) => { console.log((cond ? '  ok   ' : '  FAIL ') + name); if (!cond) failed++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-')), f = path.join(dir, 'accounts.json');

ok('nothing saved yet', readJson(f).state === 'missing');
ok('saves', writeJson(f, [{ id: 'main' }]) && readJson(f).state === 'ok' && readJson(f).data[0].id === 'main');
ok('leaves no half-written file behind', !fs.existsSync(f + '.tmp'));
if (process.platform !== 'win32') ok('only the user can read it', (fs.statSync(f).mode & 0o077) === 0 && (fs.statSync(f + '.bak').mode & 0o077) === 0);
fs.writeFileSync(f, '[{"id": "ma');
ok('a cut-off file: the copy is used', readJson(f).state === 'backup' && readJson(f).data[0].id === 'main');
const text = (x) => { try { return fs.readFileSync(x, 'utf8'); } catch { return null; } };
ok('and the damaged one is kept', text(f + '.damaged') === '[{"id": "ma');
fs.writeFileSync(f + '.bak', '');
ok('both damaged: says so, not "missing"', readJson(f).state === 'damaged' && readJson(f).data === null);
fs.writeFileSync(f, 'null');
ok('a file holding null is damaged, not empty', readJson(f).state === 'damaged');
fs.writeFileSync(f, '[]');
ok('the wrong kind of value is damaged', readJson(f, isObject).state === 'damaged');
fs.rmSync(f + '.bak', { force: true });
writeJson(f, [{ id: 'main' }, { id: 'l1', token: 'x' }]); writeJson(f, [{ id: 'main' }]);
ok('a removed account isn\'t kept in the copy', text(f + '.bak') === text(f) && !text(f).includes('token'));
// The disk fills up half-way through a save: what was saved before is still there, whole.
const real = fs.writeFileSync, before = text(f); fs.rmSync(f + '.bak', { force: true });
fs.writeFileSync = (to, s, ...a) => { real(to, String(s).slice(0, 5), ...a); throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
let saved; try { saved = writeJson(f, [{ id: 'main' }, { id: 'l2' }]); } finally { fs.writeFileSync = real; }
ok('a save cut off half-way leaves the file as it was', saved === false && text(f) === before);
fs.mkdirSync(path.join(dir, 'd.json'));
ok('a save that can\'t be made says so', writeJson(path.join(dir, 'd.json'), {}) === false);
// Another program holds the file for a moment (a virus scanner, a backup).
const g = path.join(dir, 'sync.json'), readReal = fs.readFileSync; let held = 0;
const holding = (n, fn) => { held = n; fs.readFileSync = (p, ...a) => { if (p === g && held-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return readReal(p, ...a); }; try { return fn(); } finally { fs.readFileSync = readReal; } };
fs.writeFileSync(g, '{"a":1}');
ok('a file held for a moment is read once it is free', holding(2, () => readJson(g)).data?.a === 1);
const lk = holding(99, () => readJson(g)); ok('one that stays held says so', lk.state === 'damaged' && lk.locked === true && !lk.data);
ok('and nothing is saved over it, not even once it is free', writeJson(g, { b: 2 }) === false && text(g) === '{"a":1}');
ok('until it has been read', readJson(g).data.a === 1 && writeJson(g, { a: 1, b: 2 }) && holding(99, () => readJson(g)).state === 'backup' && holding(99, () => readJson(g)).locked);
fs.rmSync(g + '.bak'); fs.writeFileSync(g, '{"a'); ok('a cut-off one isn\'t "held"', !readJson(g).locked);
const { createSync } = require('../app/desktop/sync');
const peer = { id: 'b'.repeat(16), name: 'PC', addrs: ['127.0.0.1'], keyStore: { key: Buffer.alloc(32).toString('base64') } };
const saved0 = JSON.stringify({ installId: 'a'.repeat(16), name: 'Mac', peers: [peer], last: {} });
const mk = () => createSync({ stateFile: g, serverBase: 'http://127.0.0.1:9', port: 0 });
fs.writeFileSync(g, saved0); fs.rmSync(g + '.bak', { force: true });
const y = holding(99, () => { const s = mk(); s.rename('X'); return s; });
ok('sync: settings that can\'t be opened are left as they are', text(g) === saved0 && !!y.view().unread);
ok('and read again later, with the pairing', !y.rename('Mac 2').error && y.view().peers.length === 1 && y.installId === 'a'.repeat(16) && !y.view().unread && JSON.parse(text(g)).peers.length === 1);
// unpaired while the copy couldn't be written: held at the next start, that computer must not be back
const renameReal = fs.renameSync; fs.renameSync = (a, b) => { if (b.endsWith('.bak')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return renameReal(a, b); };
y.unpair('b'.repeat(16)); fs.renameSync = renameReal; y.stop();
const y3 = holding(99, () => mk()); ok('an unpaired computer doesn\'t come back', !y3.view().peers.length && !JSON.parse(text(g)).peers.length); y3.stop();
// the copy can be neither replaced nor removed: that is said, and the copy isn't believed later
fs.writeFileSync(g, saved0); fs.writeFileSync(g + '.bak', saved0); const y4 = mk(), unlinkReal = fs.unlinkSync, stuck = (f) => { if (String(f).endsWith('.bak')) throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
fs.renameSync = (a, b) => { stuck(b); return renameReal(a, b); }; fs.unlinkSync = (f) => { stuck(f); return unlinkReal(f); };
ok('an old copy that can\'t be replaced or removed: it says it wasn\'t saved', !!y4.unpair(peer.id).error && writeJson(g, JSON.parse(text(g))) === false);
fs.renameSync = renameReal; fs.unlinkSync = unlinkReal;
ok('and then it can be done', y4.unpair(peer.id).ok && !text(g + '.bak').includes(peer.id)); y4.stop();
fs.writeFileSync(g + '.bak', saved0); const y5 = holding(99, () => mk());
ok('a computer only in the copy isn\'t taken for paired while the settings are held', !y5.view().peers.length && !!y5.view().unread); y5.stop();
fs.writeFileSync(g, '{"a":1}'); fs.rmSync(g + '.bak', { force: true }); holding(99, () => readJson(g));
ok('held, then free: what is saved is put together with what was there', writeJson(g, { b: 2 }, { join: (d) => ({ ...d, b: 2 }) }) && text(g) === '{"a":1,"b":2}');
fs.writeFileSync(g, saved0); mk().rename('Mac 2');
fs.writeFileSync(g, text(g).slice(0, 40)); const y2 = mk();
ok('a cut-off one: the copy keeps the pairing', y2.view().peers.length === 1 && y2.installId === 'a'.repeat(16)); y2.stop();
(async () => {
// The sync port is taken when Earshot starts, and free a little later.
const net = require('net'), until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); return f(); };
const other = net.createServer(); await new Promise((r) => other.listen(0, '0.0.0.0', r)); const port = other.address().port, said = []; let changes = 0;
fs.writeFileSync(g, saved0); const y6 = createSync({ stateFile: g, serverBase: 'http://127.0.0.1:9', port, listenMs: 60, log: (t) => said.push(t), onChange: () => changes++ }); y6.start();
await until(() => y6.view().listenError); await new Promise((r) => setTimeout(r, 400));
ok('sync: its port is taken: said once, not at every try', /in use/.test(y6.view().listenError || '') && said.length === 1 && changes === 1);
await new Promise((r) => other.close(r));
ok('and it listens once the port is free', await until(() => y6.view().listening) && !y6.view().listenError);
y6.unpair(peer.id); /* (nor an error to show) */ ok('nothing to listen for without a paired computer', !y6.view().listening); y6.stop();
const busy = net.createServer(); await new Promise((r) => busy.listen(0, '0.0.0.0', r)); fs.writeFileSync(g, saved0);
const p7 = busy.address().port, y7 = createSync({ stateFile: g, serverBase: 'http://127.0.0.1:9', port: p7, listenMs: 60 }); y7.start(); await until(() => y7.view().listenError);
const p8 = createSync({ stateFile: g, serverBase: 'http://127.0.0.1:9', port: p7, listenMs: 60 }); p8.start(); await until(() => p8.view().listenError); p8.unpair(peer.id);
ok('unpaired while the port is taken: no error is left to show', !p8.view().listenError); p8.stop();
y7.stop(); await new Promise((r) => busy.close(r)); await new Promise((r) => setTimeout(r, 300)); ok('stopped: it doesn\'t start listening again', !y7.view().listening);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nPASS');
process.exit(failed ? 1 : 0);
})();
