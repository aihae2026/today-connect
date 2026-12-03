// 오늘의연결 — 서비스 워커 (PWA 오프라인/설치 지원)
//
// ★ 왜 Workbox 인가 — 서비스 워커의 캐시 갱신 전략(stale-while-revalidate 등)은
//   레이스 컨디션(캐시 쓰는 도중 fetch 재요청, 오래된 캐시 정리 타이밍 등)이 많아
//   직접 짜면 조용히 깨지기 쉽다. Google 이 만들고 수년간 프로덕션에서 검증된
//   라이브러리를 그대로 쓰는 게 이 앱처럼 심사를 앞둔 상황에서 더 안전하다.
//   이 프로젝트는 빌드 툴체인이 없으므로(index.html 하나가 정본) npm 설치 대신
//   CDN(workbox-sw) 로 가져온다 — index.html 이 이미 MSAL·Google 스크립트를
//   CDN 으로 쓰는 것과 같은 방식이다.
//
//   확인한 버전: v7.4.1 (2026-05-05 릴리스, GoogleChrome/workbox 공식 저장소의
//   최신 stable — draft/prerelease 아님). 출처: https://github.com/GoogleChrome/workbox/releases/tag/v7.4.1
importScripts("https://storage.googleapis.com/workbox-cdn/releases/7.4.1/workbox-sw.js");

// ★ 활성화 즉시 이전 SW 를 밀어낸다 — 심사/운영 중에는 "새 SW 가 다음 방문까지
//   대기"하는 기본 동작이 오히려 위험하다(구버전 셸이 남아 있으면 담당자가
//   낡은 화면을 보고 오작동으로 오인할 수 있다). 새 SW 를 받는 즉시 활성화하고
//   열려 있는 모든 탭의 제어권도 바로 가져온다.
self.skipWaiting();
workbox.core.clientsClaim();

