export const labelStatus = s => ({ active:'참여',waiting:'대기',cancelled:'퇴록',present:'출석',absent:'결석',excused:'공결',unrecorded:'미기록' }[s] || s || '');
export function choices(select, rows, value, label) {
  const prior = select.value;
  select.replaceChildren(...rows.map(r => { const o = document.createElement('option'); o.value = r[value]; o.textContent = r[label]; return o; }));
  if (rows.some(r => String(r[value]) === prior)) select.value = prior;
}
export function table(target, headers, rows) {
  const t = document.createElement('table'), head = t.createTHead().insertRow();
  headers.forEach(h => { const th = document.createElement('th'); th.textContent = h; head.append(th); });
  const body = t.createTBody();
  rows.forEach(row => { const tr = body.insertRow(); row.forEach(value => { const td = tr.insertCell(); if (value instanceof Node) td.append(value); else td.textContent = value ?? ''; }); });
  target.replaceChildren(t);
  if (!rows.length) { const p = document.createElement('p'); p.textContent = '기록이 없습니다.'; target.append(p); }
}
