// 화면용 계획 상세·표식 키 (index.mjs 와 web.mjs 가 함께 쓴다 — 순환 import 를 피해 따로 둔다).
export const META_DEFERRED = 'pending_deletes.deferred_at';

/** 화면용 계획 상세(실명은 PC 안이므로 그대로, 전화번호는 계획에 없다). */
export function planDetail(plan) {
  if (!plan) return null;
  const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o?.[k]]));
  return {
    planId: plan.planId, scope: plan.scope, snapshotMissing: !!plan.snapshotMissing,
    clsNew: (plan.clsNew || []).map(c => ({ name: c.name, day: c.day, time: c.time, members: (c._members || []).length })),
    clsUpd: (plan.clsUpd || []).map(u => ({ id: u.id, name: u.rec?.name, diffs: u.diffs || [] })),
    clsDel: (plan.clsDel || []).map(d => ({ id: d.id, name: d.name })),
    memAdd: (plan.memAdd || []).map(m => pick(m, ['classId', 'className', 'memberNo', 'name'])),
    memRen: (plan.memRen || []).map(m => pick(m, ['classId', 'className', 'memberNo', 'from', 'to'])),
    memDel: (plan.memDel || []).map(m => pick(m, ['classId', 'className', 'memberNo', 'name'])),
    att: (plan.att || []).map(a => pick(a, ['classId', 'className', 'memberNo', 'name', 'date', 'from', 'to'])),
    webChanged: (plan.webChanged || []).map(w => pick(w, ['key', 'kind', 'label', 'fileValue', 'storeValue', 'snapshotValue', 'snapshotAt'])),
    bad: (plan.bad || []).map(b => (typeof b === 'string' ? b : b?.message || JSON.stringify(b))),
  };
}