// 이번 배포에서 실제로 쓰는 캐시 이름 — activate 단계에서 이 목록에 없는
// 캐시는 전부 지운다(버전을 올릴 때 이 상수만 바꾸면 이전 캐시가 자동 청소됨).
// ★ 2026-09-09 v1 → v2 — 설치본 받기 버튼이 바뀐 판이 담당자에게 **안 갔다.**
//   셸은 StaleWhileRevalidate 라 캐시본을 먼저 내주므로, 배포 뒤에도 담당자는 한 번 더
//   들어올 때까지 옛 화면을 본다. 그 옛 화면의 [설치본 받기] 는 폐기된 GitHub 주소를
//   가리켜 "Not Found" 가 떴다. 캐시 이름을 올리면 activate 가 v1 을 지우고(위 목록에 없으니)
//   첫 요청부터 네트워크로 가 새 화면이 즉시 뜬다.
//   ★ index.html 의 링크·버튼처럼 **담당자가 눌러야 하는 것**을 고쳤을 때는 이 상수를 함께 올린다.
// ★ 2026-09-10 v2 → v3 — [확인 목록] 에 묶는 기준 버튼 3개(수업별·연속결석자별·일간별)와
//   훑는 범위 선택이 생겼다. 위 규칙에 정확히 해당한다 — 올리지 않으면 담당자는 다음 방문까지
//   버튼 없는 옛 화면을 보고, 목록이 12건에서 잘린 채로 남는다.
// ★ 2026-09-11 v3 → v4 — 개입 기록에 [사유▾] 와 관점 칩 6개·메모 칸이 생기고, 관리에
//   [PC 연결] 탭이 생겼다. 같은 규칙이다. 화면이 바뀔 때마다가 아니라 **담당자가 눌러야 하는
//   것이 바뀔 때** 올린다 — 그것이 이 상수가 있는 이유다.
// ★ 2026-09-15 v14 → v15 — [오늘의 확인] 에 [엑셀 내려받기] 버튼이, [일괄 업로드] ④ 에
//   통합문서 전체 내려받기·올리기가 생겼다. 담당자가 눌러야 하는 것이 늘었으므로 올린다.
// ★ 2026-09-15 v15 → v16 — [알림 · 발송 규칙] 탭이 없어지고 [문자] 탭 안 접이식 6구역으로
//   들어갔고, 관리 › 설치본 카드가 [포터블 받기] 중심으로 바뀌었다(매뉴얼 버튼 신설).
//   담당자가 눌러야 하는 것의 위치와 이름이 통째로 바뀌었으므로 올린다 — 올리지 않으면
//   없어진 탭을 누르는 옛 화면이 남는다(4d9ba69 에서 이미 겪은 사고다).
// ★ 2026-09-16 v16 → v17 — 담당자가 누르는 것의 자리와 이름이 또 바뀌었다.
//   (1) 관리자 책갈피가 왼쪽에서 오른쪽으로 옮겨졌고, 설정 화면의 펼침/단면 전환 버튼이 없어졌다.
//   (2) [오늘의 확인] 상단 지표 카드 4장이 없어졌고, 결석 상태 표기의 V 번호(V0~V3)가
//       현장 용어(확인 필요·연속 결석·입력 미완료)로 바뀌었다.
//   (3) 관리 설정에 학사일정(학기·방학) 입력이 생겼고, 관리자 출석부가 월별 조회로 바뀌었다.
//   ※ 이 상수는 화면이 바뀌었는데도 멈춰 있기 쉽다. 사람이 기억하는 대신
//     test/shell-cache-guard.mjs 가 잡는다 — deploy/index.html 이 바뀐 뒤 이 상수가
//     그대로면 그 검사가 실패한다.
// ★ 2026-09-16 v17 → v18 — 화면 글꼴이 **통째로** 바뀌었다. 한 벌이던 것을 두 벌로 갈랐다.
//   (1) 강사 동선(진입 표지 · 공개 첫 화면 · 코드 게이트 · 강사 출석부)은 손글씨 그대로,
//       그 밖의 담당자·관리자·개발자 업무 화면은 새 고딕(TC Square Round)으로 바뀐다.
//   (2) 폼 컨트롤(input·button·select)이 이제 화면 글꼴을 상속한다 — 예전 화면에서
//       Arial 로 남던 자리가 전부 바뀐다.
//   (3) 강사 출석부의 참여자 이름이 Arial 에서 손글씨로 바뀐다(.teacher-cell).
//   올리지 않으면 옛 index.html 을 쥔 브라우저가 **새 글꼴 파일만 받고 옛 화면을 그린다** —
//   글꼴은 왔는데 아무것도 안 바뀐 것처럼 보이는, 원인이 제일 안 보이는 형태다.
// ★ 2026-09-16 v18 → v19 — 강사 화면의 큰글씨 토글이 **2단계에서 3단계로** 바뀌었다.
//   (1) 버튼 [글자 크게 / 기본 크기] → [글씨 보통 / 글씨 크게 / 글씨 아주 크게] 순환으로,
//       라벨·aria 가 모두 바뀐다(aria-pressed 는 3단계에 맞지 않아 뺐다).
//   (2) 커진 글씨가 진입 표지 · 공개 첫 화면 · 코드 게이트까지 함께 커진다.
//   (3) 고른 크기를 이 기기에 기억한다(새 키 todaysconnection.ui.v1).
//   올리지 않으면 옛 셸을 쥔 브라우저가 **없어진 2단계 버튼**을 계속 그린다.
// ★ 2026-09-16 v19 → v20 — 글씨 크기에 **기관 기본값**이 생겼다(관리자가 정한다).
//   (1) 관리 설정 › 기관 정보에 [강사 화면 글씨 크기] 칸이 새로 생긴다. 옛 셸을 쥔 관리자는
//       그 칸 자체를 못 보므로 "기본값을 정하라" 고 안내해도 정할 자리가 없다.
//   (2) 기기 설정의 저장 모양이 {textSize} 에서 {textSize, seenDefault} 로 늘었다.
//       옛 셸은 seenDefault 를 쓰지도 적지도 않아, 관리자가 기본값을 바꿔도 그 기기만
//       **영영 옛 크기에 머문다**(관리자 화면에는 바뀐 값이 보이는데 태블릿은 그대로다 —
//       원인이 두 화면에 나뉘어 있어 제일 설명하기 어려운 형태다).
//   ※ 옛 셸이 새 값을 못 읽어도 화면이 깨지지는 않는다(모르는 필드를 무시할 뿐이다).
//     그래도 올리는 이유는 위 (1)(2) 때문이다 — "조용히 기능이 없는 상태" 를 막는다.
// ★ 2026-09-17 v20 → v21 — 실기관 주소(/yh·/demo)의 첫 화면에서 **가짜 수업 카드**(데모 프로그램
//   A~H)가 사라지고, 로그인 버튼 세 개가 같은 상자·같은 마크로 바뀌었다. 담당자가 누르는 것이
//   없어지고 모양이 바뀐 자리다. 게다가 로컬 캐시 저장 모양에 주인 기관(_inst)이 생겨서,
//   옛 셸은 남의 기관 캐시를 지우지 못한다 — 화면만의 문제가 아니라 올려야 했다. (326341c)
// ★ 2026-09-17 v21 → v22 — 관리 설정 › 기관 정보에 [화면 비율] <select> 가 새로 생겼다.
//   옛 셸을 쥔 관리자는 그 칸 자체를 못 보므로 "비율을 정하라" 고 안내해도 정할 자리가 없다
//   (v19 → v20 의 글씨 크기와 똑같은 사정이다). (729f8d0)
// ★ 2026-09-17 v22 → v23 — 두 가지가 함께 바뀌었다.
//   (1) 본문 기본 폭이 **창 폭의 절반, 가운데**가 됐다(1025px 이상). 기관이 비율을 정해 두지
//       않았을 때의 기본값만 바뀐 것이고, 관리자가 고른 5:3·4:3·3:2·none 은 그대로다.
//       진입 표지(#entryNotebook)도 같은 폭으로 선다.
//   (2) 화면 글꼴이 **손글씨 폐기 · 전 화면 한 벌(TC Square Round)** 로 통일됐다.
//   올리지 않으면 옛 셸을 쥔 브라우저가 옛 폭·옛 글꼴 화면을 다음 방문까지 그대로 그린다 —
//   특히 (2) 는 v18 이 경고한 것과 같은 형태다(글꼴 파일은 새로 받는데 화면은 안 바뀐다).
// v24 (2026-09-18) — 설명모드 산입/비산입 반영. 화면의 붙박이 설명 줄글 다수에 .ui-explain 이
//   붙어 설명 OFF 에서 사라지고, 팝업(alert·confirm·prompt)도 explainOn() 게이트를 탄다.
//   담당자가 보는 글이 통째로 달라지므로 옛 셸이 남아 있으면 안 된다.
// v25 (2026-09-18) — 화면 비율 기본값이 'half'(창 폭의 절반·가운데)로 정식화. 관리 설정
//   셀렉터에 「화면 절반 (기본)」 옵션이 생기고, 값이 없을 때 그 칸이 빈 칸 대신 기본값을
//   고른 상태로 뜬다. 옛 셸이 남으면 관리자가 새 옵션을 못 보고 옛 기본값 화면을 본다.
// v26 (2026-09-18) — 관리 설정 화면이 폭이 되면 2컬럼으로 선다(컨테이너 쿼리). 긴 설명
//   문단 8개는 제 이름을 단 접이식으로 바뀌어 기본은 접혀 있다. 담당자가 **어디를 눌러야
//   하는지**가 달라지므로(펼치는 요약줄이 새로 생긴다) 옛 셸이 남아 있으면 안 된다.
//   같은 v26 에 함께 실림 — 수업 관리 표에서 「격주 첫 수업일」 칸이 사라지고, 반복 주기를
//   「격주」로 고르면 날짜 팝업이 뜬다. 이미 격주인 수업은 반복 칸의 [첫 수업 m/d] 줄로 다시
//   연다. 옛 셸이 남으면 담당자가 없어진 칸을 계속 찾는다.
// v27 (2026-09-18) — 기관 등록 화면(#setupPage)이 초록 노트 밖으로 새어 나가던 것을 고쳤다.
//   v26 이 로그인 화면에 한 것과 같은 결함·같은 수선이다(마크업을 .cover 안으로 옮겼다).
//   새 도메인의 **첫 로그인**에서만 보이는 화면이라 옛 셸이 남으면 그 한 번을 깨진 화면으로
//   맞게 된다 — 다시 볼 기회가 없는 화면이므로 캐시를 반드시 갈아야 한다.
// v28 (2026-09-18) — 앱 아이콘을 초록 원 두 개(icon.svg)에서 초록·파랑 고리 두 개가 겹치는
//   PNG(icon-512.png · icon-192.png)로 갈았다. 화면 하단 개발자 진입 마크(.ringmark)와 같은
//   도형·같은 색(#03C75A · #2E7DE8)이라 이제 앱 아이콘과 화면 속 마크가 한 짝으로 보인다.
//   옛 셸이 남으면 없어진 /icon.svg 를 알림 아이콘·배지로 계속 요청해 **알림에 그림이 빠진
//   채** 뜬다(showNotification 은 아이콘을 못 받아도 조용히 그냥 띄운다 — 아무도 못 알아챈다).
// v29 (2026-09-18) — 로그인 화면의 제공자 버튼 문구가 셋 다 `~로 연결` 꼴로 통일됐다.
//   Google 만 "Google 계정으로 계속하기" 였던 것을 "Google로 연결" 로 바꿨다(사용자 요청).
//   담당자가 **눌러야 하는 버튼의 이름**이 바뀐 자리라 정확히 이 상수의 규칙에 해당한다 —
//   옛 셸이 남으면 안내·교육 자료의 문구와 화면이 어긋난 채로 남는다. 같은 v29 에 함께 실림:
//   Google 칸(.ssoslot)이 grid 가 되어, 다른 버튼이 두 줄이 되는 폭에서도 세 버튼 높이가 같다.
// v30 (2026-10-12) — 출석부에 [지류 출석부 PDF] 버튼이 생겼다. 담당자가 눌러야 하는 출력
//   동선이 새로 생긴 자리라 옛 셸이 남으면 PDF 저장 안내와 버튼을 볼 수 없다.
// v31 (2026-10-12) — 강사 출석 카드의 상단 중복 요약을 없애고, 카드 안 상태 단어를 숨겼다.
//   현장 태블릿에 옛 셸이 남으면 하단 고정 요약과 겹치는 낡은 화면을 계속 보게 된다.
// v32 (2026-10-12) — 강사 화면의 계정 바를 노트 안으로 넣고, 상단은 고정한 채 명단만 스크롤한다.
//   옛 셸이 남으면 노트 바깥에 계정 정보가 떠 있고 화면 전체가 함께 스크롤된다.
// v33 (2026-10-12) — 강사 화면의 상단을 하나의 속지 블록으로 다듬고 설명 버튼을 ? 아이콘으로 바꿨다.
//   옛 셸이 남으면 상단이 분리돼 보이고, 강사용 글씨 크기 버튼이 계속 노출된다.
// v34 (2026-10-13) — 강사 세션 박스를 시각적으로 걷어 내고 이름·나가기·설명 버튼을
//   노트 상단 흐름에 넣었다. 옛 셸이 남으면 "강사 … 나가기" 박스가 계속 따로 보인다.
// v35 (2026-10-13) — 강사 이름 줄과 수업 제목·시간 사이 세로 간격을 맞췄다.
//   옛 셸이 남으면 제목 위 간격만 크게 보여 상단 리듬이 어긋난다.
// v36 (2026-10-13) — 첫 수업안내 연결 버튼 위치를 복구하고 관리자·수업안내에도
//   강사 화면과 같은 바깥 프레임/속지 비율을 적용했다.
// v37 (2026-10-13) — 공개 수업안내 첫 화면의 제목·본문 시작 높이를 강사 출석부 제목
//   높이에 맞췄다. 옛 셸이 남으면 "오늘의 수업"만 아래로 처져 보인다.
// v38 (2026-10-13) — 공개 수업안내 첫 화면의 둥근 프레임 접합을 복구했다.
//   옛 셸이 남으면 상단 노트바와 본문이 겹쳐 프레임 연결이 끊겨 보일 수 있다.
// v39 (2026-10-13) — 연결/나가기/도움말 버튼과 개인정보·로고 하단 행의 위치·크기를
//   노트 프레임 공통 슬롯에 맞췄다. 옛 셸이 남으면 화면마다 버튼과 바닥 줄이 흔들린다.
// v40 (2026-10-13) — 관리자 설정을 수업·데이터·화면·보안 4개 탭으로 재편하고,
//   관리자 상단 중복 표기와 이메일 입력의 중복 라벨을 정리했다.
// v41·v42: Codex 세션 a2e7865(관리자 설정 4탭·출석부 편집·PDF)
// v42→v43 (2026-10-13) — 패치팀 세 묶음을 한 번에 실었다: 설치 안내 띠·알림 클릭 시 기관 주소로
//   열기·/download/ 셸 제외(설치 담당), 엑셀 공유 시트/[파일 받기] 막대(엑셀 담당), IDB 캐시 복구
//   (tc-sync.js 재작성 — idb-keyval 주입을 버리고 직접 IndexedDB 를 연다)·수업 저장 낙관적 동시성
//   (동기화 담당). tc-sync.js 는 index.html 과 한 짝이라 아래 셸 규칙(NetworkFirst)에 함께 넣었다 —
//   옛 tc-sync.js 가 브라우저 HTTP 캐시에 남으면 새 index.html 이 부르는 함수가 없어 캐시 복구가 죽는다.
// ★ 2026-10-14 v43→v44 — PC 원본 통합판: 기관 모드별 웹 화면 적응(종료 처리 중·PC 오프라인·[폴더 동기화] 브릿지 위임·
//   분석 202 요청 접수), 엑셀 구현을 공유 모듈 tc-xlsx.js 로 이전(index.html 과 한 짝 — 아래 셸 규칙에 포함),
//   409 응답 뒤 화면 상태를 서버와 일치, 컨트롤 DB 일시 오류(503 CONTROL_DOWN) 안내. 옛 셸이 남으면 새 index.html 이
//   부르는 tc-xlsx.js 함수가 없어 엑셀 내려받기·올리기가 죽고, PC 모드 기관에서 웹이 서버 원본처럼 저장을 시도한다.
// ★ 2026-10-14 v44→v45 — 통합 후속 수정(fixer): [폴더 동기화] 브릿지 요약(bridgePlanSummary)에 "명단에서 빠짐 N명"·
//   "건너뛴 항목 N건" 표시 추가. 옛 셸이 남으면 담당자가 명단 탈락·건너뜀을 모른 채 PC 에서 [반영] 한다.
// ★ 2026-10-14 v45→v46 — 보안 탭에 원본 PC 전환 동작(관리자: [원본 PC로 전환 시작]·승인 코드 표시·[전환 취소]·[원본 PC 교체])
//   추가(PM 결정) + 다운로드 카드 문구. 옛 셸이 남으면 관리자가 새 버튼을 못 보고 운영자 절차를 다시 찾는다.
// ★ 2026-10-14 v46→v47 — [전환 취소] 뒤 "전환 중 요청했던 수업 삭제 N건은 실행되지 않았습니다" 안내·종료 대기 표시 해제(최종 검수 M3).
// ── 정본 main(bafeead·522beb8)이 따로 올린 번호(이 사본의 v43·v44 와 다른 판) — 병합 때 기록만 남긴다:
// [정본 main] v43 (2026-10-14) — 관리자 인증 뒤 2면 노트·책갈피와 외부 이용안내/개인정보 disclosure를
// [정본 main]   정리하고, 상단 도움말·하단 로고 정렬과 노트 프레임을 화면 전반에 맞췄다.
// [정본 main]   옛 셸이 남으면 관리자 화면의 좌우 패널·법적 안내 구조와 버튼 위치가 최신 화면과 어긋난다.
// [정본 main] v44 (2026-10-14) — 중복 도움말 버튼과 중첩 프레임 선을 정리해 하나의 우측 상단 도움말과 노트 경계를 유지한다.
// ★ 2026-10-14 v47→v48 — 정본 main 522beb8(노트형 프레임·관리자 2면 UI·도움말 정리, 그쪽 v44)을 PC 원본 통합판(v47)에 병합.
//   두 갈래 셸이 섞인 옛 캐시가 남으면 관리자 2면 화면·전환 동작 카드 중 한쪽이 옛 모양으로 보인다.
// ── 2026-10-14 라이브 v48 이후 이번 배포까지(한 번에 v53 으로 나간다 — 판마다 한 줄):
//   v49 — paper-flip.js 절대 경로(/yh/ 같은 깊은 주소에서 index.html 이 대신 나가던 틈 · front-pages-asset-refs-test).
//   v50 — 전환 카드 승인 코드 표시 id 를 pcSwitchCode 로(옛 #pcCode 입력과 겹쳐 숨은 input 에 써지던 결함 · front-unique-ids-test).
//   v51 — PC 원본 모드 전환 카드에 "이 브라우저를 PC 와 연결"(웹 연결 코드) 칸(옛 [PC 연결 설정]은 숨겨져 있었다).
//   v52 — 접속 IP 고정(feat/ip-lock 병합): 관리 › 보안 › [접속 IP 고정] 칸 · 403 IP_NOT_ALLOWED 안내.
//   v53 — 11차 묶음: IP 차단 화면은 차단 안내 하나만(빈 목록 문구 숨김) · 입력 있는 관리 칸을 펼치면 두 면 폭 · 승인 코드 한 줄 ·
//         PC 연결 칸 실패 때 입력 비움 · 옛 폴더 이관이 연결을 막지 않음.
//   v54 — 관리자 노트 우측 책갈피의 세로 라벨·선택 색과 두 면 제목을 새 기준선으로 정리.
//   v55 — /yh·/demo 노트 프레임·하단 로고 정렬과 공개 화면 상단 연결 버튼·도움말 표시를 정리.
//   v56 — 관리자 인증 직후 관리 2면과 다섯 설정 책갈피를 먼저 열고, 주요 업무 복귀 버튼을 페이지 안에 배치.
//   옛 셸이 남으면 승인 코드가 안 보이고, PC 연결 칸·IP 고정 칸이 없으며, IP 로 막힌 담당자가 일반 오류만 보거나
//   "등록된 수업이 없습니다" 를 차단 안내와 같이 보고, 좁은 칸에서 IP 고정 입력이 몇 글자씩 접힌다.
// ★ 2026-10-29 v58→v59 — 운영 주소·OAuth client ID 를 index.html 앞쪽 TC_DEPLOY_CONFIG 한 곳으로 모음(값은 그대로) ·
//   결석 알림 미리보기 발신 표시를 지금 기관명으로 · 개발자 화면 참고표에서 비공개 저장소·DB 이름 제거.
//   누를 것은 바뀌지 않지만 셸 내용이 바뀌었으므로 옛 셸이 남지 않게 올린다.
// ★ 2026-10-29 v59→v60 — 결석자 발송: 자동발송 건 표식·기본 선택 제외, 서버 제외 목록 반영,
//   [자동발송된 분께 다시 보내기] 버튼(확인 후 resendAuto), 502 확인불가/확정실패 구분. 누를 것이 바뀌었다.
// ★ 2026-10-29 v60→v61 — 자동발송 장치 카드에 "오늘 미발송 N건 · 어제 M건 · 확인불가 K건 — 자동으로 다시 보내지 않습니다" 줄.
// ★ 2026-11-01 W16 v61→v62 — index.html 이 /wasm/tc-web.js(Rust→WASM)를 싣고, 순수 함수·업무 로직·HTML 문자열·학사일정 검증·명부·paper-flip 계산부가
//   TcWeb 이 있으면 Rust 를 부른다(팀 작업 중 v62~v66 으로 올렸던 것을 통합 때 한 번으로 합침). 누를 것은 그대로지만 셸이 바뀌었다.
// ★ 2026-11-04 v62→v63 — 화면 아래(stage-footer)에 판 표시 "v1.0.0 (커밋)" 한 줄(빌드가 만드는 /version.json 을 읽음). 누를 것은 그대로지만 셸이 바뀌었다.
// ★ 2026-11-12 v64→v65 — 2차 지적 1-2: 로그아웃 뒤 늦게 온 응답(토큰 갱신·동기화 키·강사 코드 등)을 api()/apiGet() 한 곳에서 버림. 누를 것은 그대로지만 셸이 바뀌었다.
// ★ 2026-11-25 v65→v66 — 로그아웃하면 명단 미리보기·엑셀/폴더 변경안과 그 [저장]·[이대로 반영] 버튼이 사라짐(다른 기관으로 다시 로그인해 앞 기관 자료를 저장하던 결함) · 마지막에 시작한 로그인만 유효 · PC 연결 안내 문구. 누를 것이 바뀌었다.
const SHELL_CACHE = "tc-shell-v66";

