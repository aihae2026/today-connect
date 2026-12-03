//! agent/test/pc-sync-loop.test.mjs 포팅 — 가짜 서버(axum)로 롱폴·ack 순서·429·야간·push·조회 대행·이관(C9)·정리.
#[path = "support/sync_fake.rs"]
mod fake;

use fake::Fake;
use serde_json::{json, Value};
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tc_pc::store::{open_store, random_key, BackupManager, PcStore, W};
use tc_pc::sync::{handover_digest, is_ip_blocked, retention_dated_digest, Hooks, SyncClient, SyncOptions, IP_BLOCKED_TEXT};
use tc_pc::{Clock, StoreHandle};

fn clock(s: &str) -> Clock {
    let t = chrono::DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&chrono::Utc);
    Arc::new(move || t)
}
fn day() -> Clock {
    clock("2026-10-13T03:00:00Z")
}
fn night() -> Clock {
    clock("2026-10-13T15:00:00Z")
}

struct Rig {
    srv: Fake,
    store: StoreHandle,
    backup: BackupManager,
    sync: SyncClient,
    dir: tempfile::TempDir,
}
impl Rig {
    async fn st(&self) -> tokio::sync::MutexGuard<'_, PcStore> {
        self.store.lock().await
    }
}

fn opts() -> SyncOptions {
    SyncOptions { long_poll_seconds: 1, min_poll_gap_ms: 0, min_backoff_ms: 30, max_backoff_ms: 200, auto_retention_check: false, operating_hours: (7, 22), night_sleep_ms: 80 }
}

async fn rig_with(now: Clock, bad_backup: bool, o: SyncOptions) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let srv = fake::start().await;
    let db = dir.path().join("db").join("yh.sqlite");
    let st = open_store(db.to_str().unwrap(), "yh", false).unwrap();
    st.upsert_class(&json!({ "id": "c1", "name": "수업A" }), W::src("bootstrap").rev(Some(1))).unwrap();
    st.upsert_member(&json!({ "memberNo": "0001", "name": "가상회원", "phone": "01000000001" }), W::src("bootstrap")).unwrap();
    st.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "0001", "status": "active" }), W::src("bootstrap")).unwrap();
    let bdir: PathBuf = if bad_backup {
        std::fs::write(dir.path().join("file.txt"), "x").unwrap();
        dir.path().join("file.txt").join("x")
    } else {
        dir.path().join("backup")
    };
    let store: StoreHandle = Arc::new(tokio::sync::Mutex::new(st));
    let backup = BackupManager::new(store.clone(), None, bdir.to_str().unwrap(), &random_key(), 10, now.clone());
    let sync = SyncClient::create(store.clone(), backup.clone(), &srv.url, "tcsync_test", "inst-1", now, o, Hooks::default()).unwrap();
    sync.set_log(Arc::new(|_, _| {}));
    Rig { srv, store, backup, sync, dir }
}
async fn rig() -> Rig {
    rig_with(day(), false, opts()).await
}

