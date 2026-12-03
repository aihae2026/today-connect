# 오늘의연결 (Today's Connection)

사회교육 프로그램의 출결을 강사가 태블릿으로 기록하고, 결석한 참여자를
담당자가 그날 안에 확인·연락할 수 있게 하는 시스템입니다.

노인복지관의 프로그램에서 어르신 한 분이 이유 없이 결석했을 때, 그 사실이
담당자에게 **그날** 닿게 하는 것이 이 소프트웨어의 목적입니다.

---

## 구성

| 부분 | 위치 | 기술 |
|---|---|---|
| 프론트 (PWA) | `deploy/` | 정적 HTML · 서비스워커 · Cloudflare Pages |
| 서버 API | `backend-base/worker/` | Cloudflare Workers · Hono · D1 |
| 로컬 동기화 프로그램 | `agent/` | Node.js 20+ · 단일 실행파일 |
| 스키마·이관 | `backend-base/sql/` | SQLite (D1) |
| Rust 판 (운영 빌드) | `rust/` | Rust · workers-rs(WASM) · 네이티브 실행파일 |

**운영은 Rust 판으로 빌드해 돌립니다.** 서버 워커·화면 계산부(`deploy/wasm/tc-web.js`)·기관 PC 프로그램이
`rust/` 에서 나옵니다. 위 표의 JavaScript 코드는 같은 동작의 **기준(시험 오라클)** 으로 유지합니다 —
Rust 판은 JS 원본의 시험을 단언 그대로 돌려 같은 결과를 내는지로 검증합니다. 빌드·시험 방법은
[rust/README.md](rust/README.md) 에 있습니다.

**기관마다 별도의 데이터베이스를 씁니다.** 여러 기관의 참여자 데이터를 한
데이터베이스에 섞지 않습니다. 자세한 이유는 `backend-base/worker/wrangler.toml`
의 주석에 있습니다.

## 동작 방식 (요약)

```
강사 태블릿 ──강사코드──▶ 서버(Workers + D1) ──웹푸시──▶ 담당자 기기
                              │
                              │ 가명 출결(성명 없음)
                              ▼
                        기관 PC 동기화 프로그램
                              │ 로컬 명부와 대조해 실명 복원
                              ▼
                        실명 출석부 · 연락메모
                              │
                              └──수신번호·문구 전달──▶ 서버(저장 안 함) ──▶ SENS 발송
```

- 서버에 저장되는 참여자 정보는 **회원번호와 성명, 출결 기록**입니다.
- **전화번호는 서버 DB에 저장하지 않습니다.** 클라우드형 문자 발송 때
  수신번호와 문자 내용은 Cloudflare Worker를 거쳐 Naver Cloud SENS로
  전송됩니다(관리자 화면의 수동 발송 `POST /api/sms/send`, 기관 PC 프로그램의
  자동 발송 `POST /api/sms/send-auto`).
- 결석 사유의 내용과 상담 메모는 서버에 남지 않습니다 — 저장할 칸이 없습니다.
- 연결추천(AI) — 서버는 기관명·기준일·회원번호·출결 지표(마지막 연락 직원
  이메일 포함)를 같은 Cloudflare 안의 비공개 분석 워커로 넘깁니다. 분석 워커는
  규칙으로 고른 상위 20명에 대해 **출결 지표와 근거 코드만** Workers AI 모델에
  보냅니다. 이름·회원번호·기관명·연락처·메모·직원 이메일은 모델에 가지 않습니다.

정확한 항목과 근거는
[개인정보처리방침](docs/legal/개인정보처리방침.md) 제5조(저장 항목)·
제6조의2(연결추천 분석)·제7조(처리위탁)에 파일·함수·라우트 이름와 함께 정리되어
있습니다. 서비스 화면의 「개인정보 처리방침」 모아 보기는 화면 안내 요약이며,
정식 방침은 이 문서입니다.

## 문서