// ★ 손글씨 서체는 셸과 **다른 캐시**에 담는다 — 섞으면 안 되는 이유가 분명하다.
//   위 SHELL_CACHE 는 "담당자가 눌러야 하는 것이 바뀔 때마다" 올리는 상수다(v17 까지 왔다).
//   폰트를 같은 캐시에 넣으면 버튼 하나 고쳐 v18 로 올릴 때마다 activate 가 v17 을 지우면서
//   **2.4MB 짜리 -rest 까지 함께 버린다.** 그러면 현장(휴대폰·기관 와이파이)은 배포 때마다
//   폰트를 다시 받는다. 화면이 바뀌는 주기와 글꼴이 바뀌는 주기는 아무 상관이 없다.
//   폰트는 판을 **파일명으로** 구분한다(deploy/_headers 의 immutable 주석과 같은 약속 —
//   내용을 바꿀 때는 덮어쓰지 말고 새 파일명으로 올린다). 그래서 셸 버전과 수명을 같이할
//   이유가 없고, 이 상수는 파일명 규칙이 깨졌을 때에만 올린다.
//   ⚠️ 이 이름은 반드시 아래 CURRENT_CACHES 에 들어 있어야 한다 — 빠지면 activate 가
//     매번 통째로 지워서 "프리캐시" 가 아무 일도 하지 않는 상태가 된다(조용히 느려질 뿐이라
//     아무도 못 알아챈다).
const FONT_CACHE = "tc-fonts-v1";

