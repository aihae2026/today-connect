#!/usr/bin/env bash
# 수동 배포 — Cloudflare Pages (프로젝트 이름·확인 주소는 설정에서 읽는다 — 아래 "배포 대상")
#
# 평소에는 GitHub push 로 자동 배포된다. 이 스크립트는 Git 연동이 막혔을 때 쓰는 우회로다.
# 올릴 파일 목록은 scripts/build-pages.mjs 한 곳에만 있다.
#
#   ./deploy.sh
#
# `npx wrangler pages deploy` 를 직접 치지 말 것 — 브랜치가 main 이 아니면 프리뷰로 가고,
# 배포 루트의 숨김파일까지 전부 올라간다.
set -euo pipefail
cd "$(dirname "$0")"

# ── 배포 대상 — 코드에 박아 두지 않는다(공개본을 받은 사람이 남의 프로젝트로 올리지 않게) ──
#   설정 파일: config/deploy.json (또는 TC_CONFIG=<경로>) — docs/self-hosting.md
#   Pages 프로젝트 이름: 환경변수 TC_PAGES_PROJECT > 설정의 pages.project > 설정의 web.pagesDevOrigin(https://<이름>.pages.dev) 에서
#   배포 후 확인 주소:   환경변수 TC_PAGES_BASE    > 설정의 web.pagesDevOrigin > https://<프로젝트>.pages.dev
#   기관 주소 확인:      설정의 첫 tenant slug
# 어느 것도 정해지지 않으면 아무것도 올리지 않고 종료코드 2.
stop_cfg(){
  echo "▸ ★ 멈춤 — $1" >&2
  echo "   config/deploy.example.json 을 config/deploy.json 으로 복사해 값을 채우십시오(docs/self-hosting.md)." >&2
  echo "   다른 설정 파일은 TC_CONFIG=<경로>, 프로젝트 이름만 바꾸려면 TC_PAGES_PROJECT=<이름>." >&2
  exit 2
}
cfg(){ node scripts/tc-config.mjs get "$1"; }
CFG_ERR=$(cfg web.appOrigin 2>&1 >/dev/null) || stop_cfg "설정을 읽지 못했습니다: ${CFG_ERR}"
PAGES_DEV=$(cfg web.pagesDevOrigin)
PROJECT="${TC_PAGES_PROJECT:-$(cfg pages.project)}"
if [ -z "$PROJECT" ]; then
  PROJECT=$(printf '%s' "$PAGES_DEV" | sed -nE 's#^https://([A-Za-z0-9-]+)\.pages\.dev/?$#\1#p')
fi
[ -n "$PROJECT" ] || stop_cfg "Pages 프로젝트 이름이 없습니다 — TC_PAGES_PROJECT, 설정의 pages.project, 또는 web.pagesDevOrigin(https://<이름>.pages.dev) 중 하나를 주십시오."
BASE="${TC_PAGES_BASE:-${PAGES_DEV:-https://${PROJECT}.pages.dev}}"
BASE="${BASE%/}"
TENANT=$(cfg tenant-slugs | awk '{print $1}')

SRC=deploy
OUT=dist

# ★ 라이브는 저장소에 있는 것과 같아야 한다.
# 이 스크립트는 작업트리를 올리므로, 커밋하지 않은 변경이 있으면 저장소에 없는 판이 라이브가 된다.
# 그 뒤로는 "GitHub 를 보면 A, 화면은 B" 가 되고 무엇이 배포됐는지 아무도 답할 수 없다.
# 그래서 기본은 거부다. 저장소를 못 쓰는 상황(Git 연동 장애)에서만 FORCE=1 로 넘긴다.
if [ -n "$(git status --porcelain)" ]; then
  echo "▸ ★ 거부 — 커밋하지 않은 변경이 있습니다. 먼저 커밋·푸시하십시오(푸시하면 자동 배포됩니다)."
  git status --short
  [ "${FORCE:-0}" = "1" ] || exit 1
  echo "   FORCE=1 — 저장소에 없는 판을 올립니다. 배포 직후 반드시 커밋하십시오."
fi
if git rev-parse --verify --quiet origin/main >/dev/null; then
  AHEAD=$(git rev-list --count origin/main..HEAD)
  if [ "$AHEAD" != "0" ]; then
    echo "▸ ★ 거부 — origin/main 보다 ${AHEAD}개 커밋 앞서 있습니다. 푸시하면 자동 배포됩니다."
    [ "${FORCE:-0}" = "1" ] || exit 1
  fi
fi
echo "▸ 배포할 커밋 $(git rev-parse --short HEAD) ($(git log -1 --format=%s))"