async fn until<F, Fut>(mut f: F, ms: u64)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let t0 = Instant::now();
    while !f().await {
        if t0.elapsed() > Duration::from_millis(ms) {
            panic!("시간 초과");
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}
fn status(r: &Rig) -> Value {
    let g = r.store.try_lock();
    match g {
        Ok(g) => r.sync.status(&g),
        Err(_) => json!({}),
    }
}
async fn status_l(r: &Rig) -> Value {
    let g = r.store.lock().await;
    r.sync.status(&g)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn longpoll_ack_order_headers() {
    let r = rig().await;
    r.sync.start();
    until(|| async { r.srv.count("/api/pc/inbox") >= 1 }, 4000).await;
    {
        let s = r.srv.s();
        assert_eq!(s.requests[0].auth.as_deref(), Some("Bearer tcsync_test"));
        assert_eq!(s.requests[0].install.as_deref(), Some("inst-1"));
        assert_eq!(s.requests.iter().find(|x| x.path == "/api/pc/inbox").unwrap().query["wait"], "1");
    }
    let t0 = Instant::now();
    // JS 처럼 두 사건을 한 번에(사이에 롱폴이 끼지 않게 잠근 채로)
    let mut g = r.srv.s();
    g.emit("attendance.set", "c1|0001|2026-10-13", json!({ "roundNo": 1, "status": "결석", "recordedAt": "2026-10-13T00:00:00.000Z", "recordedBy": "web", "rowVersion": 1 }));
    g.emit("intervention.record", "iv-1", json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "action": "유선연락", "reasons": [], "recordedBy": "담당", "recordedAt": "2026-10-13T00:00:00.000Z" }));
    drop(g);
    until(|| async { !r.srv.s().acks.is_empty() }, 4000).await;
    assert!(t0.elapsed() < Duration::from_secs(4));
    {
        let st = r.st().await;
        assert_eq!(st.get_attendance("c1", "0001", "2026-10-13").unwrap().unwrap()["status"], "결석");
        assert_eq!(st.get_intervention("iv-1").unwrap().unwrap()["action"], "유선연락");
        let ack = r.srv.s().acks[0].clone();
        let b = st.latest_backup().unwrap().unwrap();
        assert_eq!(ack["upTo"], 2);
        assert_eq!(ack["backupAt"], b["at"]);
        assert_eq!(ack["dbHash"], b["db_hash"]);
        assert!(b["ack_seq"].as_i64().unwrap() >= 2);
        assert_eq!(st.inbox_cursor().unwrap(), (2, 2));
        let s = r.sync.status(&st);
        assert!(!s["lastPollAt"].is_null() && !s["lastAckAt"].is_null());
        assert_eq!(s["inboxUnacked"], 0);
        assert_eq!(s["mode"], "day");
        assert_eq!(s["events"]["applied"], 2);
    }
    {
        let mut s = r.srv.s();
        s.events[0]["seq"] = json!(3);
        s.seq = 3;
    }
    r.srv.notify.notify_waiters();
    until(|| async { r.srv.s().acks.len() >= 2 }, 4000).await;
    {
        let st = r.st().await;
        assert_eq!(st.counts().unwrap()["attendance"], 1);
        assert_eq!(st.counts().unwrap()["operations"], 2);
    }
    r.sync.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ack_requires_backup() {
    let r = rig_with(day(), true, opts()).await;
    r.sync.start();
    r.srv.emit("attendance.set", "c1|0001|2026-10-13", json!({ "status": "출석" }));
    until(|| async { r.st().await.get_attendance("c1", "0001", "2026-10-13").unwrap().map(|a| a["status"] == "출석").unwrap_or(false) }, 4000).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(r.srv.s().acks.len(), 0);
    assert_eq!(r.st().await.inbox_cursor().unwrap(), (1, 0));
    let s = status_l(&r).await;
    assert!(!s["lastError"].is_null());
    assert!(!s["backup"]["error"].is_null());
    std::fs::remove_file(r.dir.path().join("file.txt")).unwrap();
    until(|| async { !r.srv.s().acks.is_empty() }, 6000).await;
    assert_eq!(r.srv.s().acks[0]["upTo"], 1);
    assert_eq!(r.st().await.inbox_cursor().unwrap().1, 1);
    assert!(r.backup.state().error.is_none());
    r.sync.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rate_limit_night_backoff_stop() {
    let r = rig_with(night(), false, opts()).await;
    r.srv.s().rate = Some(1);
    r.sync.start();
    until(|| async { r.srv.count("/api/pc/inbox") >= 1 }, 4000).await;
    let first = r.srv.s().requests.iter().find(|x| x.path == "/api/pc/inbox").unwrap().at;
    until(|| async { !status_l(&r).await["rateLimitedUntil"].is_null() }, 4000).await;
    until(|| async { r.srv.count("/api/pc/inbox") >= 2 }, 3000).await;
    let second = r.srv.s().requests.iter().filter(|x| x.path == "/api/pc/inbox").nth(1).unwrap().clone();
    assert!(second.at.duration_since(first) >= Duration::from_millis(900), "Retry-After 1초");
    assert_eq!(second.query["wait"], "0");
    assert_eq!(status_l(&r).await["mode"], "night");
    until(|| async { r.srv.count("/api/pc/inbox") >= 4 }, 3000).await;
    let ats: Vec<Instant> = r.srv.s().requests.iter().filter(|x| x.path == "/api/pc/inbox").skip(1).map(|x| x.at).collect();
    for w in ats.windows(2) {
        assert!(w[1].duration_since(w[0]) >= Duration::from_millis(60), "야간 간격 유지");
    }
    let t = Instant::now();
    r.sync.stop().await;
    assert!(t.elapsed() < Duration::from_millis(500), "stop 은 즉시");
    assert_eq!(status_l(&r).await["running"], false);
    // 네트워크 오류 후퇴: 닫힌 포트
    let st = open_store(":memory:", "yh", false).unwrap();
    let h: StoreHandle = Arc::new(tokio::sync::Mutex::new(st));
    let b = BackupManager::new(h.clone(), None, r.dir.path().join("b2").to_str().unwrap(), &random_key(), 10, day());
    let dead = SyncClient::create(h.clone(), b, "http://127.0.0.1:1", "", "", day(), SyncOptions { min_backoff_ms: 20, max_backoff_ms: 50, ..SyncOptions::default() }, Hooks::default()).unwrap();
    dead.set_log(Arc::new(|_, _| {}));
    dead.start();
    until(|| async { status_of(&dead, &h).await["backoffMs"].as_i64().unwrap_or(0) >= 40 }, 3000).await;
    assert!(status_of(&dead, &h).await["lastError"].as_str().unwrap().contains("연결하지 못했"));
    dead.stop().await;
}
async fn status_of(c: &SyncClient, h: &StoreHandle) -> Value {
    let g = h.lock().await;
    c.status(&g)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn push_marks_assigns_rejects_bundled_inbox() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "status": "출석" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p1", "attendance.set", "c1|0001|2026-10-13", &json!({ "status": "출석" }), &json!(1), None).unwrap();
        st.upsert_member(&json!({ "memberNo": "tmp-a", "name": "새회원" }), W::src("pc")).unwrap();
        st.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "tmp-a", "status": "active" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p2", "member.new", "tmp-a", &json!({ "tmpKey": "tmp-a", "name": "새회원" }), &Value::Null, None).unwrap();
        st.enqueue_outbox("p3", "class.upsert", "c1", &json!({ "cap": "x" }), &Value::Null, None).unwrap();
    }
    r.srv.s().push_result = Some(Arc::new(|o, _| if o["opId"] == "p3" { Some(json!({ "opId": "p3", "status": "rejected", "code": "INVALID" })) } else { None }));
    r.srv.emit("terms.put", "terms", json!({ "terms": [{ "id": "t1", "name": "2학기", "startDate": "2026-09-01", "endDate": "2026-12-20" }] }));
    let n = r.sync.push_now().await.unwrap();
    assert_eq!(n, 3);
    {
        let s = r.srv.s();
        assert_eq!(s.pushes.len(), 1);
        assert_eq!(s.pushes[0]["ops"].as_array().unwrap().iter().map(|o| o["opId"].clone()).collect::<Vec<_>>(), vec![json!("p1"), json!("p2"), json!("p3")]);
        assert_eq!(s.pushes[0]["after"], 0);
    }
    {
        let st = r.st().await;
        assert_eq!(st.pending_outbox(200).unwrap().len(), 0);
        let a = st.get_attendance("c1", "0001", "2026-10-13").unwrap().unwrap();
        assert_eq!(a["dirty"], 0);
        assert_eq!(a["server_rev"], 10);
        assert!(st.get_member("tmp-a").unwrap().is_none());
        assert_eq!(st.get_enrollment("c1", "0100").unwrap().unwrap()["status"], "active");
        assert!(st.list_conflicts(200, None).unwrap().iter().any(|c| c["field"] == "push.rejected" && c["key"] == "c1"));
        assert_eq!(r.sync.status(&st)["pushed"]["rejected"], 1);
        assert_eq!(st.term_window(Some("2026-10-13"), None).unwrap().unwrap()["termId"], "t1");
        assert_eq!(st.inbox_cursor().unwrap().0, 1);
    }
    r.sync.ack_now().await.unwrap();
    assert_eq!(r.srv.s().acks[0]["upTo"], 1);
    r.sync.push_now().await.unwrap();
    assert_eq!(r.srv.s().pushes.len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resolve_web_pushes_and_status_closed() {
    let r = rig().await;
    let id = {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-12", "status": "결석", "roundNo": 2 }), W::src("pc")).unwrap();
        st.record_conflict("c1|0001|2026-10-12", "status", &json!("결석"), &json!("출석"), Some("pc"), None).unwrap()
    };
    let res = r.sync.resolve_conflict_with_web(id).await.unwrap();
    assert_eq!(res["applied"], "attendance");
    {
        let s = r.srv.s();
        assert_eq!(s.pushes.len(), 1);
        let op = &s.pushes[0]["ops"][0];
        assert_eq!((op["kind"].clone(), op["key"].clone(), op["payload"]["status"].clone(), op["payload"]["roundNo"].clone()), (json!("attendance.set"), json!("c1|0001|2026-10-12"), json!("출석"), json!(2)));
    }
    {
        let st = r.st().await;
        assert_eq!(st.pending_outbox(200).unwrap().len(), 0);
        assert_eq!(st.get_attendance("c1", "0001", "2026-10-12").unwrap().unwrap()["dirty"], 0);
        assert_eq!(r.sync.status(&st)["conflictsOpen"], 0);
    }
    let mut other = open_store(":memory:", "yh", false).unwrap();
    other.close();
    let s = r.sync.status(&other);
    assert_eq!(s["closed"], true);
    assert_eq!(s["running"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ack_409_retry_same_upto() {
    let r = rig().await;
    r.srv.emit("attendance.set", "c1|0001|2026-10-13", json!({ "status": "출석", "roundNo": 1 }));
    r.srv.s().ack_fail = 2;
    assert_eq!(r.sync.sync_now().await.unwrap_err().code, "ACK_AHEAD");
    assert_eq!(r.st().await.inbox_cursor().unwrap().1, 1);
    assert_eq!(r.srv.s().acks.len(), 0);
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-12", "status": "결석", "roundNo": 0 }), W::src("pc")).unwrap();
        st.enqueue_outbox("p-ack", "attendance.set", "c1|0001|2026-10-12", &json!({ "status": "결석", "roundNo": 0 }), &Value::Null, None).unwrap();
    }
    let polls = r.srv.count("/api/pc/inbox");
    assert_eq!(r.sync.sync_now().await.unwrap(), 0);
    {
        let s = r.srv.s();
        assert_eq!(s.pushes.len(), 1);
        assert_eq!(s.count("/api/pc/inbox"), polls + 1);
        assert_eq!(s.ack_tries, 3);
        assert_eq!(s.acks.len(), 1);
        assert_eq!(s.acks[0]["upTo"], 1);
        assert!(!s.acks[0]["backupAt"].is_null());
    }
    assert!(status_l(&r).await["ackRetry"].is_null());
    r.sync.sync_now().await.unwrap();
    assert_eq!(r.srv.s().ack_tries, 3);
    r.srv.emit("attendance.set", "c1|0001|2026-10-11", json!({ "status": "출석", "roundNo": 2 }));
    r.srv.s().ack_fail = 1;
    assert_eq!(r.sync.sync_now().await.unwrap_err().code, "ACK_AHEAD");
    r.sync.sync_now().await.unwrap();
    assert_eq!(r.srv.s().acks.iter().map(|a| a["upTo"].clone()).collect::<Vec<_>>(), vec![json!(1), json!(2)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c1_order_bundled_inbox_before_mark() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "출석", "roundNo": 2 }), W::src("bootstrap")).unwrap();
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "결석" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p-c1", "attendance.set", "c1|0001|2026-10-07", &json!({ "roundNo": 2, "status": "결석", "prevStatus": "출석" }), &Value::Null, None).unwrap();
    }
    r.srv.emit("attendance.set", "c1|0001|2026-10-07", json!({ "roundNo": 2, "status": "공결", "recordedAt": "2026-10-13T00:00:00Z", "recordedBy": "web" }));
    r.srv.s().emit_from("conflict.notice", "c1|0001|2026-10-07", json!({ "field": "status", "webValue": "공결", "pcValue": "결석" }), "pc");
    {
        let st = r.st().await;
        st.upsert_class(&json!({ "id": "c1", "place": "PC장소" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p-c2", "class.upsert", "c1", &json!({ "place": "PC장소" }), &Value::Null, None).unwrap();
    }
    r.srv.emit("class.upsert", "c1", json!({ "place": "웹장소" }));
    r.srv.s().push_result = Some(Arc::new(|o, _| {
        let mut v = json!({ "opId": o["opId"], "status": "applied", "serverRev": "r" });
        if o["kind"] == "attendance.set" {
            v["recordedAt"] = json!("2026-10-13T05:00:00.000Z");
            v["recordedBy"] = json!("pc");
        }
        Some(v)
    }));
    r.sync.push_now().await.unwrap();
    {
        let st = r.st().await;
        let a = st.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap();
        assert_eq!(a["status"], "결석");
        assert_eq!(st.get_class("c1").unwrap().unwrap()["place"], "PC장소");
        assert_eq!((a["recorded_at"].clone(), a["recorded_by"].clone(), a["dirty"].clone()), (json!("2026-10-13T05:00:00.000Z"), json!("pc"), json!(0)));
        let cf: Vec<_> = st.list_conflicts(200, None).unwrap().into_iter().filter(|c| c["key"] == "c1|0001|2026-10-07" && c["field"] == "status").collect();
        assert_eq!(cf.len(), 1);
        assert_eq!((cf[0]["pc_value"].clone(), cf[0]["web_value"].clone(), cf[0]["chosen"].clone()), (json!("결석"), json!("공결"), json!("pc")));
        assert!(st.list_conflicts(200, None).unwrap().iter().any(|c| c["key"] == "c1" && c["field"] == "place" && c["web_value"] == "웹장소"));
        assert_eq!(st.inbox_cursor().unwrap().0, 3);
        assert_eq!(st.pending_outbox(200).unwrap().len(), 0);
    }
    r.srv.emit("attendance.set", "c1|0001|2026-10-07", json!({ "roundNo": 2, "status": "출석", "recordedBy": "web" }));
    r.sync.sync_now().await.unwrap();
    assert_eq!(r.st().await.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap()["status"], "출석");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn applied_at_seq_boundary() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "출석", "roundNo": 2 }), W::src("bootstrap")).unwrap();
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-08", "status": "출석", "roundNo": 3 }), W::src("bootstrap")).unwrap();
        for (d, n) in [("2026-10-07", 2), ("2026-10-08", 3)] {
            st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": d, "status": "결석" }), W::src("pc")).unwrap();
            st.enqueue_outbox(&format!("p-{}", d), "attendance.set", &format!("c1|0001|{}", d), &json!({ "roundNo": n, "status": "결석" }), &Value::Null, None).unwrap();
        }
    }
    r.srv.emit("attendance.set", "c1|0001|2026-10-08", json!({ "roundNo": 3, "status": "공결", "recordedBy": "web" }));
    r.srv.s().push_result = Some(Arc::new(|o, s| {
        if o["opId"] == "p-2026-10-08" && s.seq == 1 {
            s.emit("attendance.set", "c1|0001|2026-10-07", json!({ "roundNo": 2, "status": "공결", "recordedBy": "web", "recordedAt": "tW" }));
        }
        Some(json!({ "opId": o["opId"], "status": "applied", "serverRev": "tS", "recordedAt": "tS", "recordedBy": "pc", "appliedAtSeq": 1 }))
    }));
    r.sync.push_now().await.unwrap();
    let st = r.st().await;
    assert_eq!(st.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap()["status"], "공결");
    assert_eq!(st.get_attendance("c1", "0001", "2026-10-08").unwrap().unwrap()["status"], "결석");
    let cf = st.list_conflicts(200, None).unwrap();
    assert!(cf.iter().any(|c| c["key"] == "c1|0001|2026-10-08" && c["web_value"] == "공결"));
    assert!(!cf.iter().any(|c| c["key"] == "c1|0001|2026-10-07"));
    assert_eq!(st.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap()["recorded_at"], "tW");
    assert_eq!(st.pending_outbox(200).unwrap().len(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bundled_inbox_continues_only_to_first_head() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "출석", "roundNo": 2 }), W::src("bootstrap")).unwrap();
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "결석" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p-h", "attendance.set", "c1|0001|2026-10-07", &json!({ "roundNo": 2, "status": "결석" }), &Value::Null, None).unwrap();
    }
    r.srv.emit("class.upsert", "c1", json!({ "place": "웹1" }));
    r.srv.emit("class.upsert", "c1", json!({ "cap": 12 }));
    {
        let mut s = r.srv.s();
        s.push_inbox_limit = Some(1);
        s.on_inbox = Some(Box::new(|s| {
            s.emit("attendance.set", "c1|0001|2026-10-07", json!({ "roundNo": 2, "status": "공결", "recordedBy": "web", "recordedAt": "tW" }));
        }));
    }
    r.sync.push_now().await.unwrap();
    assert_eq!(r.st().await.get_class("c1").unwrap().unwrap()["cap"], 12);
    r.sync.sync_now().await.unwrap();
    let st = r.st().await;
    assert_eq!(st.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap()["status"], "공결");
    assert!(!st.list_conflicts(200, None).unwrap().iter().any(|c| c["key"] == "c1|0001|2026-10-07"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tmp_member_first_and_rejected_visible() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.upsert_member(&json!({ "memberNo": "tmp-z", "name": "새사람" }), W::src("excel")).unwrap();
        st.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "tmp-z", "status": "active" }), W::src("excel")).unwrap();
        st.enqueue_outbox("n1", "member.new", "tmp-z", &json!({ "tmpKey": "tmp-z", "name": "새사람", "classId": "c1" }), &Value::Null, None).unwrap();
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "tmp-z", "sessionDate": "2026-10-07", "status": "출석", "roundNo": 41 }), W::src("excel")).unwrap();
        st.enqueue_outbox("n2", "attendance.set", "c1|tmp-z|2026-10-07", &json!({ "roundNo": 41, "status": "출석" }), &Value::Null, None).unwrap();
    }
    r.sync.push_now().await.unwrap();
    {
        let s = r.srv.s();
        assert_eq!(s.pushes.len(), 2);
        assert_eq!(s.pushes[0]["ops"].as_array().unwrap().iter().map(|o| o["kind"].clone()).collect::<Vec<_>>(), vec![json!("member.new")]);
        assert_eq!(s.pushes[1]["ops"].as_array().unwrap().iter().map(|o| o["key"].clone()).collect::<Vec<_>>(), vec![json!("c1|0100|2026-10-07")]);
    }
    {
        let st = r.st().await;
        assert!(st.get_member("tmp-z").unwrap().is_none());
        assert_eq!(st.get_enrollment("c1", "0100").unwrap().unwrap()["status"], "active");
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-06", "status": "결석", "roundNo": 40 }), W::src("pc")).unwrap();
        st.enqueue_outbox("r1", "attendance.set", "c1|0001|2026-10-06", &json!({ "roundNo": 40, "status": "결석" }), &Value::Null, None).unwrap();
    }
    r.srv.s().push_result = Some(Arc::new(|o, _| Some(json!({ "opId": o["opId"], "status": "rejected", "code": "BAD_ROUND" }))));
    r.sync.push_now().await.unwrap();
    let st = r.st().await;
    assert_eq!(r.sync.status(&st)["pushRejectedOpen"], 1);
    assert_eq!(st.get_attendance("c1", "0001", "2026-10-06").unwrap().unwrap()["dirty"], 1);
    let rc = st.list_conflicts(200, None).unwrap().into_iter().find(|c| c["field"] == "push.rejected").unwrap();
    assert_eq!(rc["pc_value"]["kind"], "attendance.set");
    assert_eq!(rc["web_value"], "BAD_ROUND");
}

