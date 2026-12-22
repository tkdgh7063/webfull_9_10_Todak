# GitHub 웹훅 처리 흐름

> 토닥윗미 백엔드 `apps/server/src/api/webhooks/github.webhook.controller.ts`, `services/github/webhook.service.ts` 기준. [포크 #3](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/3)(배달 순서 역전 보정) 이전 흐름이다.

```mermaid
flowchart TD
    subgraph GATE["수신 게이트: 위조 · 깨진 형식 · 재배달 걸러내기"]
        direction LR
        GH["GitHub 이벤트<br/>issues · PR · review · push"] -->|"POST /webhooks/github"| RAW["express.raw<br/>원본 바디 보존"]
        RAW --> SIG{"① HMAC-SHA256<br/>timingSafeEqual"}
        SIG -- 일치 --> ZOD{"② zod 형식 검증"}
        ZOD -- 통과 --> DEDUP{"③ Redis SET NX EX 600<br/>X-GitHub-Delivery"}
        DEDUP -- 키 획득 --> MAP{"레포 → 룸 매핑"}
        SIG -. 불일치 .-> X["걸러냄<br/>서명 불일치 → 401<br/>형식 오류 → 드롭, 키 소비 안 함 (#360)<br/>중복 배달 · 미추적 레포 → 200 무시"]
        ZOD -. 실패 .-> X
        DEDUP -. 이미 처리됨 .-> X
        MAP -. 없음 .-> X
    end

    GATE --> EV{"④ 이벤트별 zod 검증 후 분기"}

    EV -- "issues: opened" --> EXIST{"같은 (repoId, 이슈 번호)<br/>Todo가 있나"}
    EXIST -- 있음 --> ECHO["앱이 만든 이슈의 echo → 무시"]
    EXIST -- 없음 --> CREATE["Todo 생성<br/>담당자를 룸 멤버로 매칭 (#169)"]
    CREATE -- "P2002 unique 위반" --> RACE["앱이 먼저 저장함 → 멱등 무시 (#153)"]
    CREATE -- 성공 --> S1["todo:created<br/>+ new_issue 알림"]
    EV -- "issues: closed · reopened" --> S2["완료 상태 갱신<br/>todo:updated"]
    EV -- pull_request --> S3["PR 목록 캐시 무효화 (#365)<br/>pr:opened · merged · closed + 알림"]
    EV -- "review: submitted" --> S4["pr:reviewed + 알림"]
    EV -- push --> S5["commit:pushed"]
    EV -. "처리 중 예외" .-> UNDO["dedup 키 삭제 → 500 응답<br/>자동 재배달 없음<br/>사람이 재배달을 요청하면 다시 처리"]

    S1 & S2 & S3 & S4 & S5 --> ROOM["Socket.IO로 룸 접속자 화면에 실시간 반영"]
```

### 요약

- GitHub에서 생긴 변화(이슈·PR·리뷰·push)를 웹훅으로 받아 Todo 보드와 알림, 실시간 소켓 이벤트로 연결했다.
- 받는 쪽에서 **서명 검증 → 형식 검증 → 배달 ID 중복 차단 → DB unique 제약**의 순서로 걸러, 위조·재배달·echo 경합이 있어도 Todo가 한 번만 생긴다.
- 처리 중 실패하면 dedup 키를 지운다. GitHub은 실패한 배달을 [자동으로 다시 보내지 않으므로](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries), 사람이 3일 안에 재배달(Redeliver 버튼·API)을 요청해야 다시 처리된다. 요청하지 않으면 그 이벤트는 유실된다.

### 다이어그램 속 설계 판단 (면접에서 설명할 것)

| 단계                                                                                                                    | 왜 이렇게 했나                                                                                                                                                | 버린 대안·남은 한계                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| express.raw                                                                                                             | HMAC은 GitHub이 보낸 바이트 그대로 계산해야 한다. 전역 `express.json`이 먼저 파싱하면 원본이 사라져 서명이 맞지 않으므로 이 경로만 raw 파서로 먼저 마운트했다 |                                                                                                                                                                |
| timingSafeEqual                                                                                                         | 문자열 `===` 비교는 앞에서부터 다른 글자에서 멈춰 응답 시간 차이로 서명을 추측당할 수 있다(타이밍 공격)                                                       | 길이가 다르면 timingSafeEqual이 예외를 던지므로 길이를 먼저 비교                                                                                               |
| zod 검증을 dedup보다 앞에 ([#360](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/360))           | 형식이 깨진 페이로드는 재시도해도 똑같이 실패한다. 이 경우 dedup 키를 먼저 소비하면 의미 없이 키만 남는다                                                     | 처음([#153](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/153))엔 dedup이 가장 앞에 있었고 #360에서 순서를 정리했다                    |
| Redis `SET NX EX 600`                                                                                                   | 같은 배달 ID의 재배달을 원자적 한 번의 명령으로 걸러 낸다                                                                                                     | TTL 10분이 지나 재배달되면 다시 처리된다. 이슈 생성은 아래 unique 제약이 2차로 막는다                                                                          |
| 실패 시 dedup 키 삭제                                                                                                   | 사람이 요청한 재배달은 처음과 같은 `X-GitHub-Delivery`로 온다. 키를 남겨 두면 이 재배달도 "이미 처리됨"으로 버려진다                                          | GitHub이 자동으로 다시 보내지 않으므로 재배달을 요청하지 않으면 이벤트가 유실된다. 키 삭제가 실패하거나 처리 도중 서버가 죽으면 TTL(10분) 동안 재배달도 막힌다 |
| unique `(repoId, githubIssueNumber)`                                                                                    | 앱이 만든 이슈의 echo 웹훅과 앱의 Todo 저장이 동시에 오면 "조회 후 생성"만으로는 둘 다 통과한다. DB 제약으로 원천 차단                                        | 이 제약 때문에 앱 쪽이 P2002로 실패하는 새 문제가 생겼다 → 블로그(트러블슈팅 1)                                                                                |
| 알림을 "행을 실제로 만든 쪽"이 보냄 ([#309](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/309)) | 앱과 웹훅 중 누가 Todo를 만들든 알림은 정확히 1건                                                                                                             |                                                                                                                                                                |

### 본인 작업 / 팀원 작업 구분

| 부분                                                                                              | 작성자 (git log 기준)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 웹훅 라우트·컨트롤러·서비스 전체(서명 검증, zod 검증, dedup, 이벤트 분기, 알림 생성, 캐시 무효화) | **tkdgh7063** ([#112](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/112), [#153](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/153), [#169](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/169), [#203](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/203), [#210](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/210), [#213](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/213), [#309](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/309), [#360](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/360), [#365](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/365), [#370](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/370)) |
| `createTodos`의 보상·화해 로직                                                                    | **tkdgh7063** ([#152](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/152), [#181](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/181), 포크 #2). 함수 최초 구현과 컨트롤러의 `todo:created` emit은 팀원(Ellie-kang)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| unique 키를 룸 기준 → 레포 기준으로 전환                                                          | 팀원(Ellie-kang). 웹훅·삭제 쪽을 repoId 기준으로 맞춘 것은 본인([#213](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/213))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Socket.IO 서버·룸 입장 등 소켓 인프라, Redis·Prisma 클라이언트 설정                               | 팀원 (본인은 이 위에 이벤트만 추가)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

관련 문서: [이슈 동기화 연쇄 문제 트러블슈팅](./issue-sync-chain.md)
