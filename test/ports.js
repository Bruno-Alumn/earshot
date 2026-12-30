// Free ports for a test, so any suites can run side by side or straight after one another.
//   const [PORT, SITE] = require('./ports')(2);
// Each port is claimed with a file in the temp folder (another suite can't pick it between the
// check and its use) and checked by listening on it. Below the range computers use for outgoing
// connections. The claims go when the test ends; a killed test's stay
// until the temp folder is cleared (there are 10,000 ports to pick from).
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const DIR = path.join(os.tmpdir(), 'earshot-test-ports');
const mine = [];
// (a claim is never taken over, even a killed test's: two suites could both decide to, and get the same port)
function claim(port) {
  const f = path.join(DIR, String(port));
  try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); mine.push(f); return true; }
  catch (e) { if (['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) return false; throw e; }
}
// Can it be listened on, on every address a test uses? (another program, or a killed test's leftovers)
const CHECK = `const net=require('net');const go=(h)=>new Promise((r)=>{const s=net.createServer().once('error',(e)=>r(e.code==='EADDRNOTAVAIL'||e.code==='EAFNOSUPPORT')).listen(+process.argv[1],h,()=>s.close(()=>r(true)));});
(async()=>{for(const h of ['127.0.0.1','0.0.0.0','::'])if(!await go(h))process.exit(1);})()`;
const free = (port) => spawnSync(process.execPath, ['-e', CHECK, String(port)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).status === 0;
module.exports = function ports(n = 1) {
  fs.mkdirSync(DIR, { recursive: true });
  const out = [];
  for (let tries = 0; out.length < n; tries++) {
    if (tries > 500) throw new Error('no free ports for the test');
    const p = 20000 + Math.floor(Math.random() * 10000);
    if (claim(p) && free(p)) out.push(p);
  }
  return out;
};
process.on('exit', () => { for (const f of mine) try { fs.unlinkSync(f); } catch {} });
