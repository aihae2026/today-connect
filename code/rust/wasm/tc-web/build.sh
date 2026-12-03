#!/bin/sh
# tc-web WASM 빌드 → deploy/wasm/tc-web.js (커밋 대상).
# Cloudflare Pages 빌드 환경에는 cargo 가 없다 — 여기서 만든 결과물을 커밋하고 scripts/build-pages.mjs 가 복사만 한다.
#
# 고정 버전: Rust 는 rust/rust-toolchain.toml(stable), wasm-bindgen(크레이트·CLI) =0.2.130.
#   CLI 설치: cargo install wasm-bindgen-cli --version 0.2.130 --locked --root "$HOME/.cache/tc-web-tools/wasm-bindgen-0.2.130"
# 실행: sh rust/wasm/tc-web/build.sh   (어느 폴더에서든)
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WB_VERSION=0.2.130
export PATH="/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
WB="$HOME/.cache/tc-web-tools/wasm-bindgen-$WB_VERSION/bin/wasm-bindgen"
[ -x "$WB" ] || WB="$(command -v wasm-bindgen || true)"
[ -n "$WB" ] || { echo "wasm-bindgen-cli $WB_VERSION 가 없습니다 — 위 설치 명령을 실행하십시오" >&2; exit 1; }
"$WB" --version | grep -q " $WB_VERSION" || { echo "wasm-bindgen-cli 버전이 $WB_VERSION 이 아닙니다: $("$WB" --version)" >&2; exit 1; }

cd "$ROOT/rust/wasm"
export CARGO_TARGET_DIR="$HERE/target"   # 작업공간 target/ 은 다른 팀과 겹친다 — 크레이트 안에 둔다(.gitignore)
# strip 은 wasm-bindgen 이 target_features 섹션을 읽은 뒤에 한다(작업공간 프로필은 strip=true).
CARGO_PROFILE_RELEASE_STRIP=false cargo build --release --target wasm32-unknown-unknown -p tc-web
OUT="$(mktemp -d)"
"$WB" --target no-modules --no-typescript --out-dir "$OUT" "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/tc_web.wasm"
node "$HERE/js/pack.mjs" "$OUT/tc_web.js" "$OUT/tc_web_bg.wasm" "$ROOT/deploy/wasm/tc-web.js"
rm -rf "$OUT"
