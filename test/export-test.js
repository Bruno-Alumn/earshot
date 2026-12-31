// Export: transcript button (Markdown, SRT, JSON, text) and right-click a server (CSV); checks the files.
// Seeds its own made-up call, so it runs on a fresh scratch folder.
//   node test/export-test.js <scratch dir>
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os');
const SCRATCH = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'ct-export-')));
const OUT = path.join(SCRATCH, 'tx-exp');
let failed = 0;
let log = '';                    // what the server printed, shown if this breaks off
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) failed++; };

// A made-up call from a few minutes ago, today, in one server and channel.
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
const now = new Date(), day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const t0 = Math.max(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 1).getTime(), Date.now() - 10 * 60000);
const ch = { ch: '900000000000000001', chName: 'Voice 1', guild: '800000000000000001', guildName: 'Test Server' };
const recs = [
  { id: 'e000000001', t: t0, end: t0 + 2000, user: '111111111111111111', speaker: 'Alice', text: 'Hello, everyone.', ...ch },
  { id: 'e000000002', t: t0 + 3000, end: t0 + 5000, user: '222222222222222222', speaker: '=HYPERLINK("http://x","y")', text: 'Say "hi", then go.', ...ch },
  { id: 'e000000003', t: t0 + 6000, end: t0 + 8000, user: '111111111111111111', speaker: 'Alice', text: '-5 degrees outside, wow.', ...ch },
];
fs.writeFileSync(path.join(OUT, `${day}.jsonl`), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(SCRATCH, 'settings.json'), JSON.stringify({ personality: false, qaLinks: false }));

const [PORT] = require('./ports')();
(async () => {
  const py = path.join(__dirname, '..', 'server', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const srv = spawn(py, [path.join(__dirname, '..', 'server', 'server.py'), '--port', String(PORT), '--out', OUT], { cwd: path.join(__dirname, '..', 'server') });
  process.on('exit', () => srv.kill());
  srv.stdout.on('data', (d) => (log += d)); srv.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 200 && !log.includes('Dashboard:'); i++) await new Promise((r) => setTimeout(r, 300));
  const b = await chromium.launch(); const page = await b.newPage({ acceptDownloads: true, viewport: { width: 1320, height: 860 } });
  const errors = []; page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGE ERROR', e.message); });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#feed .line', { timeout: 30000 });
  const grab = async (fn) => { const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), fn()]); const p = path.join(SCRATCH, dl.suggestedFilename()); await dl.saveAs(p); return p; };
  const fromDialog = async (f) => { await page.click('#export'); await page.waitForSelector(`.modal button[data-f="${f}"]`); return grab(() => page.click(`.modal button[data-f="${f}"]`)); };

  const md = fs.readFileSync(await fromDialog('md'), 'utf8');
  ok(md.includes('Hello, everyone.') && md.includes('-5 degrees outside'), 'Markdown has the lines');

  await page.click('.srv >> nth=0', { button: 'right' }); await page.click('#ctx button[data-a="export"]');
  await page.waitForSelector('.modal button[data-f="csv"]');
  const csv = fs.readFileSync(await grab(() => page.click('.modal button[data-f="csv"]')), 'utf8');
  const rows = csv.trim().split('\n');
  ok(csv.charCodeAt(0) === 0xfeff, 'CSV starts with the UTF-8 mark (Excel reads names right)');
  ok(rows[0].replace(/^\ufeff/, '') === 'start,end,speaker,text,server,channel', `CSV header (${rows[0].slice(0, 60)})`);
  ok(rows.length - 1 === recs.length, `CSV has every line (${rows.length - 1})`);
  ok(!rows.some((r) => /,=HYPERLINK/.test(r)) && rows.some((r) => r.includes(`"'=HYPERLINK(`)), 'a speaker named like a formula stays text');
  ok(rows.some((r) => r.includes('"Say ""hi"", then go."')), 'quotes and commas are quoted');

  const srt = fs.readFileSync(await fromDialog('srt'), 'utf8');
  ok(/^1\r?\n\d\d:\d\d:\d\d,\d{3} --> \d\d:\d\d:\d\d,\d{3}/.test(srt), 'SRT starts with a numbered cue and times');
  const json = JSON.parse(fs.readFileSync(await fromDialog('json'), 'utf8'));
  ok(Array.isArray(json) && json[0]?.lines?.length === recs.length, `JSON has the call and its lines (${json[0]?.lines?.length})`);
  const txt = fs.readFileSync(await fromDialog('txt'), 'utf8');
  ok(txt.includes('Say "hi", then go.'), 'text file has the lines');
  ok(!errors.length, `no page errors ${errors.join(' | ')}`);

  await b.close();
  console.log(failed ? `\n${failed} FAILED` : '\nPASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); console.log(log.split('\n').slice(-15).join('\n')); process.exit(1); });
