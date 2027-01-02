// Example Earshot plugin: a "Questions" panel plus a mark on every question in
// the transcript. Copy this folder to start your own plugin (see PLUGINS.md).
export default function (earshot) {
  const esc = earshot.escape;
  const isQuestion = (r) => !r.bg && /\?\s*$/.test(r.text);

  // 1. Mark questions in the transcript.
  earshot.transcript.decorate((r) => (isQuestion(r) ? '<span class="q-mark">question</span>' : ''));

  // 2. A panel you can place anywhere with Edit layout.
  let body = null;
  earshot.panels.add({ id: 'questions', title: 'Questions', render: (el) => { body = el; draw(); } });

  function draw() {
    if (!body) return;
    const lines = earshot.data.lines();
    const items = [];
    lines.forEach((r, i) => {
      if (!isQuestion(r)) return;
      const who = earshot.data.speakerOf(r);
      // the first other person to speak within 20 s counts as the answer (lines are in time
      // order, so the search stops at the first line past 20 s instead of reading to the end)
      let ans = null;
      for (let j = i + 1; j < lines.length && lines[j].t - r.end < 20000; j++) {
        if (earshot.data.speakerOf(lines[j]) !== who) { ans = lines[j]; break; }
      }
      items.push(`<div class="q-item"><span class="q-who"><span class="swatch" style="background:${earshot.data.colorFor(who)}"></span>${esc(earshot.data.nameFor(who))}</span> ${esc(r.text)}
        <div class="q-ans">${ans ? `${esc(earshot.data.nameFor(earshot.data.speakerOf(ans)))}: ${esc(ans.text)}` : 'no answer yet'}</div></div>`);
    });
    const at = body.scrollTop;            // where you were reading
    body.innerHTML = items.length ? `<div class="q-list">${items.slice(-30).reverse().join('')}</div>` : '<div style="color:var(--text-muted)">No questions yet.</div>';
    body.scrollTop = at;
  }

  // 3. Keep it current.
  let soon = 0;                           // once for several lines that come together
  earshot.on('line', () => { clearTimeout(soon); soon = setTimeout(draw, 50); });
  earshot.on('call', draw);
  earshot.on('replace', () => setTimeout(draw, 1000));   // lines rewritten by the bigger model (the page swaps them within a second)
}
