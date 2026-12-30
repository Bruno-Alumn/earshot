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
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nPASS');
process.exit(failed ? 1 : 0);
