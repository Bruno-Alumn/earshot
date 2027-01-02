// The app's small JSON files (accounts, settings, channel flags, auto-join stops).
// Written whole or not at all, with a copy beside each, so a crash, a full disk or a
// power cut can't leave half a file, and half a file never reads as "nothing saved".
const fs = require('fs');

function put(file, text, mode) {
  const tmp = file + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w', mode || 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
const held = new Set();             // files that couldn't be opened, see readJson
// Returns whether it was saved, copy included. The copy (.bak) holds the same as the file, never
// older data (a removed account's saved sign-in must not live on in it, nor a call you left).
// A file that couldn't be opened is read again first: join(what is in it) returns what to save.
// Without a join, or when that returns nothing, it stays as it is. join(null): it opened, but makes no sense
// (the copy isn't used then: it can be older).
function writeJson(file, data, { mode, indent, join, valid = isObject } = {}) {
  if (held.has(file)) {
    if (!join) return false;
    const got = readJson(file, valid);
    if (held.has(file)) return false;
    if (got.state !== 'missing') data = join(got.state === 'ok' ? got.data : null);
    if (!data) { held.add(file); return false; }
  }
  try {
    const text = JSON.stringify(data, null, indent);
    put(file, text, mode);
    try { put(file + '.bak', text, mode); } catch { try { fs.unlinkSync(file + '.bak'); } catch (e) { if (e.code !== 'ENOENT') return false; } }      // (better none than an old one)
    return true;
  } catch { return false; }
}
// { data, state }: 'ok', 'missing' (nothing saved yet), 'backup' (the file was damaged,
// its copy was good) or 'damaged' (neither reads; the bad file is kept as .damaged).
// `locked`: the file itself may be fine, but another program (a virus scanner, a backup) didn't
// let go of it. Nothing is saved over it until it has been read; the copy can be an older one.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function readJson(file, valid = (d) => !!d && typeof d === 'object') {
  const read = (f) => { const d = JSON.parse(fs.readFileSync(f, 'utf8')); if (!valid(d)) throw new Error('not what was saved'); return d; };
  const tries = held.has(file) ? 1 : 5;             // (known to be held: one look, this is the thread that draws the windows)
  let locked = false;
  for (let i = 0; i < tries; i++) {
    try { const data = read(file); held.delete(file); return { data, state: 'ok' }; }
    catch (e) {
      if (e.code === 'ENOENT') { held.delete(file); return { data: null, state: 'missing' }; }
      locked = !!e.code;                               // (bad JSON has no code: asking again won't help)
      if (!locked) { held.delete(file); break; }
      if (i < tries - 1) pause(60);
    }
  }
  try { if (!fs.existsSync(file + '.damaged')) fs.copyFileSync(file, file + '.damaged'); } catch {}
  if (locked) held.add(file);
  try { return { data: read(file + '.bak'), state: 'backup', locked }; } catch {}
  return { data: null, state: 'damaged', locked };
}
const isObject = (d) => !!d && typeof d === 'object' && !Array.isArray(d);

module.exports = { writeJson, readJson, isObject };