fn att_row(no: &str, d: &str, round: Value, status: &str, at: &str, by: &str) -> Value {
    json!({ "memberNo": no, "sessionDate": d, "roundNo": round, "status": status, "recordedAt": at, "recordedBy": by })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handover_pc_unsynced_then_accept_server() {
    let r = rig().await;
    r.st().await.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "결석", "roundNo": 2 }), W::src("excel")).unwrap();
    let (counts, hash) = r.srv.s().set_handover("c1", vec![json!({ "memberNo": "0001", "name": "가상회원", "status": "active" })], vec![att_row("0001", "2026-10-07", json!(2), "출석", "t1", "web")], vec![]);
    r.srv.emit("class.end", "c1", json!({ "requestedAt": "2026-10-13T01:00:00Z", "counts": counts, "hash": hash }));
    r.sync.sync_now().await.unwrap();
    {
        let st = r.st().await;
        let log = st.get_handover("c1").unwrap().unwrap();
        assert_eq!(log["status"], "mismatch");
        assert_eq!(log["counts"]["pcUnsynced"], 1);
        assert_eq!(log["counts"]["keys"], json!(["c1|0001|2026-10-07"]));
        assert_eq!(r.sync.status(&st)["handovers"]["c1"]["reason"], "pc-unsynced");
        assert_eq!(st.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap()["status"], "결석");
        assert_ne!(st.get_class("c1").unwrap().unwrap()["status"], "ended");
        assert_eq!(log["counts"]["items"][0]["pc"]["status"], "결석");
        assert_eq!(log["counts"]["items"][0]["server"]["status"], "출석");
    }
    assert_eq!(r.srv.s().handover_acks.len(), 0);
    assert!(!r.srv.s().handover["c1"].deleted);
    assert_eq!(r.sync.resolve_handover_unsynced("c1", "c1|0001|2026-10-99", "server").await.unwrap_err().code, "stale");
    let res = r.sync.resolve_handover_unsynced("c1", "c1|0001|2026-10-07", "server").await.unwrap();
    assert_eq!(res["remaining"], 0);
    assert_eq!(res["handover"], "acked");
    let st = r.st().await;
    let a = st.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap();
    assert_eq!(a["status"], "출석");
    assert_eq!(a["dirty"], 0);
    assert!(st.recent_audit(50).unwrap().iter().any(|a| a["op"] == "handover.accept-server" && a["key"] == "c1|0001|2026-10-07"));
    assert_eq!(r.srv.s().handover_acks.len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handover_pc_unsynced_repush() {
    let r = rig().await;
    r.st().await.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "결석", "roundNo": 2 }), W::src("excel")).unwrap();
    let enr = vec![json!({ "memberNo": "0001", "name": "가상회원", "status": "active" })];
    let (counts, hash) = r.srv.s().set_handover("c1", enr.clone(), vec![att_row("0001", "2026-10-07", json!(2), "출석", "t1", "web")], vec![]);
    r.srv.emit("class.end", "c1", json!({ "requestedAt": "2026-10-13T01:00:00Z", "counts": counts, "hash": hash }));
    r.sync.sync_now().await.unwrap();
    assert_eq!(r.st().await.get_handover("c1").unwrap().unwrap()["status"], "mismatch");
    r.srv.s().push_result = Some(Arc::new(move |o, s| {
        if o["kind"] == "attendance.set" {
            s.set_handover("c1", enr.clone(), vec![att_row("0001", "2026-10-07", json!(2), o["payload"]["status"].as_str().unwrap(), "tP", "pc:excel")], vec![]);
        }
        Some(json!({ "opId": o["opId"], "status": "applied", "serverRev": "tP", "recordedAt": "tP", "recordedBy": "pc:excel" }))
    }));
    let pushes = r.srv.s().pushes.len();
    let res = r.sync.resolve_handover_unsynced("c1", "c1|0001|2026-10-07", "pc").await.unwrap();
    let op = r.srv.s().pushes[pushes..].iter().flat_map(|p| p["ops"].as_array().unwrap().clone()).find(|o| o["key"] == "c1|0001|2026-10-07").unwrap();
    assert_eq!((op["kind"].clone(), op["payload"]["status"].clone(), op["payload"]["roundNo"].clone(), op["payload"]["prevStatus"].clone()), (json!("attendance.set"), json!("결석"), json!(2), json!("출석")));
    assert_eq!(res["remaining"], 0);
    let st = r.st().await;
    assert_eq!(st.get_handover("c1").unwrap().unwrap()["status"], "acked");
    assert_eq!(st.get_attendance("c1", "0001", "2026-10-07").unwrap().unwrap()["status"], "결석");
    assert!(st.recent_audit(50).unwrap().iter().any(|a| a["op"] == "handover.repush"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn query_reply_without_names() {
    let r = rig().await;
    r.st().await.record_intervention(&json!({ "id": "iv-9", "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "action": "대면", "recordedBy": "pc" }), "pc").unwrap();
    r.srv.s().queries.push(json!({ "id": "q1", "kind": "interventions", "params": { "date": "2026-10-13" } }));
    r.srv.emit("query.interventions", "q2", json!({ "queryId": "q2", "params": { "memberNo": "0001" } }));
    r.sync.sync_now().await.unwrap();
    {
        let s = r.srv.s();
        assert_eq!(s.replies.len(), 2);
        let r1 = s.replies.iter().find(|x| x["queryId"] == "q1").unwrap();
        assert_eq!(r1["payload"]["items"][0]["id"], "iv-9");
        assert!(r1["payload"]["items"][0].get("name").is_none());
        assert_eq!(s.replies.iter().find(|x| x["queryId"] == "q2").unwrap()["payload"]["items"].as_array().unwrap().len(), 1);
    }
    assert_eq!(status_l(&r).await["queriesAnswered"], 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handover_full_c9_pages_ack_and_mismatches() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.upsert_member(&json!({ "memberNo": "0002", "name": "가상둘" }), W::src("bootstrap")).unwrap();
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "출석", "recordedAt": "tA" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p1", "attendance.set", "c1|0001|2026-10-07", &json!({ "status": "출석" }), &Value::Null, None).unwrap();
    }
    let rows = vec![att_row("0001", "2026-10-06", json!(1), "결석", "t1", "web"), att_row("0002", "2026-10-06", json!(1), "출석", "t1", "web"), att_row("0001", "2026-10-07", json!(2), "출석", "tA", "pc")];
    let (_, hash) = r.srv.s().set_handover(
        "c1",
        vec![json!({ "memberNo": "0001", "name": "가상회원", "status": "active" }), json!({ "memberNo": "0002", "name": "가상둘", "status": "inactive" })],
        rows,
        vec![json!({ "memberNo": "0002", "sessionDate": "2026-10-06", "submittedAt": "t0", "method": "web" })],
    );
    r.srv.emit("class.end", "c1", json!({ "requestedAt": "2026-10-13T01:00:00Z", "requestedBy": "admin", "counts": { "attendance": 3, "enrollments": 2, "notices": 1 }, "hash": hash }));
    r.sync.sync_now().await.unwrap();
    {
        let s = r.srv.s();
        let order: Vec<&str> = s.requests.iter().map(|x| x.path.as_str()).collect();
        assert!(order.iter().position(|p| *p == "/api/pc/push").unwrap() < order.iter().position(|p| *p == "/api/pc/class/c1/handover").unwrap());
        let pages: Vec<String> = s.requests.iter().filter(|x| x.path == "/api/pc/class/c1/handover" && x.query.get("part").map(|s| s.as_str()) == Some("attendance")).map(|x| x.query["page"].clone()).collect();
        assert_eq!(pages, vec!["0", "1"]);
    }
    {
        let st = r.st().await;
        let log = st.get_handover("c1").unwrap().unwrap();
        assert_eq!(log["status"], "acked");
        assert_eq!(log["hash"], json!(hash));
        assert_eq!(log["counts"], json!({ "attendance": 3, "enrollments": 2, "notices": 1 }));
        assert_eq!(st.get_class("c1").unwrap().unwrap()["status"], "ended");
        assert_eq!(st.get_class("c1").unwrap().unwrap()["ended_at"], "2026-10-13T01:00:00Z");
        assert_eq!(st.get_attendance("c1", "0002", "2026-10-06").unwrap().unwrap()["status"], "출석");
        assert_eq!(st.get_enrollment("c1", "0002").unwrap().unwrap()["status"], "inactive");
        assert_eq!(st.class_counts("c1").unwrap()["notices"], 1);
        let s = r.srv.s();
        let ack = &s.handover_acks[0];
        assert_eq!(ack["hash"], json!(hash));
        let latest = st.latest_backup().unwrap().unwrap();
        assert!(ack["backupAt"].as_str().unwrap() <= latest["at"].as_str().unwrap());
        assert!(s.handover["c1"].deleted);
        assert_eq!(r.sync.status(&st)["handovers"]["c1"]["status"], "acked");
    }
    // 건수 불일치
    r.st().await.upsert_class(&json!({ "id": "c2", "name": "수업B" }), W::src("bootstrap")).unwrap();
    let (_, h2) = r.srv.s().set_handover("c2", vec![json!({ "memberNo": "0001", "name": "가상회원", "status": "active" })], vec![json!({ "memberNo": "0001", "sessionDate": "2026-10-01", "roundNo": 1, "status": "출석", "recordedAt": "t" })], vec![]);
    r.srv.s().handover.get_mut("c2").unwrap().counts["attendance"] = json!(2);
    r.srv.emit("class.end", "c2", json!({ "requestedAt": "2026-10-13T01:00:00Z", "counts": {}, "hash": format!("deadbeef{}", &h2[8..]) }));
    r.sync.sync_now().await.unwrap();
    {
        let st = r.st().await;
        assert_eq!(st.get_handover("c2").unwrap().unwrap()["status"], "mismatch");
        assert_eq!(r.sync.status(&st)["handovers"]["c2"]["reason"], "counts");
        assert_eq!(r.srv.s().handover_acks.iter().filter(|a| a["classId"] == "c2").count(), 0);
        assert!(!r.srv.s().handover["c2"].deleted);
        assert_eq!(r.sync.status(&st)["handoversPending"], 1);
    }
    // 전송 손상
    r.st().await.upsert_class(&json!({ "id": "c3", "name": "수업C" }), W::src("bootstrap")).unwrap();
    let (_, h3) = r.srv.s().set_handover("c3", vec![], vec![json!({ "memberNo": "0001", "sessionDate": "2026-10-02", "status": "출석", "recordedAt": "t" })], vec![]);
    let bad = format!("bad{}", &h3[3..]);
    r.srv.s().handover.get_mut("c3").unwrap().hash = bad.clone();
    r.srv.emit("class.end", "c3", json!({ "requestedAt": "2026-10-13T01:00:00Z", "counts": {}, "hash": bad }));
    r.sync.sync_now().await.unwrap();
    let st = r.st().await;
    assert_eq!(st.get_handover("c3").unwrap().unwrap()["status"], "mismatch");
    assert_eq!(r.srv.s().handover_acks.iter().filter(|a| a["classId"] == "c3").count(), 0);
    assert_eq!(st.get_class("c3").unwrap().unwrap()["status"], "active");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c9_unit_push_first() {
    let r = rig().await;
    let (_, hash) = r.srv.s().set_handover("c1", vec![json!({ "memberNo": "0001", "name": "가상회원", "status": "active" })], vec![json!({ "memberNo": "0001", "sessionDate": "2026-10-07", "roundNo": 1, "status": "출석", "recordedAt": "t" })], vec![]);
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "출석" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p1", "attendance.set", "c1|0001|2026-10-07", &json!({ "status": "출석" }), &Value::Null, None).unwrap();
        st.upsert_handover(&json!({ "classId": "c1", "status": "pending", "requestedAt": "t0", "counts": {}, "hash": hash })).unwrap();
    }
    let r0 = r.sync.process_handover_now("c1", false).await.unwrap();
    assert_eq!(r0["status"], "pending-push");
    assert_eq!(r.srv.count("/api/pc/class/c1/handover"), 0);
    // push 응답이 서버 행 시각(t)·round 1 과 같게 맞춘다
    r.srv.s().push_result = Some(Arc::new(|o, _| Some(json!({ "opId": o["opId"], "status": "applied", "serverRev": 1 }))));
    r.st().await.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-07", "status": "출석", "roundNo": 1, "recordedAt": "t" }), W::src("pc")).unwrap();
    let r1 = r.sync.process_handover_now("c1", true).await.unwrap();
    assert_eq!(r1["status"], "acked", "{}", r1);
    let s = r.srv.s();
    let order: Vec<&str> = s.requests.iter().map(|x| x.path.as_str()).collect();
    assert!(order.iter().position(|p| *p == "/api/pc/push").unwrap() < order.iter().position(|p| *p == "/api/pc/class/c1/handover").unwrap());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retention_check_merge_commit() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.upsert_member(&json!({ "memberNo": "0002", "name": "가상둘" }), W::src("bootstrap")).unwrap();
        st.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "0002", "status": "inactive" }), W::src("bootstrap")).unwrap();
    }
    let att = json!([att_row("0001", "2026-05-10", json!(1), "출석", "t1", "web"), att_row("0001", "2026-05-17", json!(2), "결석", "t2", "web")]);
    let notices = json!([{ "memberNo": "0001", "sessionDate": "2026-05-17", "submittedAt": "t3", "method": "web" }]);
    let enr = json!({ "classId": "c1", "kind": "enrollments", "rows": { "enrollments": [{ "memberNo": "0002", "status": "inactive", "createdAt": "2026-01-01T00:00:00Z" }] } });
    r.srv.s().set_retention("prop-1", vec![json!({ "classId": "c1", "month": "2026-05", "kind": "dated", "rows": { "attendance": att, "notices": notices } }), enr.clone()], false);
    r.st().await.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-05-10", "roundNo": 1, "status": "출석", "recordedAt": "t1", "recordedBy": "web" }), W::src("bootstrap")).unwrap();
    let res = r.sync.check_retention().await.unwrap();
    assert_eq!(res["ok"], true, "{}", res["buckets"]);
    assert_eq!(res["buckets"].as_array().unwrap().iter().map(|b| b["key"].clone()).collect::<Vec<_>>(), vec![json!("c1|2026-05"), json!("c1|enrollments")]);
    assert_eq!(res["buckets"][0]["pc"]["counts"], json!({ "attendance": 2, "notices": 1 }));
    {
        let st = r.st().await;
        assert_eq!(st.get_attendance("c1", "0001", "2026-05-17").unwrap().unwrap()["status"], "결석");
        assert_eq!(st.class_counts("c1").unwrap()["notices"], 1);
    }
    assert!(res["blockers"].as_array().unwrap().contains(&json!("24시간 내 백업이 없습니다.")));
    assert_eq!(r.sync.confirm_retention("prop-1").await.unwrap_err().code, "RETENTION_BLOCKED");
    assert_eq!(r.srv.s().retention_commits.len(), 0);
    assert_eq!(r.sync.confirm_retention("prop-9").await.unwrap_err().code, "RETENTION_STALE");
    r.backup.backup_now_locking().await.unwrap();
    let out = r.sync.confirm_retention("prop-1").await.unwrap();
    assert_eq!(out["runId"], "run-1");
    {
        let s = r.srv.s();
        let sent = &s.retention_commits[0];
        let mut keys: Vec<String> = sent["hashes"].as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, vec!["c1|2026-05", "c1|enrollments"]);
        assert_eq!(sent["hashes"]["c1|2026-05"], s.retention.as_ref().unwrap().buckets[0]["hash"]);
        assert!(!sent["backupAt"].is_null());
    }
    {
        let st = r.st().await;
        let log = st.list_retention().unwrap();
        assert_eq!(log[0]["proposal_id"], "prop-1");
        assert_eq!(log[0]["counts"]["attendance"], 2);
        assert_eq!(log[0]["counts"]["enrollmentsInactive"], 1);
        assert_eq!(st.attendance_rows(&json!("all"), None, None, false, false).unwrap().len(), 2);
        assert!(r.sync.status(&st)["retention"].is_null());
        st.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "0002", "status": "active" }), W::src("pc")).unwrap();
    }
    r.srv.s().set_retention("prop-2", vec![enr], false);
    let r2 = r.sync.check_retention().await.unwrap();
    assert_eq!(r2["ok"], false);
    assert_eq!(r2["buckets"][0]["pc"]["missing"], json!(["0002"]));
    assert_eq!(r.sync.confirm_retention("prop-2").await.unwrap_err().code, "RETENTION_MISMATCH");
    r.srv.s().set_retention("prop-3", vec![json!({ "classId": "c1", "month": "2026-06", "kind": "dated", "rows": { "attendance": [att_row("0001", "2026-06-01", json!(1), "출석", "x", "web")], "notices": [] } })], false);
    r.st().await.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-06-01", "roundNo": 1, "status": "출석", "recordedAt": "PC값", "recordedBy": "web" }), W::src("bootstrap")).unwrap();
    assert_eq!(r.sync.check_retention().await.unwrap()["ok"], false);
    assert_eq!(r.sync.confirm_retention("prop-3").await.unwrap_err().code, "RETENTION_MISMATCH");
    assert_eq!(r.srv.s().retention_commits.len(), 1);
    r.srv.s().set_retention("prop-4", vec![json!({ "classId": "c1", "month": "2026-05", "kind": "dated", "rows": { "attendance": att, "notices": notices } })], true);
    assert_eq!(r.sync.check_retention().await.unwrap()["ok"], true);
    let e = r.sync.confirm_retention("prop-4").await.unwrap_err();
    assert_eq!(e.code, "RETENTION_STALE");
    assert_eq!(e.extra["reason"], "window-moved");
    assert_eq!(status_l(&r).await["retention"]["rejected"]["reason"], "window-moved");
}