echo "▸ 빌드"
node scripts/build-pages.mjs

echo "▸ Cloudflare Pages 배포 (branch=main = 프로덕션)"
npx wrangler pages deploy "$OUT" --project-name="$PROJECT" --branch=main --commit-dirty=true

echo "▸ 배포 후 검증 — $BASE"
sz(){ wc -c < "$1" | tr -d ' '; }
got(){ curl -s -L "$BASE/$1?cb=$RANDOM$RANDOM" | wc -c | tr -d ' '; }

# 엣지 전파를 기다린다. 배포 직후 몇 초 동안은 옛 응답이 돌아와 오경보가 난다.
want=$(sz "$OUT/index.html")   # deploy/index.html 은 예시 값 원본 — 설정을 채운 빌드 결과(dist/)와 비교
for i in $(seq 1 20); do
  [ "$(got '')" = "$want" ] && { echo "   (엣지 전파 확인 — ${i}회차, $((i*2))초)"; break; }
  sleep 2
done

fail=0
if curl -sI "$BASE/" | tr -d '\r' | grep -qi "^x-robots-tag: noindex"; then
  echo "   ✅ noindex 헤더 살아 있음"
else echo "   ❌ noindex 헤더 없음 — deploy/_headers 확인"; fail=1; fi

# _redirects 가 살아 있는지 크기로 판정한다. 기관 주소(설정의 첫 tenant)는 앱과, 예외 둘은 각자 원본과 같아야 한다.
if [ -z "$TENANT" ]; then echo "   ⏭  설정에 tenant 가 없어 기관 주소 점검을 건너뜀"
elif [ "$(got "$TENANT")" = "$want" ]; then echo "   ✅ 기관 주소 /$TENANT 가 앱을 연다"
else echo "   ❌ /$TENANT 가 앱이 아니다 — deploy/_redirects 확인"; fail=1; fi
if [ "$(got redirect.html)" = "$(sz "$SRC/redirect.html")" ]; then echo "   ✅ /redirect.html 는 삼켜지지 않았다"
else echo "   ❌ /redirect.html 가 앱으로 바뀌었다 — _redirects 규칙 순서 확인"; fail=1; fi
# robots.txt 는 크기로 비교하지 않는다.
# Cloudflare 의 **Managed robots.txt** 가 zone 차원에서 자기 블록(Content-Signal · AI 크롤러
# Disallow 목록)을 앞에 붙여 내려주므로, 원본 26바이트와는 영영 같지 않다(2026-09-11 실측 1,862B).
# 크기로 보면 배포마다 빨강이 되어 아무도 안 보게 된다 — 그래서 **지켜야 하는 것**만 본다:
#   ① 앱으로 삼켜지지 않았다(_redirects 순서)  ② 우리 `Disallow: /` 가 살아 있다
# ⚠️ Cloudflare 블록은 `User-agent: *` 에 `Allow: /` 를 넣는다. 우리 `Disallow: /` 와 같은 그룹에서
#    충돌하고, 같은 길이 규칙이면 크롤러는 보통 덜 제한적인 쪽(Allow)을 택한다.
#    **검색 노출을 실제로 막는 것은 위의 `x-robots-tag: noindex` 헤더다** — 그 검사를 지우지 말 것.
rb=$(curl -s -L "$BASE/robots.txt?cb=$RANDOM$RANDOM")
if [ "${#rb}" -gt 200000 ]; then echo "   ❌ /robots.txt 가 앱으로 바뀌었다 — deploy/_redirects 규칙 순서 확인"; fail=1
elif printf '%s' "$rb" | grep -q "^Disallow: /$"; then echo "   ✅ /robots.txt 에 Disallow: / 가 살아 있다 (${#rb}B · Cloudflare 관리 블록 포함)"
else echo "   ❌ /robots.txt 에 Disallow: / 가 없다 — deploy/robots.txt 확인"; fail=1; fi

# 설치본이 zip 그대로 내려오는지. 크기가 index.html 과 같으면 `/* /index.html 200` 이 삼킨 것이고,
# 담당자는 받은 파일에서 "손상된 압축" 을 보게 된다. 판이 바뀌면 크기도 바뀌므로 전파를 기다린다.
ZIP=download/todaysconnection-sync-installer.zip
want_zip=$(sz "$SRC/$ZIP")
got_zip=""
for i in $(seq 1 20); do
  got_zip=$(got "$ZIP")
  [ "$got_zip" = "$want_zip" ] && break
  sleep 2
