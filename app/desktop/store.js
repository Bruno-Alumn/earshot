// The app's small JSON files (accounts, settings, channel flags, auto-join stops).
// Written whole or not at all, with a copy beside each, so a crash, a full disk or a
// power cut can't leave half a file, and half a file never reads as "nothing saved".
const fs = require('fs');

function put(file, text, mode) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', mode || 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
// Returns whether it was saved. The copy (.bak) holds the same as the file, never older
// data (a removed account's saved sign-in must not live on in it).
function writeJson(file, data, { mode, indent } = {}) {
  try {
    const text = JSON.stringify(data, null, indent);
    put(file, text, mode);
    try { put(file + '.bak', text, mode); } catch {}
    return true;
  } catch { return false; }
}
// { data, state }: 'ok', 'missing' (nothing saved yet), 'backup' (the file was damaged,
// its copy was good) or 'damaged' (neither reads; the bad file is kept as .damaged).
function readJson(file, valid = (d) => !!d && typeof d === 'object') {
  const read = (f) => { const d = JSON.parse(fs.readFileSync(f, 'utf8')); if (!valid(d)) throw new Error('not what was saved'); return d; };
  try { return { data: read(file), state: 'ok' }; }
  catch (e) { if (e.code === 'ENOENT') return { data: null, state: 'missing' }; }
  try { if (!fs.existsSync(file + '.damaged')) fs.copyFileSync(file, file + '.damaged'); } catch {}
  try { return { data: read(file + '.bak'), state: 'backup' }; } catch {}
  return { data: null, state: 'damaged' };
}
const isObject = (d) => !!d && typeof d === 'object' && !Array.isArray(d);

module.exports = { writeJson, readJson, isObject };
