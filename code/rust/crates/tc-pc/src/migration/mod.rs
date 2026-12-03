//! 초기 이행 (agent/src/pc/migration/* + scripts/migrate-to-pc-original.mjs).
pub mod bootstrap;
pub mod cli;
pub mod client;
pub mod contract;
pub mod csv;
pub mod v1;

pub use bootstrap::{apply_rows, missing_in_store, pending_done, run_bootstrap, BackupTarget, BootstrapOpts, DONE_PENDING_META};
pub use client::{BootstrapClient, DONE_RETRYABLE};
pub use contract::{count_of, hash_rows, key_of, normalize_row, part_hash, rows_text, NAME_BROKEN, PARTS};
pub use csv::{apply_review, fingerprint_folder, import_legacy_csv, write_review_files, Resolver, CSV_FILES};
pub use v1::{file_hash, import_v1};

/// `--migrate …` CLI. args 는 `--migrate` 뒤의 인자. 반환 = 종료 코드.
pub async fn run_cli(args: Vec<String>) -> i32 {
    cli::run_cli(args).await
}
