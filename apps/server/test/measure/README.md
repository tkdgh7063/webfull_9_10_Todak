# 성과 수치 측정 스크립트

이력서·포트폴리오에 쓰는 수치를 재현하기 위한 측정 코드다. 일반 `pnpm test`, `pnpm test:integration`과 분리돼 있다.
결과는 터미널(stderr)과 `test/measure/results.jsonl`(gitignore)에 JSON 한 줄씩 남는다.

| 항목                                             | 파일                                                           | 실행                                                                         | 필요한 것                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1-3 동시 재생성 enqueue 건수 (#356)              | `test/integration/measure/regenerate-race.integration.test.ts` | `pnpm test:integration test/integration/measure`                             | 없음 (임베디드 Postgres 자동 기동)                                            |
| 1-4 PR 목록 캐시 hit vs GitHub 호출 (#274)       | `test/measure/pr-cache.measure.test.ts`                        | `MEASURE_GH_TOKEN=... pnpm measure test/measure/pr-cache`                    | 로컬 Redis, GitHub 토큰(읽기)                                                 |
| 1-5 #336 전후 입력 크기                          | `test/measure/minutes-input.measure.test.ts`                   | `TZ=UTC pnpm measure test/measure/minutes-input`                             | 없음. `ANTHROPIC_API_KEY`가 있으면 토큰 수까지                                |
| 1-6 회의록 생성 소요 시간                        | `test/measure/minutes-generation.measure.test.ts`              | `pnpm measure test/measure/minutes-generation`                               | 실제 `ANTHROPIC_API_KEY` (호출 비용 발생)                                     |
| 1-9 createTodos ↔ echo 웹훅 경합 (#181, 포크 #2) | `test/integration/measure/echo-race.integration.test.ts`       | `MEASURE_ROUNDS=30 pnpm test:integration test/integration/measure/echo-race` | 없음 (임베디드 Postgres). GitHub 호출은 지연을 준 가짜, 웹훅 핸들러·DB는 실제 |

## Before 값 재현 (1-3)

```bash
git worktree add ../todak-before fa47f2d^   # #356 직전
cp -r test/integration/measure ../todak-before/apps/server/test/integration/
cp test/measure/report.ts ../todak-before/apps/server/test/measure/report.ts
cd ../todak-before && pnpm install && cd apps/server && pnpm exec prisma generate
MEASURE_LABEL=before pnpm test:integration test/integration/measure   # 중복 enqueue 로 실패하는 것이 정상
```

## 환경 메모

- 프록시 뒤에서 GitHub API 를 부를 때는 `NODE_USE_ENV_PROXY=1`이 필요할 수 있다.
- 1-4의 PR 목록은 GitHub 읽기 API 만 호출한다. `MEASURE_GH_REPO`로 다른 레포를 지정해도 쓰기 작업은 하지 않는다.
- 1-5 시뮬레이션 대화는 시드 고정 가짜 데이터다. 실제 회의로 재려면 `MEASURE_MEETING_ID`와 개발 DB 의 `DATABASE_URL`을 준다.

## 1-9 echo 경합 메모

- Before 는 #181 직전 로직을 현재 스키마에 맞춰 재구성한 `test/integration/measure/legacy/create-todos.before-181.ts` 를 쓴다(당시 커밋엔 통합테스트 인프라가 없다). 한 테스트 안에서 Before/After 를 같은 조건으로 번갈아 돈다.
- `MEASURE_GH_LATENCY_MS`(가짜 이슈 생성 응답 지연, 기본 300), `MEASURE_ECHO_DELAYS_MS`(이슈 생성 → 웹훅 도착 지연 목록), `MEASURE_TODOS`(요청당 이슈 수, 기본 3).
- 임베디드 Postgres 는 `postgres` 사용자로 돈다. root 로 실행하면 `test/integration` 폴더에 쓰기 권한이 필요하다.