done
if [ "$got_zip" = "$want_zip" ]; then echo "   ✅ 설치본이 zip 그대로 내려온다 ($(( want_zip / 1024 / 1024 ))MB)"
else echo "   ❌ 설치본이 zip 이 아니다(${got_zip}B) — _redirects 예외 줄과 sw.js 제외 목록 확인"; fail=1; fi

# 서체(sw.js FONT_PRECACHE)가 woff2 그대로 내려오는지. zip 과 **정확히 같은 사고**인데 훨씬 안 보인다 —
# `/*  /index.html  200` 이 폰트를 삼키면 404 가 아니라 **200 OK 로 HTML 이 내려오고**,
# 브라우저는 그것을 폰트로 파싱하려다 조용히 실패해 대체 글꼴로 떨어질 뿐이다.
# 탐색기가 "손상된 압축" 이라고 말해 주는 zip 과 달리 아무도 아무 말을 안 해 준다.
# 그래서 Content-Type 이 아니라 **바이트 수를 원본과 맞춰** 본다. 폰트는 파일명을 바꾸지 않는 한
# 크기가 고정이므로(deploy/_headers 의 immutable 약속) 이 비교가 가장 확실하고, 삼켜진 경우
# 크기가 index.html($want)과 같아져 원인까지 한눈에 보인다.
#
# ★ 목록의 서체를 **전부** 본다 — 막고 싶은 사고에는 **일부만 올라간 배포**도 있다.
#
# ★ 서체는 OPTIONAL 이라 **없어도 배포가 된다**(scripts/build-pages.mjs). 원본이 없는데
#   빨간불을 내면 오경보이고, 오경보가 한 번 나기 시작하면 이 블록 전체를 아무도 안 보게 된다.
#   그래서 원본이 없으면 건너뛴다 — 다만 **조용히 넘어가지는 않는다**. 건너뛴 사실을 찍는다.
# ★ 2026-10-29 — 점검 대상은 **sw.js 의 FONT_PRECACHE 와 같은 파일**이다(지금은 라운드 regular·bold).
#   예전에는 손글씨 -ks/-rest 를 박아 두어, 화면이 실제로 쓰고 SW 가 미리 받는 서체는 보지 않았다.
#   목록을 여기에 다시 적지 않고 sw.js 에서 읽는다 — 프리캐시가 바뀌면 점검도 같이 따라간다.
FONT_LIST=$(sed -n '/^const FONT_PRECACHE = \[/,/^\];/p' "$SRC/sw.js" | grep -oE '/fonts/[A-Za-z0-9_.-]+\.woff2' | sed -E 's#^/fonts/##; s#\.woff2$##')
if [ -z "$FONT_LIST" ]; then
  echo "   ❌ sw.js 에서 FONT_PRECACHE 목록을 읽지 못했다 — 상수 이름·모양이 바뀌었는지 확인"; fail=1
fi
for f in $FONT_LIST; do
  FP="fonts/$f.woff2"
  if [ ! -f "$SRC/$FP" ]; then
    echo "   ⏭  서체 없음 — /$FP 점검 건너뜀 (OPTIONAL · 화면은 대체 글꼴로 동작)"
    continue
  fi
  want_font=$(sz "$SRC/$FP")
  got_font=""
  for i in $(seq 1 10); do
    got_font=$(got "$FP")
    [ "$got_font" = "$want_font" ] && break
    sleep 2
  done
  if [ "$got_font" = "$want_font" ]; then echo "   ✅ /$FP 가 서체 그대로 내려온다 ($(( want_font / 1024 ))KB)"
  else echo "   ❌ /$FP 가 서체가 아니다(${got_font}B · index.html 은 ${want}B) — _redirects 의 /fonts/* 줄이 /* 보다 위에 있는지, 빌드가 실제로 실었는지 확인"; fail=1; fi
done

# 내부 파일이 공개되지 않았는지. 없는 경로는 앱 폴백이 받으므로 크기가 index.html 과 같아야 "없음"이다.
# ?cb= 가 없으면 엣지 캐시 때문에 이미 지워진 파일이 아직 있는 것처럼 보인다.
for p in .vcfg/auth.json .vercel/project.json README.md seed-loader.html vercel.json; do
  n=""
  for i in $(seq 1 10); do
    n=$(got "$p")
    [ "$n" = "$want" ] && break
    sleep 2
  done
  if [ "$n" = "$want" ]; then echo "   ✅ 비공개: /$p"
  else echo "   ❌ 공개돼 있음: /$p (${n}B)"; fail=1; fi
done

[ "$fail" = 0 ] && echo "▸ 완료 — $BASE" || { echo "▸ ★ 검증 실패 — 위 항목 확인"; exit 1; }
