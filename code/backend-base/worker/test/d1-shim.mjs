/* D1 API 를 node:sqlite 위에 얹은 최소 구현 — control.js 를 실제 SQL 로 돌려 보기 위한 것.
   D1 의 제약을 그대로 흉내 낸다: 위치 인자(?1,?2)만 · batch 가 유일한 원자 단위. */
import { DatabaseSync } from "node:sqlite";

export function makeD1(schemaSql) {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);

  const prepare = (sql) => {
    // D1 은 ?1 ?2 형식을 쓰고 node:sqlite 는 ?N 을 그대로 지원한다.
    let bound = [];
    const stmt = {
      bind(...args) { bound = args.map((v) => (v === undefined ? null : v)); return stmt; },
      async first() {
        const s = db.prepare(sql);
        const r = s.all(...bound);
        return r.length ? r[0] : null;
      },
      async all() { return { results: db.prepare(sql).all(...bound) }; },
      /* ★ 2026-09-08 — meta 의 이름을 D1 에 맞춘다. node:sqlite 는 lastInsertRowid·changes 를
         주고 D1 은 last_row_id·changes 를 준다. 이름을 맞춰 두지 않으면 INSERT 뒤 새 id 를
         읽는 코드(interventions.js)가 **테스트에서만** undefined 를 받아, 라이브에서만 되는
         코드를 초록 테스트가 통과시킨다. */
      async run() {
        const r = db.prepare(sql).run(...bound);
        return {
          success: true,
          meta: { changes: Number(r.changes ?? 0), last_row_id: Number(r.lastInsertRowid ?? 0) },
        };
      },
      _exec() { return db.prepare(sql).run(...bound); },
    };
    return stmt;
  };

  return {
    prepare,
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => {const r=s._exec();return {success:true,meta:{changes:Number(r.changes??0),last_row_id:Number(r.lastInsertRowid??0)}};});
        db.exec("COMMIT");
        return out;
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    _raw: db,
  };
}
