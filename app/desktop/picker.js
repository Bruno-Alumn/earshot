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
  const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = src.name || ''; nm.title = src.name || '';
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

window.picker.sources().then((s) => {
  list.textContent = '';
  section('Earshot', s?.app || []);
  section('Screens', s?.screens || []);
  section('Windows', s?.windows || []);
  if (s?.note) { const n = document.createElement('div'); n.className = 'sub'; n.setAttribute('role', 'status'); n.style.marginTop = '12px'; n.textContent = s.note; list.appendChild(n); }
  else if (!list.querySelector('.src')) { const n = document.createElement('div'); n.className = 'sub'; n.setAttribute('role', 'status'); n.style.marginTop = '12px'; n.textContent = 'Nothing available to share right now.'; list.appendChild(n); }
  const first = list.querySelector('.src');
  if (first) { first.click(); first.focus(); }
}).catch(() => {
  list.textContent = '';
  const n = document.createElement('div'); n.className = 'sub'; n.setAttribute('role', 'status'); n.style.marginTop = '12px';
  n.textContent = "Couldn't list screens and windows. Close this and try again.";
  list.appendChild(n);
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