// ★ 기관 주소 기억 칸 — 알림을 눌렀을 때 어느 기관 화면을 열지 SW 가 기억해 두는 곳이다(아래
//   "웹 푸시" 절의 notificationclick 참고). 셸 캐시와 **다른 이름**인 이유는 FONT_CACHE 와 같다 —
//   셸 버전을 올릴 때마다 지워지면 배포 직후 알림이 다시 "기관 주소가 필요합니다" 로 떨어진다.
//   ⚠️ 이 이름도 CURRENT_CACHES 에 있어야 한다. 빠지면 activate 가 매번 지운다.
const META_CACHE = "tc-meta-v1";

const CURRENT_CACHES = [SHELL_CACHE, FONT_CACHE, META_CACHE];

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => !CURRENT_CACHES.includes(key))
          .map((key) => caches.delete(key))
      )
    )
  );
});

// MSAL 팝업 착지 페이지 · robots.txt 는 앱 셸이 아니다 — 캐시하지 않고
// 항상 네트워크 그대로 통과시킨다(redirect.html 은 비어 있어야만 하는 페이지,
// deploy/redirect.html 주석 참고).
// ★ 설치본 zip 도 셸이 아니다. 빼지 않으면 아래 navigate 규칙이 이 요청을 잡아
//   23MB 짜리 파일을 **셸 캐시에 넣고** 그 뒤로는 캐시본을 내준다 — 새 판을 배포해도
//   담당자는 옛 설치본을 계속 받는다. 링크 한 줄이 조용히 낡는 자리다.
// ★ 2026-10-13 — 예전에는 설치본 zip 한 개만 이름으로 적어 두어서, 주 경로인 **포터블 zip**
//   과 매뉴얼 txt 는 빠져 있었다(담당자가 받는 것은 대부분 포터블이다). 파일을 이름으로 적으면
//   새 파일을 올릴 때마다 또 빠진다. 그래서 /download/ 아래는 **통째로** 셸이 아니라고 본다.
//   scripts/build-pages.mjs 의 PUBLIC·OPTIONAL 에 있는 download/* 전부가 여기에 걸리는지는
//   test/front-install-sw-test.mjs 가 본다.
const SHELL_EXCLUDE_PATHS = ["/redirect.html", "/robots.txt"];
const SHELL_EXCLUDE_PREFIXES = ["/download/"];
const isShellExcluded = (pathname) =>
  SHELL_EXCLUDE_PATHS.includes(pathname) ||
  SHELL_EXCLUDE_PREFIXES.some((prefix) => pathname.startsWith(prefix));

