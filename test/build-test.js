// app/mac/build.sh with a small stand-in for Electron: the installed app is replaced whole or not at all.
//   node test/build-test.js        (Mac only; installs to a temporary folder, opens nothing)
const fs = require('fs'), os = require('os'), path = require('path'), { spawn, execFileSync } = require('child_process');
if (process.platform !== 'darwin') { console.log('only on a Mac'); process.exit(0); }
let failed = 0; const ok = (n, c, x) => { console.log(c ? `  ok   ${n}` : `  FAIL ${n} ${JSON.stringify(x) ?? ''}`); if (!c) failed++; };
const ROOT = path.join(__dirname, '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'build test-')), repo = path.join(tmp, 'repo'), dest = path.join(tmp, 'Applications'), bin = path.join(tmp, 'bin');
const E = path.join(repo, 'app', 'desktop', 'node_modules', 'electron'), put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const electron = (v = '9.9.9') => { put(path.join(E, 'dist', 'version'), v); put(path.join(E, 'dist', 'Electron.app', 'Contents', 'Resources', 'default_app.asar'), ''); put(path.join(E, 'path.txt'), 'x');
  put(path.join(E, 'dist', 'Electron.app', 'Contents', 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleName</key><string>Electron</string></dict></plist>'); };
const version = (v) => put(path.join(repo, 'VERSION'), v + '\n');
const installed = () => { try { return JSON.parse(fs.readFileSync(path.join(dest, 'Earshot.app', 'Contents', 'Resources', 'app', 'package.json'), 'utf8')).version; } catch { return null; } };
// (both kinds of output go to one file, in order, as in the app; said: what the app would show of it)
const cut = fs.readFileSync(path.join(ROOT, 'app', 'desktop', 'main.js'), 'utf8').match(/^function buildSaid[^]*?^}/m)[0], buildSaid = new Function('fs', cut + '; return buildSaid;')(fs); let logs = 0;
const build = (env = {}) => new Promise((r) => { const log = path.join(tmp, `log${++logs}`), fd = fs.openSync(log, 'w'); const p = spawn('/bin/zsh', [path.join(repo, 'app', 'mac', 'build.sh')], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CT_INSTALL_DIR: dest, ...env }, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd); p.on('exit', (code) => r({ code, out: fs.readFileSync(log, 'utf8'), said: buildSaid(log) })); });
const tool = (name, script) => { put(path.join(bin, name), '#!/bin/sh\n' + script); fs.chmodSync(path.join(bin, name), 0o755); };
(async () => {
  for (const f of ['build.sh', 'icon-1024.png']) { fs.mkdirSync(path.join(repo, 'app', 'mac'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'app', 'mac', f), path.join(repo, 'app', 'mac', f)); }
  put(path.join(repo, 'app', 'desktop', 'package.json'), JSON.stringify({ devDependencies: { electron: '9.9.9' } })); electron(); version('1.0.0');
  tool('npm', `echo npm >> "${tmp}/npm"; exit 1\n`);
  // (one step of the script swapped for one that fails, as on a disk that refuses it)
  const sh = path.join(repo, 'app', 'mac', 'build.sh'), whole = fs.readFileSync(sh, 'utf8');
  const but = (steps = {}) => { let t = whole; for (const [name, body] of Object.entries(steps)) { const u = t.replace(new RegExp(`^${name}\\(\\) .*$`, 'm'), () => `${name}() { ${body} }`); if (u === t) throw new Error('no step ' + name); t = u; } fs.writeFileSync(sh, t); };
  but({ move: 'false;' }); let r = await build(); ok('a first install that fails doesn\'t speak of an app you had, and leaves nothing', r.code !== 0 && /Couldn't put/.test(r.out) && !/you had/.test(r.out) && !fs.readdirSync(dest).length && !fs.existsSync(path.join(repo, 'app', 'mac', 'build')), r); but();
  r = await build(); ok('it builds and installs the app', r.code === 0 && installed() === '1.0.0', r);
  const only = () => fs.readdirSync(dest).join(); ok('and leaves nothing else there', only() === 'Earshot.app', only());
  // The disk fills up while the new app is copied in.
  version('1.0.1'); tool('cp', `for a; do last="$a"; done\ncase "$last" in "${dest}"*) mkdir -p "$last/half"; exit 1;; esac\nexec /bin/cp "$@"\n`);
  r = await build(); ok('no room for the new app: the old one is still there, whole', r.code !== 0 && installed() === '1.0.0' && only() === 'Earshot.app', [r, installed(), only()]);
  // Another build is broken off while it copies.
  tool('cp', `for a; do last="$a"; done\ncase "$last" in "${dest}"*) mkdir -p "$last/half"; kill -9 $PPID; exit 1;; esac\nexec /bin/cp "$@"\n`);
  r = await build(); ok('broken off while copying: the old one is still there', installed() === '1.0.0', [r, installed()]);
  fs.unlinkSync(path.join(bin, 'cp')); r = await build(); ok('and the next build clears up after it', r.code === 0 && installed() === '1.0.1' && only() === 'Earshot.app', [r, only()]);
  fs.renameSync(path.join(dest, 'Earshot.app'), path.join(dest, '.Earshot.old')); tool('cp', `for a; do last="$a"; done\ncase "$last" in "${dest}"*) exit 1;; esac\nexec /bin/cp "$@"\n`);
  r = await build(); ok('broken off just before the new one was in place: the old one comes back', installed() === '1.0.1', [r, installed()]); fs.unlinkSync(path.join(bin, 'cp'));
  // The new app can't be moved into place: the old one stays, and nothing is left over.
  version('1.0.2'); but({ move: 'false;' });
  r = await build(); ok('old and new change places in one step, without a moment when neither is there', r.code === 0 && installed() === '1.0.2' && only() === 'Earshot.app', [r, installed(), only()]);
  // (a disk that can't do that)
  but({ swap: 'false;', move: 'false;' }); version('1.0.3');
  r = await build(); ok('it can\'t be moved into place: the old one stays, and nothing is left over', r.code !== 0 && /still there/.test(r.out) && installed() === '1.0.2' && only() === 'Earshot.app', [r, installed(), only()]);
  but({ swap: 'false;', move: 'if [[ "$1" == *.Earshot.new ]]; then return 1; fi; zf_mv -f "$1" "$2";' }); r = await build(); ok('only the second move fails: the old one is put back', r.code !== 0 && installed() === '1.0.2' && only() === 'Earshot.app', [r, installed(), only()]);
  but({ swap: 'false;', move: 'if [[ "$1" != */Earshot.app ]]; then return 1; fi; zf_mv -f "$1" "$2";' }); r = await build();
  ok('nor can the old one be put back: it says where it is', /Couldn't put.*The next build puts it back/.test(r.said) && r.code !== 0 && /is in .*\.Earshot\.old\. The next build puts it back/.test(r.out) && !/still there|Delete it/.test(r.out) && only() === '.Earshot.old', [r, only()]);
  but({ swap: 'false;' }); tool('cp', `for a; do last="$a"; done\ncase "$last" in "${dest}"*) exit 1;; esac\nexec /bin/cp "$@"\n`); r = await build(); ok('and the next build does', installed() === '1.0.2' && /still there/.test(r.out), [r, installed()]);
  tool('cp', `for a; do last="$a"; done\ncase "$last" in "${dest}"*) mkdir -p "$last/Contents/Resources/app"; for n in 1 2 3 4 5 6; do touch "$last/Contents/Resources/app/$n"; chflags uchg "$last/Contents/Resources/app/$n"; done; exit 1;; esac\nexec /bin/cp "$@"\n`); r = await build(); execFileSync('/usr/bin/chflags', ['-R', 'nouchg', dest]);
  ok('what can\'t be deleted afterwards is said too, after the reason', r.code !== 0 && /^Couldn't put the new app in .*\.\nThe one you had is still there\.\nSome files of the new one couldn't be deleted either\. They are in .*\.Earshot\.new or .*\n$/m.test(r.out) && installed() === '1.0.2', r);
  ok('and the app shows all of that, and nothing of what rm said', /rm: /.test(r.out) && /^Couldn't put the new app in .*\. The one you had is still there\. Some files of the new one couldn't be deleted either\. They are in .*\.Earshot\.new or .*\/build\.$/.test(r.said) && !/rm:/.test(r.said), [r.said, r.out]); fs.unlinkSync(path.join(bin, 'cp'));
  // An older copy that can't be deleted stops the build: the window has to say so, or every try fails without a reason.
  const stuck = path.join(dest, '.Earshot.old', 'Contents', 'x'); put(stuck, ''); execFileSync('/usr/bin/chflags', ['uchg', stuck]); but(); r = await build(); execFileSync('/usr/bin/chflags', ['nouchg', stuck]);
  ok('an older copy that can\'t be deleted: said, with what to do, and nothing of what rm said', r.code !== 0 && /^Couldn't put the new app in .*\. The one you had is still there\. An older copy is in the way and couldn't be deleted: .*\/\.Earshot\.old\. Delete it yourself, then try again\.$/.test(r.said) && installed() === '1.0.2', [r.said, r.out]);
  r = await build(); ok('once it can be, the next build is as ever', r.code === 0 && installed() === '1.0.3' && only() === 'Earshot.app', [r, only()]); version('1.0.2'); await build(); version('1.0.3');
  but({ swap: 'false;' }); r = await build(); ok('and with two moves it works too', r.code === 0 && installed() === '1.0.3' && only() === 'Earshot.app', [r, installed(), only()]);
  but(); execFileSync('/usr/bin/chflags', ['uchg', path.join(dest, 'Earshot.app')]); version('1.0.31'); r = await build(); execFileSync('/usr/bin/chflags', ['nouchg', path.join(dest, 'Earshot.app')]);
  ok('a locked app is left as it is, and it says so', r.code !== 0 && /still there/.test(r.out) && installed() === '1.0.3' && only() === 'Earshot.app', [r, installed(), only()]);
  ok('the 250 MB it was built from are gone', !fs.existsSync(path.join(repo, 'app', 'mac', 'build')));
  version('1.0.35'); fs.symlinkSync(dest, path.join(repo, 'app', 'mac', '-happs')); r = await build({ CT_INSTALL_DIR: '-happs' });
  ok('a folder whose name starts with a dash: installed there too', r.code === 0 && installed() === '1.0.35' && only() === 'Earshot.app', [r, installed(), only()]);
  version('1.0.4'); const two = await Promise.all([build(), build()]);
  ok('two at once: one waits for the other', two.every((x) => x.code === 0) && installed() === '1.0.4' && only() === 'Earshot.app', [two, only()]);
  ok('nothing is downloaded when the right Electron is there', !fs.existsSync(path.join(tmp, 'npm')));
  fs.unlinkSync(path.join(E, 'path.txt')); version('1.0.5'); r = await build();
  ok('an Electron that was only partly unpacked is fetched again, not built in', r.code !== 0 && fs.existsSync(path.join(tmp, 'npm')) && installed() === '1.0.4', [r, installed()]);
})().catch((e) => ok('ran', false, e.message)).finally(() => { fs.rmSync(tmp, { recursive: true, force: true }); console.log(failed ? `\n${failed} FAILED` : '\nPASS'); process.exit(failed ? 1 : 0); });