/// JS 저장소(openStore)로 같은 행을 넣고 만든 handoverDigest·retentionDatedDigest(tests/data/sync/digest.json, tests/gen/sync-digest.mjs) 와 같은가.
#[test]
fn digest_matches_js() {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/sync/digest.json");
    let want: Value = serde_json::from_slice(&std::fs::read(p).unwrap()).unwrap();
    let st = open_store(":memory:", "yh", false).unwrap();
    st.upsert_class(&json!({ "id": "c1", "name": "수업A" }), W::src("bootstrap")).unwrap();
    for (no, name, broken) in [("0003", "셋", 0), ("0001", "가상회원", 0), ("0002", "(이름 확인 필요)", 1)] {
        st.upsert_member(&json!({ "memberNo": no, "name": name, "nameBroken": broken }), W::src("bootstrap")).unwrap();
    }
    for (no, s) in [("0003", "waiting"), ("0001", "active"), ("0002", "inactive")] {
        st.upsert_enrollment(&json!({ "classId": "c1", "memberNo": no, "status": s }), W::src("bootstrap")).unwrap();
    }
    for r in [
        json!({ "memberNo": "0001", "roundNo": 2, "sessionDate": "2026-05-17", "status": "결석", "recordedAt": "t2", "recordedBy": "web" }),
        json!({ "memberNo": "0001", "roundNo": 1, "sessionDate": "2026-05-10", "status": "출석", "recordedAt": "t1", "recordedBy": null }),
        json!({ "memberNo": "0003", "roundNo": null, "sessionDate": "2026-05-10", "status": null, "recordedAt": "t0", "recordedBy": "web" }),
        json!({ "memberNo": "0002", "roundNo": 1, "sessionDate": "2026-06-01", "status": "공결", "recordedAt": "t9", "recordedBy": "web" }),
    ] {
        let mut i = r.clone();
        i["classId"] = json!("c1");
        st.set_attendance(&i, W::src("web")).unwrap();
    }
    st.set_attendance(&json!({ "classId": "c1", "memberNo": "0003", "sessionDate": "2026-05-11", "status": "출석", "recordedAt": "tz" }), W::src("web")).unwrap();
    st.clear_attendance(&json!({ "classId": "c1", "memberNo": "0003", "sessionDate": "2026-05-11" }), W::default()).unwrap();
    st.upsert_absence_notice("c1", "0003", "2026-05-10", Some("n1"), Some("web")).unwrap();
    st.upsert_absence_notice("c1", "0001", "2026-05-17", None, None).unwrap();
    assert_eq!(handover_digest(&st, "c1").unwrap(), want["handover"]);
    assert_eq!(retention_dated_digest(&st, "c1", "2026-05").unwrap(), want["may"]);
    assert_eq!(retention_dated_digest(&st, "c1", "2026-07").unwrap(), want["jul"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handover_hash_recomputed_not_echoed() {
    let r = rig().await;
    let (counts, hash) = r.srv.s().set_handover("c1", vec![json!({ "memberNo": "0001", "name": "(이름 확인 필요)", "status": "active", "nameBroken": true })], vec![att_row("0001", "2026-10-07", json!(1), "출석", "t", "web")], vec![]);
    r.srv.emit("class.end", "c1", json!({ "requestedAt": "2026-10-13T01:00:00Z", "counts": counts, "hash": hash }));
    r.sync.sync_now().await.unwrap();
    let st = r.st().await;
    let log = st.get_handover("c1").unwrap().unwrap();
    assert_eq!(log["status"], "mismatch");
    assert_eq!(r.sync.status(&st)["handovers"]["c1"]["reason"], "hash");
    assert_eq!(log["counts"]["pc"], log["counts"]["server"]);
    assert_eq!(st.get_member("0001").unwrap().unwrap()["name"], "가상회원");
    assert_eq!(r.srv.s().handover_acks.len(), 0);
    assert_ne!(handover_digest(&st, "c1").unwrap()["hash"], json!(hash));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn own_origin_events_harmless() {
    let r = rig().await;
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "roundNo": 1, "status": "결석", "recordedAt": "tp", "recordedBy": "pc" }), W::src("pc")).unwrap();
        st.enqueue_outbox("p1", "attendance.set", "c1|0001|2026-10-13", &json!({ "roundNo": 1, "status": "결석", "recordedAt": "tp", "recordedBy": "pc" }), &Value::Null, None).unwrap();
    }
    r.sync.push_now().await.unwrap();
    r.srv.s().emit_from("attendance.set", "c1|0001|2026-10-13", json!({ "roundNo": 1, "status": "결석", "recordedAt": "tp", "recordedBy": "pc", "rowVersion": 10 }), "pc");
    r.sync.sync_now().await.unwrap();
    {
        let st = r.st().await;
        let row = st.get_attendance("c1", "0001", "2026-10-13").unwrap().unwrap();
        assert_eq!(row["status"], "결석");
        assert_eq!(row["recorded_at"], "tp");
        assert_eq!(st.list_conflicts(200, None).unwrap().len(), 0);
        assert_eq!(st.counts().unwrap()["attendance"], 1);
    }
    assert_eq!(r.srv.s().acks.last().unwrap()["upTo"], 1);
    {
        let mut s = r.srv.s();
        s.seq = 5;
        s.events.push(json!({ "seq": 5, "opId": "srv-5", "kind": "class.upsert", "key": "c1", "payload": { "place": "x" }, "origin": "web" }));
    }
    r.sync.sync_now().await.unwrap();
    assert_eq!(r.srv.s().acks.last().unwrap()["upTo"], 5);
    assert_eq!(r.st().await.inbox_cursor().unwrap().0, 5);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ip_blocked_backoff_and_recover() {
    let r = rig_with(day(), false, SyncOptions { max_backoff_ms: 200, ..opts() }).await;
    r.sync.set_ip_blocked_backoff_ms(120);
    {
        let st = r.st().await;
        st.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "roundNo": 1, "status": "결석" }), W::src("pc")).unwrap();
        st.enqueue_outbox("ip1", "attendance.set", "c1|0001|2026-10-13", &json!({ "status": "결석", "roundNo": 1 }), &json!(1), None).unwrap();
    }
    let pending0 = r.st().await.pending_outbox(500).unwrap().len();
    assert!(pending0 >= 1);
    r.srv.s().ip_block = true;
    r.sync.start();
    until(|| async { !status_l(&r).await["ipBlocked"].is_null() }, 4000).await;
    let s1 = status_l(&r).await;
    assert_eq!(s1["lastError"], IP_BLOCKED_TEXT);
    assert!(s1["backoffMs"].as_i64().unwrap() >= 120);
    assert!(!s1["ipBlocked"]["since"].is_null() && !s1["ipBlocked"]["retryAt"].is_null());
    let n0 = r.srv.s().requests.len();
    tokio::time::sleep(Duration::from_millis(450)).await;
    let hits = r.srv.s().requests.len() - n0;
    assert!(hits <= 4, "재시도 폭주 없음 {}", hits);
    assert!(status_l(&r).await["backoffMs"].as_i64().unwrap() <= 200);
    assert_eq!(r.st().await.pending_outbox(500).unwrap().len(), pending0);
    assert_eq!(r.srv.s().pushes.len(), 0);
    r.srv.s().ip_block = false;
    until(|| async { r.srv.s().pushes.len() >= 1 && r.st().await.pending_outbox(500).unwrap().is_empty() }, 4000).await;
    until(|| async {
        let s = status_l(&r).await;
        s["ipBlocked"].is_null() && s["lastError"].is_null()
    }, 4000)
    .await;
    assert_eq!(status_l(&r).await["backoffMs"], 0);
    assert!(r.srv.s().pushes[0]["ops"].as_array().unwrap().len() >= pending0);
    r.sync.stop().await;
}

