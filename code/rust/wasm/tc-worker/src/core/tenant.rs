//! tenant.js — 주소(슬러그) → 기관. 로그인 없는 공개 라우트만 쓴다. + 기관 data_mode 읽기.
use crate::common::{Ctx, Fail, Row, R};
use serde_json::{json, Value};

/// tenantFromSlug() 성공 결과 / requireInst() 결과.
#[derive(Clone, Debug)]
pub struct Tenant {
    pub inst_id: i64,
    pub slug: String,
    /// 컨트롤 DB 의 기관 행(tenantFromSlug 일 때만. requireInst 는 None)
    pub inst: Option<Value>,
}

/// isPcMode
pub fn is_pc_mode(mode: &str) -> bool { mode == "pc" || mode == "pc-migrating" }
pub const DATA_MODES: [&str; 3] = ["server", "pc-migrating", "pc"];

/// dataModeFor() 결과.
#[derive(Clone, Debug)]
pub struct DataMode { pub mode: String, pub pc_install_id: Option<String>, pub available: bool }
impl DataMode {
    pub fn server() -> DataMode { DataMode { mode: "server".into(), pc_install_id: None, available: false } }
}

/// dataModeFor(env, instId). 컨트롤 D1 일시 장애면 Err(오류 문구) — 호출자가 503 으로 거절한다.
pub async fn data_mode_for(ctx: &Ctx, inst_id: i64) -> std::result::Result<DataMode, String> {
    if inst_id <= 0 { return Ok(DataMode::server()); }
    let Some(db) = ctx.d1_raw("CONTROL", false) else { return Ok(DataMode::server()) };
    let row = match db.one("SELECT data_mode, pc_install_id FROM institutions WHERE id = ?1 LIMIT 1", &[json!(inst_id)]).await {
        Ok(r) => r,
        Err(e) => {
            if e.no_such_column() || e.no_such_table() { return Ok(DataMode::server()); }
            return Err(format!("컨트롤 DB 모드 조회 실패: {}", e.0));
        }
    };
    let Some(row) = row else { return Ok(DataMode::server()) };
    let m = row.s("data_mode");
    let mode = if DATA_MODES.contains(&m.as_str()) { m } else { "server".into() };
    Ok(DataMode { mode, pc_install_id: row.so("pc_install_id"), available: true })
}

fn not_found() -> Fail { Fail::new(404, "등록되지 않은 주소입니다.") }

/// tenantFromSlug(env, raw, { gate }). `gate` 가 Some 이면 접속 IP 고정을 인증 전에 건다.
pub async fn tenant_from_slug(ctx: &Ctx, raw: &str, gate: Option<&worker::Request>) -> R<Tenant> {
    let v = match crate::core::control::validate_slug(raw) { Ok(s) => s, Err(_) => return Err(not_found()) };
    let inst = match crate::core::control::get_institution_by_slug(ctx, &v, false).await {
        Ok(i) => i,
        Err(e) => {
            worker::console_error!("기관 주소 조회 실패: {}", e.error);
            return Err(Fail::new(503, "기관 정보를 읽지 못했습니다. 잠시 뒤 다시 시도해 주세요."));
        }
    };
    let Some(inst) = inst else { return Err(not_found()) };
    if inst.s("status") == "suspended" { return Err(Fail::new(403, "사용이 중지된 기관입니다.")); }
    if inst.s("status") != "active" || !inst.t("name") { return Err(not_found()); }
    if let Some(req) = gate {
        let domain = inst.s("domain");
        if let Some(b) = crate::core::iplock::ip_gate(ctx, req, &inst, "public", "공개경로", &domain).await {
            return Err(b);
        }
    }
    let t = Tenant { inst_id: inst.n("id") as i64, slug: inst.s("slug").to_lowercase(), inst: Some(inst) };
    *ctx.tenant.borrow_mut() = Some(t.clone());
    Ok(t)
}

/// openInstitution(inst) — 로그인 전 화면용 좁은 모양.
pub fn open_institution(inst: Option<&Value>) -> Value {
    let Some(inst) = inst else { return Value::Null };
    json!({
        "slug": inst.so("slug"),
        "name": inst.so("name"),
        "hasLogo": inst.t("logo_mime"),
        "logoMime": inst.so("logo_mime"),
        "textSize": crate::core::control::normalize_text_size(inst.g("text_size")),
        "appRatio": crate::core::control::normalize_app_ratio(inst.g("app_ratio")),
    })
}
