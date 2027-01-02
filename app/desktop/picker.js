// Screen-share picker (runs in picker.html).
const list = document.getElementById('list');
const go = document.getElementById('go');
let chosen = null;

function card(src) {
  const b = document.createElement('button');
  b.className = 'src'; b.setAttribute('aria-pressed', 'false');
  const th = document.createElement('div'); th.className = 'th';
  if (src.thumb) { const img = document.createElement('img'); img.src = src.thumb; img.alt = ''; th.appendChild(img); }
  else th.textContent = src.placeholder || '';
  const nm = document.createElement('div'); nm.className = 'nm'; nm.title = src.name || '';
  const t = document.createElement('span'); t.textContent = src.name || ''; nm.appendChild(t);
  if (src.note) { const sm = document.createElement('small'); sm.textContent = src.note; nm.appendChild(sm); }
  b.append(th, nm);
  b.onclick = () => { document.querySelectorAll('.src').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', String(x === b)); }); chosen = src.id; go.disabled = false; };
  b.ondblclick = () => window.picker.choose(src.id);
  return b;
}

function section(title, items) {
  if (!items.length) return;
  const h = document.createElement('h2'); h.textContent = title;
  const g = document.createElement('div'); g.className = 'grid';
  items.forEach((s) => g.appendChild(card(s)));
  list.append(h, g);
}

function say(text, again) {
  const n = document.createElement('div'); n.className = 'sub'; n.setAttribute('role', 'status'); n.style.marginTop = '12px'; n.textContent = text; list.appendChild(n);
  if (!again) return;
  const b = document.createElement('button'); b.className = 'again'; b.style.marginTop = '10px'; b.textContent = 'Try again'; b.onclick = load;
  list.appendChild(b); b.focus();
}
function load() {
  chosen = null; go.disabled = true;
  list.textContent = ''; list.setAttribute('aria-busy', 'true'); say('Loading…');
  return window.picker.sources().then((s) => {
    list.textContent = '';
    section('Earshot', s?.app || []);
    section('Screens', s?.screens || []);
    section('Windows', s?.windows || []);
    const first = list.querySelector('.src');
    if (s?.note) say(s.note, !first);
    else if (!first) say('Nothing available to share right now.', true);
    if (first) { first.click(); first.focus(); }
  }).catch(() => {
    list.textContent = '';
    say("Couldn't list screens and windows.", true);
  }).finally(() => list.removeAttribute('aria-busy'));
}
load();
// The arrow keys go from picture to picture, up and down by rows. Only Enter or a click chooses one.
list.addEventListener('keydown', (e) => {
  if (!e.target.matches('.src') || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const all = [...list.querySelectorAll('.src')], i = all.indexOf(e.target), at = e.target.getBoundingClientRect();
  const row = (down) => {                 // the nearest one in the next row that way
    const far = all.map((x) => ({ x, r: x.getBoundingClientRect() })).filter(({ r }) => (down ? r.top > at.top + 1 : r.top < at.top - 1));
    const top = far.length && (down ? Math.min : Math.max)(...far.map(({ r }) => r.top));
    return far.filter(({ r }) => Math.abs(r.top - top) < 2).sort((a, b) => Math.abs(a.r.left - at.left) - Math.abs(b.r.left - at.left))[0]?.x;
  };
  const to = { ArrowRight: () => all[i + 1], ArrowLeft: () => all[i - 1], ArrowDown: () => row(true), ArrowUp: () => row(false), Home: () => all[0], End: () => all.at(-1) }[e.key];
  if (!to) return;
  e.preventDefault(); to()?.focus();
});
go.onclick = () => chosen && window.picker.choose(chosen);
document.getElementById('cancel').onclick = () => window.picker.choose(null);
// Enter shares what is chosen. On any other button (Cancel, another picture) it only presses that one,
// so nothing is shared that isn't marked as chosen. (Held down since Discord's own window: not meant for this one.)
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.picker.choose(null);
  const at = e.target.closest?.('button');
  if (e.key === 'Enter' && !e.repeat && chosen && (!at || at.classList.contains('on'))) { e.preventDefault(); window.picker.choose(chosen); }
});
