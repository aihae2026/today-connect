//! 워커(`worker` 크레이트)에 기대지 않는 순수 로직. 네이티브 `cargo test` 로 검증한다
//! (domain/tests/native — 이 폴더를 #[path] 로 그대로 가져다 컴파일한다).
pub mod b64;
pub mod js;
pub mod secretbox;
pub mod synckey;
pub mod vapid;
pub mod sms_rules;
pub mod auto_missed;
pub mod analysis;
pub mod pc;
pub mod contract;
