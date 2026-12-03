# 운영 중계 서버 배포

중계는 Cloudflare D1·KV·R2·파일·큐를 사용하지 않는 휘발성 Node 프로세스다. 운영 DB나 개인정보가 중계 호스트에 생기지 않도록 별도 사용자·호스트로 배포한다.

1. `npm ci --omit=dev`로 중계 실행 의존성을 설치한다.
2. `/etc/todaysconnection/relay.env`를 root만 읽을 수 있게 만들고 `TC_RELAY_AGENTS`에 기관별 32바이트 이상 무작위 키를 JSON으로 넣는다. 키는 이 파일·비밀 저장소에만 둔다.
3. `relay.service.example`을 systemd 서비스로 등록하고 `systemctl enable --now todaysconnection-relay` 한다.
4. `relay.nginx.example`을 TLS 인증서와 도메인으로 채운다. 액세스·오류 로그, 프록시 버퍼·캐시, APM 요청 캡처에서 요청 본문과 Authorization을 제외한다.
5. `/api/relay/<기관코드>/poll`은 기관 PC가 주기적으로 호출한다. `/api/relay/<기관코드>/request`가 살아 있는 PC에 암호문을 전달하고 `/result`가 암호문 결과를 돌려준다. PC가 5초 이상 poll하지 않으면 request는 503이며 서버에 저장하지 않는다.
6. 단일 인스턴스만 실행한다. 수평 확장·재시작 시 메모리 대기 작업이 유실되므로 동일 작업ID 재시도를 안내한다. 운영 전 `npm run test:local`과 `npm run package:local` 결과를 보관한다.

운영 이관 전 확인: TLS 인증서·도메인, 키 주입, 개인정보 본문 로그 부재, 방화벽(8790 외부 차단), 시스템 시간, 디스크 쓰기·임시파일 생성 부재, 프로세스 재시작 시 요청 유실 동작, 기관별 키 분리. 실제 운영 도메인·자격은 이 저장소에 없다.