// 온라인에서는 배포된 최신 UI를 먼저 받는다. 이전 캐시를 먼저 돌려주면
// 승인된 버튼·툴팁이 다음 방문까지 나타나지 않을 수 있다.
// 응답이 3초 이상 지연되거나 오프라인이면 기존 셸로 폴백한다.
// API는 아래 NetworkOnly 경로로 유지하며 화면 셸만 캐시한다.
workbox.routing.registerRoute(
  ({ request, url }) =>
    request.mode === "navigate" && !isShellExcluded(url.pathname),
  new workbox.strategies.NetworkFirst({ cacheName: SHELL_CACHE, networkTimeoutSeconds: 3 })
);

// 위 navigate 매칭이 못 잡는 경우(프리페치 등 document 가 아닌 방식으로
// index.html 자체를 직접 요청하는 경우)를 위한 보강 규칙 — 대상은 여전히
// 앱 셸(루트/색인 파일)뿐이다.
workbox.routing.registerRoute(
  ({ url }) => url.pathname === "/" || url.pathname === "/index.html",
  new workbox.strategies.NetworkFirst({ cacheName: SHELL_CACHE, networkTimeoutSeconds: 3 })
);

// ★ 2026-10-13 v43 — tc-sync.js(로컬 캐시 모듈)는 index.html 과 **한 짝**인 셸의 일부다. index.html 이
//   부르는 함수(tcSyncFetch·tcSyncClear)가 이 파일에 있으므로 둘의 판이 어긋나면 캐시 복구가 조용히
//   죽는다. 셸과 같은 캐시·같은 전략(NetworkFirst)으로 두어 새 판이 함께 내려가고, 오프라인에서는
//   마지막 셸과 같은 판이 나오게 한다. API 처럼 NetworkOnly 로 두지 않는 이유 — 오프라인 첫 화면에서
//   이 파일이 없으면 캐시 즉시 렌더(loadFromCache)가 빈손이 된다.
// ★ 2026-10-14 PC 원본(web-adapt) — tc-xlsx.js(엑셀 공유 모듈)도 같은 이유로 셸의 일부다: index.html 의 엑셀 호출부가
//   이 파일의 전역 함수(xlsxBlob·xlsxParse·fsPlanFromWorkbook …)를 부른다. 판이 어긋나면 내려받기·올리기가 조용히 죽는다.
//   (SHELL_CACHE 는 통합 때 한 번만 올린다 — 여기서 올리지 않는다.)
// ★ W16(2026-11-01) — /wasm/tc-web.js(Rust→WASM, 바이트는 파일 안에 base64)도 같은 짝이다. tc-xlsx.js·tc-sync.js·index.html 의
//   래퍼가 이 파일의 TcWeb 을 부른다. 셸과 같은 캐시·같은 전략이라 오프라인 첫 화면에서도 같은 판의 WASM 이 나온다.
workbox.routing.registerRoute(
  ({ url }) => url.pathname === "/tc-sync.js" || url.pathname === "/tc-xlsx.js" || url.pathname === "/wasm/tc-web.js",
  new workbox.strategies.NetworkFirst({ cacheName: SHELL_CACHE, networkTimeoutSeconds: 3 })
);

