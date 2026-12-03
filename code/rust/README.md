# 오늘의연결 — Rust 판

운영 중인 서버·화면 계산부·기관 PC 프로그램은 이 폴더의 Rust 코드로 빌드한 것입니다.
같은 기능의 JavaScript 원본(`backend-base/worker`, `deploy/index.html` 안의 스크립트, `agent/`)은
지우지 않고 **동작 기준(시험 오라클)** 으로 둡니다. Rust 판은 JS 원본의 시험을 단언 그대로 다시 돌려
같은 결과를 내는지로 검증합니다.

## 구성

작업공간이 둘입니다. 네이티브(Windows·macOS 실행 파일)와 WASM(Cloudflare 워커·브라우저)을 따로 빌드합니다.

| 위치 | 결과물 | JS 원본(기준) |
|---|---|---|
| `crates/tc-local` | `todaysconnection-local(.exe)` — 로컬 원본 DB 서비스(8789) | `agent/src/local-first/` |
| `crates/tc-sync` | `todaysconnection-sync(.exe)` — 기관 PC 동기화·PC 원본 프로그램(8788) | `agent/src/` |
| `crates/tc-pc` | `tc-sync` 가 쓰는 PC 원본 저장소·엑셀·이행·분석 라이브러리 | `agent/src/pc/` |
| `crates/tc-tools` | `tc-tools` — 배포 전 점검 도구 모음 | `backend-base/tools/`, `backend-base/worker/scripts/` |
| `wasm/tc-worker` | 본체 API 워커(workers-rs) | `backend-base/worker/src/` |
| `wasm/tc-analysis-worker` | 결석 패턴 분석 워커 | `backend-base/analysis-worker/src/` |
| `wasm/tc-web` | 화면 계산부(`deploy/wasm/tc-web.js`) | `deploy/index.html` 안의 순수 함수 |

`golden/`·`spec/`·`conformance/`·`conformance-worker/` 는 JS↔Rust 비교에 쓰는 기준 데이터·명세·시험 배선입니다.

## 빌드

필요한 것: Rust stable(`rust-toolchain.toml` 이 고정), Node.js 22 이상.
Windows 실행 파일을 macOS·Linux 에서 만들려면 mingw-w64 링커가 필요합니다(`.cargo/config.toml`).

```sh
# 네이티브 실행 파일
cd rust
cargo build --release                                    # 현재 OS 용
cargo build --release --target x86_64-pc-windows-gnu     # Windows x64 배포용
node scripts/package.mjs                                 # 설치 ZIP 묶기(rust/dist, SHA256SUMS 포함)

# 서버 워커(Cloudflare) — worker-build 0.8.7 고정
cargo install worker-build --version 0.8.7 --locked
cd rust/wasm/tc-worker && worker-build --release         # 배포 설정: backend-base/worker/wrangler.rust.toml

# 화면 계산부 — wasm-bindgen-cli 0.2.130 고정
sh rust/wasm/tc-web/build.sh                             # deploy/wasm/tc-web.js 를 다시 만든다
```

`deploy/wasm/tc-web.js` 는 위 명령의 **생성물**인데 저장소에 넣어 둡니다. Pages 빌드 환경에 cargo 가 없어
`scripts/build-pages.mjs` 가 이 파일을 복사만 하기 때문입니다. 파일 머리말에 원본 wasm 의 크기·sha256 이 적혀 있습니다.
`Cargo.lock` 은 실행 파일의 재현 빌드를 위해 넣어 둡니다.

## 시험

```sh
cd rust && cargo test                                    # 네이티브 크레이트 단위·골든 시험
node rust/conformance-worker/run.mjs                     # 워커 시험을 JS·Rust 두 구현으로(빌드 후)
TC_BIN_SYNC=<실행 파일> TC_BIN_LOCAL=<실행 파일> node --test rust/conformance/*.test.mjs   # PC 프로그램 블랙박스 시험
TC_IMPL=js node --test rust/conformance/*.test.mjs       # 같은 시험을 JS 원본으로(기준)
```

자세한 배선은 `conformance-worker/README.md`, 대응표는 `spec/test-map.md` 를 보십시오.

## 라이선스

이 폴더(`code/rust/`)의 Rust 코드도 저장소의 나머지 소스코드와 같이 **Apache License 2.0** 입니다([../LICENSE](../LICENSE), [../NOTICE](../NOTICE)). 패키지 설정(`Cargo.toml`, `wasm/Cargo.toml`)의 `license` 도 `Apache-2.0` 입니다(2026-11-12, 재단 2차 의견에 따라 이전 표기 AGPL-3.0-only 를 정렬). Rust 의존성(크레이트) 323개의 라이선스는 [../THIRD-PARTY-NOTICES.md §7](../THIRD-PARTY-NOTICES.md) 에 있습니다.