| 문서 | 내용 |
|---|---|
| [docs/self-hosting.md](docs/self-hosting.md) | **직접 운영하려는 기관** — 바꿔야 하는 설정값·비밀값 이름·외부 서비스 |
| [agent/README.md](agent/README.md) | 동기화 프로그램 설치·운영 |
| [backend-base/README.md](backend-base/README.md) | 서버 배포, 기관 증설 절차 |
| [docs/local-first-pwa-design.md](docs/local-first-pwa-design.md) | 로컬 원본 DB·종단간 암호화 중계 설계 |
| [docs/local-first-runtime.md](docs/local-first-runtime.md) | 그 실행 코드의 실행·검수 안내 |
| [rust/README.md](rust/README.md) | Rust 판 구성·빌드·시험 |
| [docs/pc-original-design-appendix.md](docs/pc-original-design-appendix.md) | PC 원본 방식의 서버 계약·PC 스키마 |

## 법률·라이선스 문서

| 문서 | 대상 |
|---|---|
| [배포 시 라이선스 준수 가이드](docs/legal/배포-라이선스-준수.md) | 코드를 배포·포크하는 사람 |
| [서비스 이용약관](docs/legal/서비스이용약관.md) | 서비스를 이용하는 기관 |
| [개인정보처리방침](docs/legal/개인정보처리방침.md) | 모든 이용자 |
| [개인정보 처리위탁 계약서](docs/legal/개인정보-처리위탁-계약서.md) | 기관과 체결하는 계약 |
| [데이터 파기 절차](docs/legal/데이터-파기-절차.md) | 운영자 |

## 이슈·기여와 지원 범위

- **받는 것** — 오류 제보, 보안 문제, 문서 보완을 중심으로 이슈와 PR 을 받습니다. 보안 문제는 공개 이슈 대신 [SECURITY.md](SECURITY.md) 의 절차로 알려 주십시오.
- **응답** — 운영 기관의 작은 팀이 관리합니다. 응답 시점은 보장하지 않으며, 보안 문제를 먼저 봅니다.
- **지원하지 않는 것** — 다른 기관의 설치·운영 대행, 기관별 맞춤 개발 요청, 운영 서버·데이터에 관한 문의.
- **공개 방식** — 운영 저장소와 공개 저장소를 나눠 두고, 운영 비밀값을 뺀 공개본을 판 번호(`VERSION`)와 [CHANGELOG.md](CHANGELOG.md) 로 묶어 반영합니다. 중대한 보안 수정은 정식 주기를 기다리지 않고 반영합니다. 동기화 대상·권한·외부 전송·저장/삭제 방식이 바뀌는 판은 변경 기록에 영향과 검증 결과를 함께 적습니다.
- 기여 방법은 [CONTRIBUTING.md](CONTRIBUTING.md) 를 보십시오.

## 라이선스

- **코드** — [Apache License 2.0](LICENSE). JavaScript 원본과 `rust/` 의 Rust 코드(서버·화면 계산부·기관 PC 프로그램) 모두 해당합니다.
- **문서** — [CC BY 4.0](LICENSE-DOCS)
- 제3자 구성요소 — [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) (npm 패키지 §1~§5 · Rust 크레이트 §7)
- 상표 — "오늘의연결", "ConnectnAI", 로고·아이콘은 ConnectnAI 의 표지이며
  라이선스로 사용 허락되지 않습니다. 포크는 환영하지만 다른 이름을 붙여
  주십시오. [NOTICE](NOTICE) 참고

Copyright 2026 ConnectnAI

> [!IMPORTANT]
> 이 소프트웨어는 참여자의 개인정보(성명·출결)를 처리하고, 문자 발송 시
> 연락처를 경유합니다. 직접 운영하려는 분은
> [배포-라이선스-준수.md §6.3](docs/legal/배포-라이선스-준수.md) 의
> "라이선스 밖의 의무"를 먼저 읽어 주십시오. 설정을 바꿀 자리는
> [docs/self-hosting.md](docs/self-hosting.md) 에 있습니다. 라이선스는 저작권 문제만
> 해결하고, 개인정보 보호법상 의무는 운영자에게 그대로 남습니다.

## 기여

[CONTRIBUTING.md](CONTRIBUTING.md) 를 봐 주십시오.
보안 취약점은 공개 이슈로 올리지 말고 [SECURITY.md](SECURITY.md) 의 절차를
따라 주십시오.

---

© 2026 ConnectnAI · 이 문서는 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.ko) 으로 제공됩니다.