// ★ 왜 API 는 NetworkOnly 인가 — /api/* 는 출석·기관 정보·로그인 등 그 순간의
//   개인정보/최신 데이터다. 캐시했다가 오래된 값을 보여주면(다른 담당자 정보,
//   지난 시간 출석부 등) 사고로 이어진다. 그래서 아예 캐시 레이어를 거치지
//   않고 항상 네트워크로만 보낸다 — 디스크에 개인정보가 남을 통로 자체를
//   없앤다.
workbox.routing.registerRoute(
  ({ url }) => url.pathname.startsWith("/api/"),
  new workbox.strategies.NetworkOnly()
);

// ★ 설치본은 항상 네트워크에서 받는다 — 캐시에 두면 용량(23MB)을 먹고, 새 판을 배포한
//   뒤에도 옛 파일이 내려간다. 받는 일이 기관마다 한두 번이라 캐시할 이유도 없다.
workbox.routing.registerRoute(
  ({ url }) => url.pathname.startsWith("/download/"),
  new workbox.strategies.NetworkOnly()
);

// ═══════════════════════════════════════════════════════════════════════════
// 자체 호스팅 폰트 — **서체가 두 벌이다** (2026-09-16)
//   · nanum-handwriting-grandpa-{ks,rest}.woff2   손글씨 — 강사 동선
//   · tc-square-round-{regular,bold}.woff2        고딕   — 담당자·관리자 업무 화면
//   아래 규칙은 /fonts/ 아래 **전부**를 같은 방식으로 다룬다. 서체가 몇 벌이든 손댈 일이 없다.
//
// ★ 왜 CacheFirst 인가 — 폰트는 내용이 바뀌지 않는 정적 자산이고, _headers 가
//   `max-age=31536000, immutable` 을 붙여 "이 주소의 내용은 절대 안 바뀐다"고
//   이미 선언해 둔 파일이다. 셸처럼 NetworkFirst 로 두면 캐시에 있는데도 매번
//   네트워크를 먼저 때리고 3초까지 기다린다 — 바뀌지 않을 것을 확인하려고
//   현장 휴대폰의 회선을 쓰는 셈이다. 캐시에 있으면 그냥 캐시에서 준다.
//
// ★ 왜 이 한 곳만 workbox 전략 객체를 안 쓰는가 — 아래 isFontResponse 가드 때문이다.
//   _redirects 의 `/*  /index.html  200` 이 폰트를 삼키면 **200 OK 로 HTML 이 내려온다**
//   (404 가 아니다). 폰트는 OPTIONAL 이라 파일이 아예 없는 배포에서도 똑같이 200 HTML 이다.
//   그것을 그대로 캐시에 넣으면 CacheFirst 가 그 뒤로 **계속 HTML 을 폰트로 내주고**,
//   나중에 폰트를 제대로 올려도 FONT_CACHE 를 올리기 전까지 글씨체가 돌아오지 않는다.
//   상태 코드로는 구분이 안 되므로 Content-Type 으로 거른다. workbox 의 CacheFirst 에
//   같은 가드를 붙이려면 cacheWillUpdate 플러그인을 얹어야 하는데, 그러면 아래 열 줄보다
//   길어진다. 그리고 이 파일 머리말이 말하는 workbox 의 값어치(갱신 경합 처리)는
//   **바뀌지 않는 파일에는 해당하지 않는다** — 되받아 확인할 것이 없으니 경합도 없다.
//   ※ 곁가지 — 이 규칙은 /fonts/OFL.txt 도 잡지만 text/plain 이라 캐시에 들어가지 않고
//     그대로 통과한다. 라이선스 전문은 브라우저가 요청할 일도 없다.
const FONT_PATH_PREFIX = "/fonts/";

// ★ 프리캐시 = **화면이 실제로 쓰는 서체만** (2026-10-29 정본에 반영 — 제출본과 같은 판단).
//   근거: deploy/index.html 「글꼴 경계」 (1) 블록의 :root 가 --ui-font·--data-font 를 둘 다
//   var(--font-round) 로 둔다. 진입 표지·공개 첫 화면·코드 게이트·강사 출석부까지 전 화면이 라운드다.
//   --font-hand(손글씨)는 정의만 남아 있고 var(--font-hand) 를 쓰는 규칙이 없다(되돌리기용).
//     · tc-square-round-regular.woff2  159,772바이트  (weight 400)
//     · tc-square-round-bold.woff2     164,764바이트  (weight 700)
//   합쳐 324KB 다. 강사 출석부의 이름(.teacher-name)이 700 이라 **Bold 도 첫 화면 자산이다**.
//
//   ★ 손글씨(nanum-handwriting-grandpa-*)를 여기서 **뺀 이유** — 화면에 손글씨가 나오는 자리가
//     한 곳도 없다. 파일과 @font-face 는 되돌리기용으로 남겨 두지만, CSS @font-face 와 달리
//     프리캐시는 "쓰이는 글자가 없으면 안 받는다" 가 성립하지 않는다 — 남겨 두면 아무도 안 쓰는
//     560,592바이트를 첫 방문마다 현장 휴대폰 회선으로 당긴다. 되돌릴 때는 이 목록도 함께 되돌린다.
//
//   ★ 라운드를 -ks/-rest 로 쪼개지 않은 것은 정상이다(한 굵기에 파일 하나).
//     사유는 scripts/build-pages.mjs 의 OPTIONAL 주석에 적혀 있다.
const FONT_PRECACHE = [
  "/fonts/tc-square-round-regular.woff2",
  "/fonts/tc-square-round-bold.woff2",
];

