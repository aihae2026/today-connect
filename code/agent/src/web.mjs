import { 준비됨, 연결저장, 폴더선택 } from "./workspace.mjs";
import { 연결확인 } from "./server.mjs";
import { 폴더연결라우트, 로컬요청 } from "./bridge.mjs";
import { 단독실행 } from "./operations.mjs";
import express from "express";
import { 동기화, 문구만들기, 삭제대기목록, 지난삭제확정, 지난삭제미루기 } from "./sync.mjs";
import { 회원명부, 클라우드동기화폴더 } from "./store.mjs";
import { 옛자격 } from "./settings.mjs";
import { 발송, 보낸기록초기화 } from "./send.mjs";
import * as state from "./state.mjs";
import { 발송금지중, 자동발송, 기본발송금지 } from "./auto.mjs";
import * as 미발송 from "./missed.mjs";
import { 설정바꾸기 } from "./settings.mjs";
import { 메모적기, 메모상한 } from "./interventions.mjs";
import { 자산경로 } from "./paths.mjs";

const 마스킹 = (p) => (p && p.length >= 4 ? "****-" + p.slice(-4) : "");

export function 화면열기(conf, 상태) {
  const app = express();
  폴더연결라우트(app, conf, 상태);
  app.use((req, res, next) => {
    if (!로컬요청(req)) return res.status(403).json({ ok: false, error: "이 PC의 프로그램 화면에서 사용해 주세요." });
    res.set("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  const post = (route, handler) => app.post(route, (req, res, next) =>
    단독실행(conf, () => handler(req, res)).catch(next));
  app.get("/api/connection", (req, res) => res.json({
    ok: true, 준비됨: 준비됨(conf), 주소: conf.기관?.주소 || "", 서버: conf.기관?.서버 || "", 이름: conf.기관?.이름 || "",
    폴더: conf.폴더?.경로 || "", 코드: conf.연결?.slug ? `${conf.화면?.포트 || 8788}.${conf.연결.토큰}` : "", 폴더선택가능: process.platform === "win32"
  }));
  post("/api/connection", async (req, res) => {
    try {
      const result = await 연결저장(conf, req.body, { verify: 연결확인 });
      상태.마지막 = null; 상태.오류 = null;
      res.json({ ok: true, ...result });
    } catch(e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  post("/api/folder/pick", async (req, res) => {
    try { res.json({ ok: true, 폴더: await 폴더선택() }); }
    catch(e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  /* 화면 파일은 실행파일 안에 함께 묶여 다닙니다 — 자산 기준으로 찾습니다(paths.mjs). */
  app.use(express.static(자산경로("web")));

  app.get("/api/state", async (req, res) => {
    try {
      const st = await state.읽기(conf);
      const 문구 = (c) => (conf.문자?.기본문구 ? 문구만들기(conf, c) : "");
      const 후보 = (상태.마지막?.후보 || []).map((c) => {
        const 키 = state.발송키(c);
        return {
          회원번호: c.회원번호, 이름: c.이름, 수업명: c.수업명, 날짜: c.날짜,
          키,
          전화뒷자리: 마스킹(c.전화번호), 보낼수있음: !!c.전화번호,
          이미보냄: !!st.보낸것?.[키], 기준시각: c.기준시각,
          /* 모의로 시험해 본 사실은 보여 주되 발송을 막지는 않는다. */
          모의보냄: !!st.모의보낸것?.[키],
          개입있음: !!c.개입있음,
          개입내용: c.개입내용 || null,
          문구: 문구(c),
        };
      });

      const 요약 = 상태.마지막?.명부요약 || {};
      const 명단있음 = Array.isArray(상태.마지막?.명단);
      const 원천 = 명단있음 ? 상태.마지막.명단 : (상태.마지막?.결합 || []);

      const 수업별 = new Map();
      const 담기 = (수업명, p) => {
        if (!수업명 || !p?.회원번호) return;
        const u = 요약[p.회원번호] || {};
        if (!수업별.has(수업명)) 수업별.set(수업명, new Map());
        수업별.get(수업명).set(p.회원번호, {
          회원번호: p.회원번호,
          이름: p.이름 || u.이름 || "",
          /* 명부에 아예 없는 번호는 '보낼 수 있다'로 치지 않는다 — 모르는 사람에게 보낼 수는 없다.
             줄이 스스로 알려 주면 그것을 믿고, 아니면 명부요약으로 판단한다. */
          수신거부: !!(p.수신거부 ?? u.수신거부),
          번호있음: !!(p.번호있음 ?? u.번호있음),
        });
      };
      for (const r of 원천) {
        if (Array.isArray(r?.사람)) for (const p of r.사람) 담기(r.수업명, p);
        else 담기(r?.수업명, r);
      }
      const 명단 = [...수업별].map(([수업명, m]) => ({ 수업명, 사람: [...m.values()] }));

      res.json({
        ok: true,
        준비됨: 준비됨(conf),
        기관: conf.기관.이름,
        폴더: conf.폴더.경로,
        /* 자료 폴더가 클라우드 동기화 폴더면 그 이름. 화면이 배너로 알린다 —
           담당자가 "이 PC 에만 있다" 고 믿은 채로 쓰는 것을 막는다. */
        클라우드폴더: 클라우드동기화폴더(conf.폴더.경로),
        옛자격: 옛자격(conf),
        마지막동기화: 상태.마지막?.마지막동기화 || null,
        출결건수: 상태.마지막?.건수 ?? null,
        명부에없음: 상태.마지막?.미상 || [],
        오류: 상태.오류,
        /* 개입 기록을 못 받았으면 그 문장을 그대로 넘긴다 — 조용히 0건으로 보이면
           담당자는 "아무도 전화 안 했구나" 로 읽는다(사실은 모르는 것이다). */
        개입오류: 상태.마지막?.개입오류 || null,
        메모상한,
        자동: 상태.자동 || null,
        /* ★ 2026-10-29 — 자동발송 대상이었는데 안 나간 결석(오늘·어제). 이월 발송은 하지 않는다.
           전화번호는 싣지 않는다(이름·수업·날짜·사유만). */
        미발송: (() => { const 오늘 = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); const s2 = structuredClone(st); 미발송.마감(s2, 오늘); return 미발송.요약(s2, 오늘); })(),
        문자: {
          사용: !!conf.문자?.사용,
          모의발송: conf.문자?.모의발송 !== false,
          발송금지중: 발송금지중(conf),
          발송금지시간: conf.문자?.발송금지시간 || { ...기본발송금지 },
          기본문구: conf.문자?.기본문구 || "",
          연결됨: !!conf.기관?.동기화키,
          자동발송: {
            /* 이 값들은 기관 관리 화면(알림 · 발송 규칙)에서 정하고 이 PC 가 받아 온다.
               여기서는 **읽기 전용**으로 보여 준다 — 고치는 곳이 둘이면 언젠가 갈린다. */
            사용: !!conf.문자?.자동발송?.사용,
            로컬정지: !!conf.문자?.자동발송?.로컬정지,
            지연분: conf.문자?.자동발송?.지연분 ?? 90,
            하루최대: conf.문자?.자동발송?.하루최대 ?? 50,
            발송금지시작: conf.문자?.발송금지시간?.시작 ?? 21,
            발송금지끝: conf.문자?.발송금지시간?.끝 ?? 8,
          },
        },
        후보, 명단,
        명단누적: 상태.마지막 ? 명단있음 : null,
        /* 서버에서 사라져 담당자 확인을 기다리는 지난 날짜 출결(sync.mjs 삭제대기). 이 PC 화면에만 나간다. */
        삭제대기: await 삭제대기목록(conf),
        삭제대기미룸: st.삭제대기미룸 || null,
      });
    } catch (e) {
      console.error("담당자 화면 상태를 만들지 못했습니다:", e.message);
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  post("/api/sync", async (req, res) => {
    try {
      if (!준비됨(conf)) throw new Error("기관 연결을 먼저 완료해 주세요.");
      if (상태.동기화) await 상태.동기화({ 전체: !!req.body?.전체 });
      else 상태.마지막 = await 동기화(conf, { 전체: !!req.body?.전체 });
      상태.오류 = null;
      res.json({ ok: true });
    } catch (e) {
      상태.오류 = { 메시지: e.message, 시각: new Date().toISOString() };
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  /* ═══ 지난 날짜 삭제 확인 (2026-10-13 PM 결정) ═══════════════════════════════
     보호는 이 파일의 다른 로컬 API 와 같다 — 위 app.use(로컬요청)가 Host(127.0.0.1/localhost:이 포트)와
     Origin(없거나 같은 출처)을 보고, post() 가 단독실행으로 동기화와 겹치지 않게 한다.
     [삭제] 는 화면이 **보여 준 키 목록**(키들)을 반드시 실어야 한다 — 본문 없는 요청이 대기 전체를
     지우지 못하게 하려는 것이다. 대기에 없는 키는 서버가 무시한다. */
  post("/api/past-deletes/confirm", async (req, res) => {
    try {
      const 키들 = req.body?.키들;
      if (!Array.isArray(키들) || !키들.length || !키들.every((k) => typeof k === "string")) {
        return res.status(400).json({ ok: false, error: "지울 줄 목록(키들)이 필요합니다." });
      }
      res.json({ ok: true, ...(await 지난삭제확정(conf, 키들)) });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });
  post("/api/past-deletes/later", async (req, res) => {
    try { res.json({ ok: true, ...(await 지난삭제미루기(conf)) }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  post("/api/settings", async (req, res) => {
    try {
      const 적용 = await 설정바꾸기(conf, req.body?.바꿀것);
      res.json({ ok: true, 적용 });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  post("/api/auto-stop", async (req, res) => {
    try {
      const 정지 = req.body?.정지 !== false;
      await 설정바꾸기(conf, { "문자.자동발송.로컬정지": 정지 });
      res.json({ ok: true, 로컬정지: 정지 });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  /* 자동발송을 기다리지 않고 지금 한 번 돌려 본다(설정이 켜져 있어야 한다). */
  post("/api/auto-now", async (req, res) => {
    try {
      const r = await 자동발송(conf, 상태);
      상태.자동 = { ...r, 시각: new Date().toISOString() };
      res.json({ ok: true, ...r });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  post("/api/memo", async (req, res) => {
    try {
      const b = req.body || {};
      const 줄 = await 메모적기(conf, {
        결석일: b.결석일, 수업명: b.수업명, 회원번호: b.회원번호,
        이름: b.이름, 메모: b.메모, 적은사람: b.적은사람,
      });
      /* 메모 본문은 응답에 되돌려 주지 않는다 — 적혔다는 사실과 시각만. 되돌려 주면
         브라우저 개발자 도구·확장이 그 내용을 한 번 더 들고 있게 된다. */
      res.json({ ok: true, 적은시각: 줄.적은시각, 회원번호: 줄.회원번호 });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  /* ① 오늘 결석 목록에서 골라 보내기 */
  post("/api/send", async (req, res) => {
    const 보낼것 = Array.isArray(req.body?.보낼것) ? req.body.보낼것 : [];
    if (!보낼것.length) return res.status(400).json({ ok: false, error: "보낼 사람을 고르지 않았습니다." });
    try {
      const 명부 = await 회원명부(conf);
      const 대상 = [];
      for (const b of 보낼것) {
        const m = 명부.get(b.회원번호);
        const content = String(b.문구 || "").trim();
        if (!m?.전화번호 || !content) continue;
        대상.push({ to: m.전화번호, content, 회원번호: b.회원번호, 이름: m.이름,
                    수업명: b.수업명 || "", 날짜: b.날짜 || "" });
      }
      if (!대상.length) return res.status(400).json({ ok: false, error: "보낼 수 있는 대상이 없습니다(전화번호 또는 문구 없음)." });
      /* 중복 차단은 send.mjs 한 곳에서 한다 — 응답의 중복건너뜀·보낸키를 화면이 그대로 쓴다. */
      const r = await 발송(conf, 대상, "직접");
      res.status(r.결과 === "실패" ? 500 : 200).json({
        ok: r.결과 !== "실패", ...r, 건너뛴수: 보낼것.length - 대상.length,
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  /* ② 임의 발송 — 결석과 무관하게 담당자가 아무나 골라 보낸다. 같은 문장이 모두에게 간다. */
  post("/api/send-free", async (req, res) => {
    const 회원번호들 = Array.isArray(req.body?.회원번호들) ? req.body.회원번호들 : [];
    const 문구 = String(req.body?.문구 || "").trim();
    const 수업명 = String(req.body?.수업명 || "");
    if (!회원번호들.length) return res.status(400).json({ ok: false, error: "받는 분을 고르지 않았습니다." });
    if (문구.length < 5) return res.status(400).json({ ok: false, error: "보낼 문장을 입력해 주십시오." });
    try {
      const 명부 = await 회원명부(conf);
      const 대상 = 회원번호들
        .map((no) => 명부.get(no))
        /* 화면에서 못 고르게 막아 두었지만 서버에서도 한 번 더 거른다 —
           수신거부는 화면 사정과 무관하게 지켜져야 한다. */
        .filter((m) => m?.전화번호 && !m.수신거부)
        .map((m) => ({ to: m.전화번호, content: 문구.replaceAll("{이름}", m.이름).replaceAll("{기관}", conf.기관.이름),
                       회원번호: m.회원번호, 이름: m.이름, 수업명 }));
      if (!대상.length) return res.status(400).json({ ok: false, error: "전화번호가 있는 대상이 없습니다." });
      /* 임의 발송은 '오늘 결석 안내'가 아니므로 중복 차단 기억에 넣지 않는다(날짜를 비워 보낸다). */
      const r = await 발송(conf, 대상, "임의");
      res.status(r.결과 === "실패" ? 500 : 200).json({
        ok: r.결과 !== "실패", ...r, 건너뛴수: 회원번호들.length - 대상.length,
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  post("/api/send-reset", async (req, res) => {
    try {
      const r = await 보낸기록초기화(conf);
      /* 목록의 배지·체크박스는 /api/state 가 파일을 다시 읽어 판단하므로 여기서 손댈 것이 없다. */
      res.json({ ok: true, ...r });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  const port = conf.화면?.포트 || 8788;
  /* 포트가 이미 쓰이고 있으면 조용히 죽지 않는다 — 무엇을 고쳐야 하는지 알려 주고 끝낸다.
     PM2 가 무한 재시작하는 것을 막기 위해 종료 코드를 남긴다. */
  const server = app.listen(port, "127.0.0.1", () => {})
    .on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        console.error(`\n담당자 화면을 열지 못했습니다 — 포트 ${port} 을 다른 프로그램이 쓰고 있습니다.`);
        console.error(`config.json 의 "화면": { "포트": ... } 를 다른 번호(예: 8790)로 바꿔 주십시오.\n`);
      } else {
        console.error("담당자 화면 오류:", e.message);
      }
      process.exit(1);
    });
  /* 시험(test/web.test.mjs)이 띄운 화면을 닫을 수 있게 서버 손잡이를 함께 돌려준다 —
     index.mjs 는 반환값을 쓰지 않으므로 동작은 그대로다. */
  app.서버 = server;
  return app;
}
