// Dashboard helpers, straight from server/dashboard/index.html (no browser needed):
// search highlighting, CSV cells, and which day file a line belongs to.
//   node test/dashboard-helpers-test.js
const fs = require('fs'), path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'server', 'dashboard', 'index.html'), 'utf8');

let failed = 0;
const ok = (name, cond, extra = '') => { if (cond) console.log('  ok  ' + name); else { failed++; console.log('  FAIL ' + name + (extra ? ' ' + extra : '')); } };
const eq = (name, got, want) => ok(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// Pull single-line `const name = ...;` definitions and `function name(...) {...}` blocks out of the page.
const line = (name) => { const m = html.match(new RegExp(`^const ${name} = .*$`, 'm')); if (!m) throw new Error('missing ' + name); return m[0]; };
const block = (name) => {
  const i = html.indexOf(`function ${name}(`); if (i < 0) throw new Error('missing ' + name);
  let depth = 0, j = html.indexOf('{', i);
  for (let k = j; k < html.length; k++) { if (html[k] === '{') depth++; else if (html[k] === '}' && --depth === 0) return html.slice(i, k + 1); }
  throw new Error('unclosed ' + name);
};
const src = [line('esc'), line('csvCell'), line('dayOf'), line('fileWords'), line('slug'), 'let query = "";', block('highlight'),
  'const throttles = new Map();', block('throttle'),
  'const inApp = true, desk = true, appState = {}, liveCalls = () => [];', block('statusSummary'),
  'return { statusSummary, esc, csvCell, dayOf, slug, fileWords, highlight, throttle, setQuery: (q) => { query = q; } };'].join('\n');
const H = new Function(src)();

// the server's status, in words
const said = (st) => H.statusSummary({ ext: { connected: true, discordTab: true }, ...st }).slice(0, 2).join(' ');
eq('status: a model that never loaded', said({ modelReady: false, modelError: 'x' }), 'bad Speech model not loaded');
eq('status: a model that failed while in use', said({ modelReady: true, modelError: 'x' }), 'bad Speech model failed');
eq('status: a model on its way', said({ modelReady: false }), 'warn Loading speech model');

// file names: letters of any script, no invisible characters
for (const [name, want] of [['Общий чат', 'Общий-чат'], ['雑談 1', '雑談-1'], ['Café Zoë', 'Cafe-Zoe'], ['❤️', 'call'], ['🕹️ Gaming', 'Gaming'], ['a/b\\c:d', 'abcd'], ['', 'call']]) eq('file name for ' + JSON.stringify(name), H.slug(name), want);

eq('a username keeps its dots in a file name', H.fileWords('al.ex_1/..\\x', '.'), 'al.ex_1..x');
eq('other names don\'t', H.fileWords('v1.2'), 'v12');

// highlight: matches the words, never the HTML escapes around them
H.setQuery('');
eq('no search: just escaped', H.highlight('a <b> & "c"'), 'a &lt;b&gt; &amp; &quot;c&quot;');
H.setQuery('t');
eq('a one-letter search leaves &quot; whole', H.highlight('"hit"'), '&quot;hi<mark>t</mark>&quot;');
H.setQuery('a');
eq('"a" leaves &amp; whole', H.highlight('tom & jerry'), 'tom &amp; jerry');
H.setQuery('lt');
eq('"lt" leaves &lt; whole', H.highlight('a < b'), 'a &lt; b');
H.setQuery('Go');
eq('case-insensitive, keeps the original case', H.highlight('go GO gO'), '<mark>go</mark> <mark>GO</mark> <mark>gO</mark>');
H.setQuery('a.b');
eq('regex characters are plain text', H.highlight('axb a.b'), 'axb <mark>a.b</mark>');
H.setQuery('<b>');
eq('a search for markup marks the escaped text', H.highlight('x<b>y'), 'x<mark>&lt;b&gt;</mark>y');

// CSV: formulas stay text; quotes, commas and line breaks are quoted
eq('plain cell', H.csvCell('hello'), 'hello');
eq('comma quoted', H.csvCell('a, b'), '"a, b"');
eq('quotes doubled', H.csvCell('say "hi"'), '"say ""hi"""');
eq('newline quoted', H.csvCell('a\nb'), '"a\nb"');
eq('carriage return quoted', H.csvCell('a\rb'), '"a\rb"');
eq('= formula made text', H.csvCell('=HYPERLINK("http://x","click")'), `"'=HYPERLINK(""http://x"",""click"")"`);
eq('+ formula made text', H.csvCell('+1+1'), "'+1+1");
eq('@ formula made text', H.csvCell('@SUM(A1)'), "'@SUM(A1)");
eq('- formula made text', H.csvCell('-2+3'), "'-2+3");
eq('empty and missing', H.csvCell(null) + '|' + H.csvCell(''), '|');

// dayOf: the local day a line's time falls on (as the server files it)
const t = new Date(2026, 10, 20, 23, 59, 59).getTime();
eq('just before midnight', H.dayOf(t), '2026-11-20');
eq('just after midnight', H.dayOf(t + 2000), '2026-11-21');

// throttle: the first call runs at once, a burst after it runs once more at the end, with the latest work
(async () => {
  const runs = [];
  for (let i = 0; i < 20; i++) H.throttle('k', 100, () => runs.push(i));
  eq('first call runs at once', runs.join(','), '0');
  await new Promise((r) => setTimeout(r, 160));
  eq('the burst lands once, with the last call', runs.join(','), '0,19');
  H.throttle('k2', 100, () => runs.push('other'));
  ok('keys are separate', runs.includes('other'));
  console.log(failed ? `\n${failed} FAILED` : '\nPASS');
  process.exit(failed ? 1 : 0);
})();