// 폰트로 쓸 수 있는 응답인가 — 위 주석의 "200 OK 짜리 HTML" 을 걸러내는 자리.
const isFontResponse = (res) =>
  !!res && res.ok &&
  (res.headers.get("content-type") || "").toLowerCase().includes("font");

async function fetchFont(cache, request) {
  const res = await fetch(request);
  if (isFontResponse(res)) await cache.put(request, res.clone());
  return res;               // 폰트가 아니면 캐시에 남기지 않고 그대로 돌려준다
}

workbox.routing.registerRoute(
  ({ url }) => url.pathname.startsWith(FONT_PATH_PREFIX),
  async ({ request }) => {
    const cache = await caches.open(FONT_CACHE);
    return (await cache.match(request)) || fetchFont(cache, request);
  }
);

// ★ 설치가 폰트 때문에 실패하면 안 된다 — 그래서 workbox 프리캐시를 쓰지 않는다.
//   workbox-precaching 은 addAll 계열이라 목록 중 **하나만 실패해도 install 전체가
//   거부**되고, 그러면 새 서비스 워커가 활성화되지 않아 오프라인 폴백도 푸시 알림도
//   같이 죽는다. 글꼴 하나 못 받은 대가로는 너무 크다(폰트는 없어도 대체 글꼴로
//   화면이 그대로 돈다 — scripts/build-pages.mjs 가 이것을 OPTIONAL 에 둔 이유와 같다).
//   여기서는 실패를 삼키고 넘어간다. 못 받았으면 다음에 화면이 그 글자를 그릴 때
//   위 런타임 규칙이 다시 받아 온다.
self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(FONT_CACHE);
      for (const url of FONT_PRECACHE) {
        if (await cache.match(url)) continue;        // 이전 판에서 이미 받아 뒀다
        await fetchFont(cache, new Request(url, { cache: "reload" }));
      }
    } catch {
      // 의도적으로 삼킨다. 여기서 던지면 install 이 실패한다.
    }
  })());
});

// ★ 오프라인 폴백 — 네트워크가 완전히 끊긴 상태에서 새 화면 이동을 시도하면
//   (저장된 현재 경로의 셸까지 없는 경우)
//   마지막으로 캐시해 둔 셸을 대신 돌려준다. 담당자가 현장에서 신호가 끊겨도
//   "빈 화면/오류" 대신 최소한 앱 껍데기는 뜨게 한다.
workbox.routing.setCatchHandler(async ({ event }) => {
  if (event.request.mode === "navigate") {
    const cache = await caches.open(SHELL_CACHE);
    return (
      (await cache.match("/index.html")) ||
      (await cache.match("/")) ||
      Response.error()
    );
  }
  return Response.error();
});

// ═══════════════════════════════════════════════════════════════════════════
// 웹 푸시 — 직원 즉시 알림 (2026-09-09)
//
// ★ 서버는 **본문을 보내지 않는다**(payload-less · worker/src/push.js 머리말).
//   그래서 event.data 는 항상 null 이고, 여기 붙박이 문구가 곧 알림 내용이다.
//   참여자 이름·회원번호·인원수 어느 것도 이 경로에 실리지 않는다 —
//   누가 결석했는지는 눌러서 로그인된 화면에서 본다.
//   ⚠️ 여기서 event.data 를 읽어 본문에 쓰는 코드를 나중에 더하지 말 것.
//     그러려면 서버가 본문을 암호화해 보내야 하고, 그것은 "알림에 참여자 정보를 싣는다"
//     는 결정이다(설계에서 일부러 하지 않기로 한 것이다).
//
// ★ userVisibleOnly 로 구독하므로 push 를 받고도 알림을 **안 띄우면 안 된다** —
//   브라우저가 몇 번 봐주다가 구독을 끊는다. 그래서 무조건 showNotification 한다.
const PUSH_TITLE = "오늘의연결";
const PUSH_BODY = "확인이 필요한 결석이 있습니다 — 눌러서 확인하세요";
// tag 를 고정해 같은 알림이 쌓이지 않게 한다(여러 번 와도 화면에는 하나).
const PUSH_TAG = "tc-absence";

// ─── 알림을 누르면 **어느 기관 주소**를 여는가 (2026-10-13) ─────────────────────────
// ★ 겪은 결함 — 예전에는 열린 창이 없으면 openWindow("/") 였다. 새 창은 sessionStorage 가
//   비어 있어 기관을 알 길이 없고, 담당자는 알림을 누르자마자 "기관 주소가 필요합니다" 를 봤다.
//   (주석은 "기관 주소(/yh 등)로 들어간다" 고 적혀 있었으나 사실이 아니었다.)
// ★ 서버가 본문을 보내지 않으므로(위 머리말) 기관 주소도 알림에 실려 오지 않는다. 그래서 SW 가
//   스스로 기억한다. 두 칸이다 —
//     push  이 기기에서 [이 기기로 알림 받기] 를 누른 기관 — 화면이 postMessage 로 알려 준다
//     last  이 기기가 마지막으로 연 기관 주소 — navigate 요청을 SW 가 지켜보다 적는다
//   고르는 순서: 알림에 적어 둔 경로 → push → last → "/".
// ★ 열린 주소는 반드시 INST_PATH_RE 를 통과한 "/슬러그" 꼴이어야 한다. "//다른호스트" 나
//   "https://…" 처럼 바깥으로 튀는 값은 여기서 걸러 "/" 로 떨어진다(open redirect 방지).
//   규칙은 index.html 의 INST_SLUG pick() 과 같다(영문 소문자·숫자·하이픈 2~32자, 예약어 제외).
//   ★ INST_RESERVED 는 index.html SLUG_RESERVED · head tcInstallHint · worker control.js RESERVED_SLUGS 와
//     같아야 한다(test/front-install-ui-test.mjs 가 대조한다). /download/… 같은 파일 주소는 두 칸이라
//     정규식에서 이미 걸러진다.
const INST_PATH_RE = /^\/[a-z0-9][a-z0-9-]{1,31}$/;
const INST_RESERVED = ["api","t","health","assets","static","public","admin","dev","setup","login","index","favicon"];
const safeInstPath = (p) => {
  if (typeof p !== "string" || !INST_PATH_RE.test(p)) return null;
  return INST_RESERVED.includes(p.slice(1)) ? null : p;
};
const INST_KEY = (kind) => `/__tc-meta/inst-${kind}`;   // 실제 요청 주소가 아니라 캐시 열쇠일 뿐이다
async function rememberInst(kind, path) {
  const safe = safeInstPath(path);
  if (!safe) return;
  try {
    const cache = await caches.open(META_CACHE);
    await cache.put(INST_KEY(kind), new Response(safe, { headers: { "content-type": "text/plain" } }));
  } catch { /* 기억 못 해도 알림은 "/" 로 열린다 — 여기서 던질 이유가 없다 */ }
}
async function forgetInst(kind) {
  try { const cache = await caches.open(META_CACHE); await cache.delete(INST_KEY(kind)); } catch { /* 없으면 그만 */ }
}
async function recallInst(kind) {
  try {
    const cache = await caches.open(META_CACHE);
    const res = await cache.match(INST_KEY(kind));
    return res ? safeInstPath((await res.text()).trim()) : null;
  } catch { return null; }
}
async function notificationTargetPath(data) {
  return safeInstPath(data && data.path) || (await recallInst("push")) || (await recallInst("last")) || "/";
}

