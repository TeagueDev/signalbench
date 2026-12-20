const $ = (id) => document.getElementById(id);
const runs = { base: cases.map((r) => r[2]), candidate: cases.map((r) => r[3]) };
let key = 'candidate',
  failed = false,
  report = [];
function render() {
  const title = $(key).textContent;
  report = cases.map(([ticket, expected], i) => ({
    id: i + 1,
    ticket,
    expected,
    predicted: runs[key][i],
    pass: expected === runs[key][i],
  }));
  const n = report.filter((r) => r.pass).length;
  const rate = (100 * n) / report.length;
  $('score').textContent = rate.toFixed(1) + '%';
  $('hits').textContent = n + ' / ' + report.length;
  $('miss').textContent = report.length - n;
  $('delta').textContent = (rate > 75 ? '+' : '') + (rate - 75).toFixed(1) + ' pts vs baseline';
  $('run').textContent = title + ' · ' + $('score').textContent;
  $('bar').style.width = rate + '%';
  for (const k of Object.keys(runs)) $(k).classList.toggle('active', key === k);
  $('fail').classList.toggle('active', failed);
  const body = document.querySelector('tbody');
  body.replaceChildren();
  for (const r of report) {
    if ((failed && r.pass) || !r.ticket.toLowerCase().includes($('query').value.toLowerCase()))
      continue;
    const row = body.insertRow();
    for (const field of [
      'T' + String(r.id).padStart(2, '0'),
      r.ticket,
      r.expected,
      r.predicted || '(empty)',
    ])
      row.insertCell().textContent = field;
    const button = document.createElement('button');
    button.className = r.pass ? '' : 'bad';
    button.textContent = r.pass ? '✓ Pass  ›' : '× Fail  ›';
    button.onclick = () => {
      const d = document.querySelector('dialog');
      d.querySelector('h2').textContent = r.ticket;
      d.querySelector('p').textContent =
        'Expected ' +
        r.expected +
        '. ' +
        title +
        ' returned ' +
        (r.predicted || '(empty)') +
        '. ' +
        (r.id === 5
          ? 'Once a refund has been approved, missing funds belong with Billing.'
          : 'Scoring requires an exact queue label.');
      d.showModal();
    };
    row.insertCell().append(button);
  }
  if (!body.rows.length) {
    const c = body.insertRow().insertCell();
    c.colSpan = 5;
    c.style.display = 'table-cell';
    c.textContent = 'No tickets match these filters.';
  }
}
for (const k of ['base', 'candidate', 'custom'])
  $(k).onclick = () => {
    key = k;
    render();
  };
$('query').oninput = render;
$('fail').onclick = () => {
  failed = !failed;
  render();
};
$('load').onclick = () => $('file').click();
$('file').onchange = async (e) => {
  try {
    const f = e.target.files[0];
    if (f.size > 50000) throw Error();
    const list = JSON.parse(await f.text());
    if (
      !Array.isArray(list) ||
      list.length !== cases.length ||
      list.some((x) => typeof x !== 'string' || x.length > 80)
    )
      throw Error();
    runs.custom = list;
    $('custom').hidden = false;
    $('query').value = '';
    failed = false;
    $('error').textContent = '';
    $('custom').click();
  } catch {
    $('error').textContent = 'Choose a JSON array of 12 text labels, each at most 80 characters.';
  }
  e.target.value = '';
};
$('download').onclick = () => {
  const a = document.createElement('a');
  a.download = key + '-report.json';
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
  );
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
render();