#[test]
fn is_ip_blocked_only_403_code() {
    use tc_pc::sync::http::http_err;
    assert!(is_ip_blocked(&http_err(403, json!({ "code": "IP_NOT_ALLOWED", "error": "x" }), None)));
    assert!(!is_ip_blocked(&http_err(403, json!({ "code": "PC_INSTALL_MISMATCH", "error": "x" }), None)));
    assert!(!is_ip_blocked(&http_err(401, json!({ "code": "IP_NOT_ALLOWED", "error": "x" }), None)));
    assert!(!is_ip_blocked(&tc_pc::error::PcError::new("IP_NOT_ALLOWED", "IP_NOT_ALLOWED")));
}

#[test]
fn intervention_set_excludes_deleted() {
    let st = open_store(":memory:", "yh", false).unwrap();
    st.upsert_class(&json!({ "id": "c1", "name": "노래교실" }), W::src("bootstrap")).unwrap();
    st.record_intervention(&json!({ "id": "iv-1", "classId": "c1", "memberNo": "M001", "sessionDate": "2026-10-13", "action": "유선연락", "recordedBy": "담당" }), "web").unwrap();
    st.record_intervention(&json!({ "id": "iv-2", "classId": "c1", "memberNo": "M002", "sessionDate": "2026-10-13", "action": "유선연락", "recordedBy": "담당" }), "web").unwrap();
    st.delete_intervention("iv-2", None, None).unwrap();
    let s = tc_pc::sync::intervention_set_from_store(&st, Some("2026-10-13")).unwrap();
    assert_eq!(s.count, 1);
    assert!(s.keys.contains("2026-10-13|노래교실|M001"));
    assert!(!s.keys.contains("2026-10-13|노래교실|M002"));
}

#[allow(dead_code)]
fn _unused(r: &Rig) -> Value {
    status(r)
}