// last — 기관 주소로 들어오는 화면 이동을 지켜보다 적어 둔다. respondWith 를 부르지 않으므로
//   응답은 아래 workbox 규칙이 그대로 낸다(관찰만 한다).
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.mode !== "navigate") return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  const path = safeInstPath(url.pathname.replace(/\/+$/, ""));
  if (path) event.waitUntil(rememberInst("last", path));
});

// push — 화면이 [이 기기로 알림 받기] 를 마친 뒤(또는 이미 구독한 기기가 화면을 열 때)
//   { type:"tc-inst", slug, push:true } 를 보낸다. [이 기기 알림 끄기] 는 { type:"tc-inst-forget", push:true }.
//   창(window)에서 온 메시지만 받는다 — 다른 워커 등에서 온 값으로 기억을 바꾸지 않는다.
self.addEventListener("message", (event) => {
  const d = event.data;
  if (!event.source || event.source.type !== "window") return;
  if (d && d.type === "tc-inst-forget" && d.push === true) {
    if (event.waitUntil) event.waitUntil(forgetInst("push"));
    return;
  }
  if (!d || d.type !== "tc-inst" || typeof d.slug !== "string") return;
  const path = "/" + d.slug;
  const jobs = [rememberInst("last", path)];
  if (d.push === true) jobs.push(rememberInst("push", path));
  if (event.waitUntil) event.waitUntil(Promise.all(jobs));
});

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    // ⚠️ event.data 는 읽지 않는다(위 머리말). 경로는 SW 가 기억한 값이다.
    const path = await notificationTargetPath(null);
    await self.registration.showNotification(PUSH_TITLE, {
      body: PUSH_BODY,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: PUSH_TAG,
      renotify: true,      // 같은 tag 여도 다시 알린다(새 결석이 생긴 것이므로)
      requireInteraction: false,
      data: { at: Date.now(), path },
    });
  })());
});

// 알림을 누르면 그 기관 주소의 창을 앞으로 가져오고, 없으면 그 주소로 새로 연다.
// ★ 새 창을 무조건 열면 담당자 화면이 여러 개 뜨고, 그중 어느 것이 최신인지 헷갈린다.
//   그래서 순서가 이렇다 —
//     ① 같은 기관 주소의 창이 있으면 그 창을 앞으로(새로 고치지 않는다 — 입력 중일 수 있다)
//     ② 기관이 정해지지 않은 창("/" 등)이 있으면 그 창을 기관 주소로 옮기고 앞으로
//     ③ 다른 기관의 창만 있으면 건드리지 않고 새 창(남의 기관 화면을 갈아엎지 않는다)
//     ④ 열린 창이 없으면 새 창
//   기관을 모르면(target "/") 예전처럼 아무 창이나 앞으로 가져온다.
// — 로그인 상태는 열린 화면이 스스로 판단한다.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = await notificationTargetPath(event.notification && event.notification.data);
    // 최상위 창만 후보다(iframe 안의 문서는 앞으로 가져올 수도, 기관 화면일 수도 없다).
    const clients = (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))
      .filter((c) => !c.frameType || c.frameType === "top-level");
    // 창의 기관 = 경로 첫 칸(소문자). /yh/x · /YH 도 /yh 창으로 본다 — index.html 의 pick() 과 같은 잣대다.
    const pathOf = (c) => {
      try { const seg = (new URL(c.url).pathname.split("/")[1] || "").toLowerCase(); return seg ? "/" + seg : "/"; }
      catch { return ""; }
    };
    if (target === "/") {
      for (const c of clients) if ("focus" in c) return c.focus();
    } else {
      const same = clients.find((c) => pathOf(c) === target && "focus" in c);
      if (same) return same.focus();
      const blank = clients.find((c) => !safeInstPath(pathOf(c)) && "navigate" in c);
      if (blank) {
        try {
          // 먼저 focus — 알림 클릭의 사용자 활성화가 살아 있을 때 창을 앞으로 가져와야 한다.
          if ("focus" in blank) await blank.focus();
          return await blank.navigate(target);
        } catch { /* navigate 는 SW 가 제어하지 않는 창이면 거부된다 — 아래에서 새 창으로 연다 */ }
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});

// 브라우저가 구독을 갱신하면(만료·키 교체) 옛 endpoint 가 죽는다.
// ★ 여기서 서버에 새 주소를 알릴 수는 없다 — 이 이벤트에는 로그인 토큰이 없다.
//   서버는 404/410 을 받으면 그 줄을 지우고(push.js), 담당자가 다음에 화면을 열 때
//   [알림 받기] 상태가 '꺼짐' 으로 보이므로 다시 누르면 된다. 조용히 사라지지는 않는다.
self.addEventListener("pushsubscriptionchange", (event) => {
  // 알림만 남긴다 — 사람이 다시 눌러야 한다는 것을 알 수 있게.
  event.waitUntil(
    self.registration.showNotification(PUSH_TITLE, {
      body: "알림 설정이 만료되었습니다 — 화면을 열어 [알림 받기]를 다시 눌러 주세요",
      icon: "/icon-192.png",
      tag: "tc-push-expired",
    }),
  );
});
