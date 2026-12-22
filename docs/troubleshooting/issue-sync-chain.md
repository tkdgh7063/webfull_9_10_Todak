# GitHub 이슈와 DB를 맞추려다 생긴 연쇄 문제: 보상, 멱등, 그리고 경합을 "화해"로 푼 이야기

> 토닥윗미(프로그래머스 풀사이클 데브코스 최종 프로젝트) 백엔드에서 GitHub 이슈 발행과 웹훅 수신을 맞춘 트러블슈팅 기록이다.
> 원본 팀 레포 PR([#152](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/152) 등)은 [팀 레포](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak), 종료 후 후속 수정([포크 #2](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/2), #3)과 측정 코드는 이 개인 포크에 있다.

---

## TL;DR

- 회의록에서 만든 할 일(Todo)을 **GitHub 이슈와 DB에 함께 저장**하는 API에서, 중간에 실패하면 GitHub에만 이슈가 남는 불일치가 있었다.
- 보상(실패하면 만든 이슈를 닫기)을 넣자 **404로 삭제가 막히는 문제**가, 중복을 막으려고 unique 제약을 넣자 **echo 웹훅과의 경합으로 방금 만든 이슈가 닫히는 문제**가 차례로 나왔다.
- 마지막 문제는 P2002(unique 위반)를 실패가 아니라 "이미 원하는 상태"로 보고 기존 행을 덮어쓰는 **화해(reconcile)** 로 풀었다. 그 대가로 생긴 부분 실패 경로는 나중에 개인 포크에서 고쳤다.
- 사후에 경합을 실제로 재현해 보니, 이슈 3건 요청에서 echo가 450ms 안에 오면 이전 코드는 **30번 중 30번 실패하고 이슈를 전부 닫았고**, 지금 코드는 0번이었다.
- 배운 것: 외부 API와 DB는 한 트랜잭션으로 묶을 수 없다. 보상·멱등·제약을 함께 설계해야 하고, 한 곳을 엄격하게 만들면 다른 경로에서 막다른 길이 생긴다.

## 0. 배경과 내 역할

토닥윗미는 프로그래머스 풀사이클 데브코스 최종 프로젝트(6인, 2026.05\~06)로, 회의 채팅을 AI 회의록과 GitHub 이슈로 이어 주는 2D 협업 공간이다. 나는 백엔드 3명 중 **회의록·알림·GitHub PR·웹훅 수신**을 맡았다. 레포 연결과 웹훅 등록, 이슈 수정·댓글·라벨, 협업자 API는 팀원이 만들었다.

이 글의 무대인 `createTodos`(회의록 → Todo 일괄 생성 + 이슈 발행)는 **팀원이 처음 구현**했고, 나는 이 코드의 이슈 동기화 문제를 고쳤다. 웹훅 수신부는 처음부터 내가 만들었다. 구분은 아래와 같다.

| 코드                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 작성                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `createTodos` 최초 구현, Todo 컨트롤러의 `todo:created` 소켓 emit                                                                                                                                                                                                                                                                                                                                                                                                                               | 팀원                                                                                                                         |
| `createTodos` 보상·화해 로직([#152](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/152), [#181](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/181), [포크 #2](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/2)), `deleteTodo` 이슈 닫기 순서([#152](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/152)), `closeIssue` 404 처리([#152](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/152)) | 나                                                                                                                           |
| 웹훅 서비스 전체(서명 검증, dedup, unique 제약, 담당자 매칭 [#169](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/169), repoId 정합성 [#213](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/213))                                                                                                                                                                                                                                                 | 나                                                                                                                           |
| unique 기준을 룸 → 레포로 바꾼 스키마 변경                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 팀원 (나는 웹훅·삭제 쪽을 그 기준에 맞춤, [#213](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/213)) |

스택: Node.js, Express, TypeScript, Prisma 7, PostgreSQL(Supabase, 원격), GitHub REST(Octokit), GitHub Webhook, Socket.IO.

## 1. S: 처음 코드는 어떤 상태였나

처음 `createTodos`는 Todo마다 "이슈 생성(GitHub) → Todo 저장(DB)"을 한 번씩 순서대로 했다.

```ts
for (const todo of todos) {
  let githubIssueNumber = null;
  if (todo.create_issue && accessToken !== null) {
    githubIssueNumber = await createIssue(/* ... */); // GitHub
  }
  const created = await prisma.todo.create({
    data: { /* ..., */ githubIssueNumber },
  }); // DB
  results.push(created);
}
```

문제는 두 가지였다.

1. **고아 이슈**: 3건 중 2번째에서 DB 저장이 실패하면, 2번째 이슈는 GitHub에만 있고 DB엔 없다. 1번째는 이미 저장됐으니 요청은 실패했는데 일부만 반영된 상태가 된다.
2. **조용한 불일치**: `deleteTodo`는 사용자 토큰이 없으면 이슈 닫기를 **조용히 건너뛰고** DB에서 Todo만 지웠다. 보드에선 사라졌는데 GitHub 이슈는 계속 열려 있다.

**어떻게 찾았나.** 프로젝트 기간에 나는 코딩 작업을 마칠 때마다 Claude Code에 프로젝트 전체 검토를 맡겼다. 검토에서 나온 문제와 개선점은 레포 이슈로 만들고(개인 노션의 I1\~I38) 우선순위를 매겨 높은 것부터 처리했다. 이 문제도 그 검토에서 나왔고, 나는 지적을 그대로 받지 않고 코드에서 실제 경로를 확인한 뒤 고쳤다.

## 2. T: 목표

보드(DB)와 GitHub 이슈 상태를 1:1로 맞춘다. 요청이 실패하면 GitHub에도 흔적이 남지 않아야 하고, 보드에서 지운 Todo의 이슈는 닫혀 있어야 한다.

## 3. A: 의식의 흐름

### 3-1. 1차 시도: "이슈 먼저 전부 → DB는 한 트랜잭션 → 실패하면 보상" ([#152](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/152))

GitHub API 호출은 DB 트랜잭션 안에 넣을 수 없다. 롤백해도 GitHub에 만든 이슈는 사라지지 않는다. 그래서 순서를 나눴다.

1. 이슈를 먼저 전부 만든다. `for...of` + `await`로 **순서대로** 만들어 이슈 번호가 Todo 순서와 같게 했다(`Promise.all`로 병렬 생성하면 번호 순서가 뒤섞인다).
2. Todo는 `prisma.$transaction`으로 **한 번에** 저장한다. 전부 성공하거나 전부 롤백된다.
3. 어느 단계든 실패하면 지금까지 만든 이슈를 **보상(close)** 한다. 이때 `Promise.allSettled`를 써서 이슈 하나 닫기가 실패해도 나머지는 계속 닫게 했다(best-effort).

```ts
} catch (error) {
  await Promise.allSettled(
    createdIssueNumbers.map(n => closeIssue(token, owner, repo, n)),
  );
  throw error;
}
```

삭제도 순서를 바꿨다. **이슈를 닫는 데 성공해야만** DB에서 지운다. 토큰이 없으면 조용히 넘어가지 않고 `GITHUB_SCOPE_REQUIRED` 에러를 낸다.

### 3-2. 새 문제 ①: 이미 지워진 이슈 때문에 Todo를 영영 못 지운다 ([#152](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/152))

"닫기에 성공해야 삭제"로 엄격하게 바꾸자 막다른 길이 생겼다. GitHub에서 누군가 이슈나 레포를 이미 지웠다면 `closeIssue`가 404를 받고 에러가 되어 **그 Todo는 영원히 삭제할 수 없다.**

여기서 404의 의미를 다시 생각했다. "닫기"의 목적은 _이 이슈가 열려 있지 않은 상태_ 이고, 이슈가 없다는 건 그 상태가 이미 이뤄졌다는 뜻이다. 그래서 404를 **멱등 성공**으로 처리했다(같은 PR 안에서 수정).

```ts
if (err.status === 404) {
  return; // 닫을 이슈가 없음 = 목표 상태 달성
}
```

### 3-3. 새 문제 ②: 중복 Todo를 막으려고 unique를 넣자, 앱이 자기 이슈를 닫아 버렸다 ([#153](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/153) → [#181](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/181))

웹훅 쪽에도 구멍이 있었다. 앱이 이슈를 만들면 GitHub이 `issues.opened` 웹훅을 다시 보낸다(이하 echo). 웹훅 핸들러는 "같은 이슈 번호의 Todo가 있으면 무시, 없으면 생성"인데, 조회와 생성 사이가 원자적이지 않아서 앱 저장과 echo가 겹치면 **같은 이슈의 Todo가 2개** 생길 수 있었다.

배달 ID(`X-GitHub-Delivery`) 기반 중복 차단(Redis `SET NX`)도 넣었지만, echo는 GitHub 입장에서 _새 배달_ 이라 이걸로는 못 막는다. 그래서 DB에 **unique 제약 `(roomId, githubIssueNumber)`** 을 걸었다([#153](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/153), 이후 팀원이 레포 기준 `(repoId, githubIssueNumber)`로 바꿈). 웹훅이 P2002를 받으면 "앱이 먼저 만들었다"로 보고 무시한다.

그런데 반대 방향이 남아 있었다. 앱은 이슈를 **전부 만든 뒤에** Todo를 저장하므로, 앞 번호 이슈의 echo는 뒤 이슈를 만드는 동안 먼저 도착할 수 있다. 원격 DB(Supabase) 왕복이 느리면 이 틈은 더 벌어진다. 이렇게 **echo 웹훅이 앱보다 먼저 Todo를 만들면**:

1. 앱의 `todo.create`가 P2002로 실패한다.
2. #152의 트랜잭션이 전부 롤백된다.
3. 보상 로직이 **방금 만든 이슈를 전부 닫는다.**
4. 결과: 이슈는 닫혔는데 보드엔 웹훅이 만든, 담당자·회의록 정보가 빠진 Todo만 남는다.

이 경합도 Claude Code 검토에서 "생길 수 있는 문제"로 짚힌 것이다. 운영 중에 직접 겪은 것은 아니다. 그래서 프로젝트가 끝난 뒤 **실제로 재현되는지** 측정해 봤다(4장 R). 결론부터 말하면, 이슈를 여러 건 한 번에 만들 때는 거의 항상 터지는 구조였다.

```mermaid
sequenceDiagram
    autonumber
    participant U as 사용자
    participant API as createTodos (앱)
    participant GH as GitHub
    participant WH as 웹훅 핸들러
    participant DB as PostgreSQL

    U->>API: 회의록에서 Todo 3건 생성 (이슈 발행)
    API->>GH: 이슈 생성
    GH-->>API: 이슈 번호 41
    GH-)WH: issues.opened 41번 (echo)
    API->>GH: 이슈 2, 3 생성 (각 수백 ms)
    Note over API,DB: 앱은 이슈를 다 만든 뒤에 저장하므로 그사이 41번의 echo가 먼저 도착
    WH->>DB: Todo 조회 (repoId, 41) → 없음
    WH->>DB: Todo 생성 (담당자·회의록 정보 없음)
    API->>DB: Todo 생성 (repoId, 41)
    DB-->>API: P2002 unique 위반

    rect rgb(255, 235, 235)
    Note over API,GH: PR 181 이전: 실패로 보고 보상 실행
    API->>GH: 만든 이슈 전부 close
    Note over U,DB: 결과: 이슈는 닫히고 보드엔 정보 빠진 Todo만 남음
    end

    rect rgb(235, 255, 235)
    Note over API,DB: PR 181 이후: 이미 원하는 상태로 보고 화해
    API->>DB: 기존 Todo를 앱 값(담당자, 회의록 ID, 라벨)으로 update
    Note over U,DB: 결과: 누가 먼저 저장하든 같은 최종 상태
    end
```

> 그림의 이슈 41번, Todo 3건은 설명을 위한 예시 값이다.

### 3-4. 두 가지 해법 비교

|                 | A. DB-first (Todo를 placeholder로 먼저 저장 → 이슈 생성 → 이슈 번호 update)                                                                                 | B. 화해 (P2002 = "이미 있음"으로 보고 기존 Todo를 앱 값으로 update) |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 경합이 사라지나 | 웹훅이 "아직 이슈 번호가 없는 placeholder"를 알아볼 **연결 키**(예: 이슈 본문에 Todo ID 표식)가 없으면 웹훅은 여전히 새 Todo를 만든다. 경합이 그대로 남는다 | 누가 먼저 저장하든 최종 상태가 같다                                 |
| 비용            | Todo당 DB 쓰기 1회 → 2회                                                                                                                                    | 경합이 날 때만 update 1회 추가                                      |
| 부작용          | 반쯤 만든 Todo가 다른 멤버 화면에 보인다. 이슈 생성 실패 시 placeholder 정리라는 보상 경로가 하나 더 생긴다                                                 | 단일 트랜잭션을 포기해야 한다(아래 3-5)                             |
| 변경 범위       | 앱·웹훅 양쪽                                                                                                                                                | `createTodos`의 catch 분기 하나. 웹훅은 그대로                      |

프로젝트 기간에는 B로 고쳤다. **위 표의 A와의 비교는 프로젝트가 끝난 뒤에 정리한 것**이다. B가 맞다고 보는 이유는 **여기서 P2002는 에러가 아니라 원하는 최종 상태라는 것**이다. "이 이슈에 대한 Todo가 이미 있다"는 건 내가 만들려던 바로 그 상태이고, 앱이 가진 값(담당자, 회의록 ID, 라벨)이 웹훅이 가진 값보다 풍부하니 그걸로 덮으면 된다. 3-2에서 404를 성공으로 본 것과 같은 사고방식이다.

```ts
try {
  createdTodos.push(await prisma.todo.create({ data }));
} catch (e) {
  if (isP2002(e) && data.githubIssueNumber !== null) {
    // echo 웹훅이 먼저 만든 Todo → 앱 값으로 보강
    createdTodos.push(
      await prisma.todo.update({
        where: {
          roomId_githubIssueNumber: {
            roomId,
            githubIssueNumber: data.githubIssueNumber,
          },
        },
        data: { assigneeId, minutesId, title, body, labels },
      }),
    );
  } else {
    throw e;
  }
}
```

P2002를 개별 항목에서 잡으려면 한 트랜잭션 안에서 처리할 수 없다(PostgreSQL은 트랜잭션 안에서 에러가 나면 그 트랜잭션 전체가 실패 상태가 된다). 그래서 **단일 트랜잭션을 항목별 저장으로 바꿨다**([#181](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/181), 레이스 화해 단위 테스트 1건 추가).

같은 시기에 웹훅이 만든 Todo는 담당자가 항상 null로 굳는 문제도 발견해, GitHub 이슈 담당자(login)를 룸 멤버로 매칭하게 고쳤다([#169](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/169), 테스트 추가).

### 3-5. 내가 남긴 구멍과 후속 수정 (개인 [포크 #2](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/2), 2026-12-13)

항목별 저장으로 바꾼 대가가 있었다. 레이스는 잡았지만 **P2002가 아닌 다른 이유**로 k번째 저장이 실패하면, 바깥 catch가 만든 이슈를 **전부** 닫는다. 이미 DB에 저장된 1\~k-1번 Todo의 이슈까지 닫혀 "보드엔 열린 Todo, GitHub엔 닫힌 이슈"라는 새 불일치가 생긴다. 알림 단계에서 실패해도 마찬가지였다.

프로젝트가 끝난 뒤 Claude Code 검토에서 이 경로가 나왔고, 팀 레포는 건드리지 않고 **개인 포크**에서 고쳤다. DB에 저장(create 또는 화해 update)까지 끝난 이슈 번호를 `Set`으로 모으고, 보상은 **저장되지 않은 이슈에만** 한다.

```ts
const orphanIssueNumbers = createdIssueNumbers.filter(
  (n) => !persistedIssueNumbers.has(n),
);
await Promise.allSettled(
  orphanIssueNumbers.map((n) => closeIssue(token, owner, repo, n)),
);
```

단위 테스트 3건을 추가했다: k번째 저장 실패 시 저장 안 된 이슈만 닫음 / P2002로 화해한 이슈도 저장된 것으로 봄 / 전부 저장 후 알림이 실패해도 이슈를 닫지 않음. 구현과 테스트 작성은 Claude Code가 맡았고, 나는 결과를 검토해 합쳤다(커밋에 공동 작성자로 남아 있다).

## 4. R: 결과

**경합을 실제로 재현해 Before/After를 쟀다** (2026-12-13, 사후 재현. 측정 코드: [`echo-race.integration.test.ts`](https://github.com/tkdgh7063/webfull_9_10_Todak/tree/chore/measure-scripts/apps/server/test/integration/measure/echo-race.integration.test.ts)).

- 방법: 저장 코드·웹훅 핸들러·로컬 PostgreSQL은 실제 것을 쓰는 통합 테스트. GitHub API(이슈 생성·닫기)와 Redis는 모의로 바꿨다. 이슈 생성 응답은 300ms로 가정했고, 이슈가 생길 때마다 D ms 뒤에 웹훅 핸들러를 직접 호출해 echo를 흉내 냈다. 이슈 3건 요청을 조건마다 30라운드.
- Before([#181](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/181) 직전 로직 재구성): echo가 450ms 안에 오면 **30라운드 모두 요청 실패, 이슈 90건 전부 보상 close**, 보드엔 회의록 연결이 빠진 Todo만 남았다. 600ms면 30라운드 중 10번 실패, 900ms 이상이면 0번.
- After(개인 포크 최신 코드, #181 + 포크 #2): 모든 조건에서 **실패·보상 close·불일치 0건**. 경합 자체는 똑같이 일어나지만(450ms 조건에서 90건 중 30건) 전부 화해로 흡수됐다.

| echo 지연                     | 0ms | 150ms | 300ms | 450ms | 600ms | 900ms+ |
| ----------------------------- | --- | ----- | ----- | ----- | ----- | ------ |
| Before 실패 라운드 / 30       | 30  | 30    | 30    | 30    | 10    | 0      |
| After 실패 라운드 / 30        | 0   | 0     | 0     | 0     | 0     | 0      |
| After에서 경합이 난 이슈 / 90 | 90  | 60    | 59    | 30    | 30    | 0      |

측정하면서 알게 된 것:

1. **경합 창은 "남은 이슈를 만드는 시간"이었다.** 앱은 이슈를 전부 만든 뒤에 저장하므로, 1번 이슈의 echo는 2·3번 이슈를 만드는 동안(약 600ms) 앱보다 먼저 올 수 있다. 그래서 이슈 1건짜리 요청은 같은 조건에서 경합이 한 번도 나지 않았다. "원격 DB가 느려서"보다 **"이슈를 한꺼번에 먼저 만드는 순서"** 가 창을 만든 셈이다.
2. **Before에는 또 다른 불일치가 숨어 있었다.** 보상 close의 closed 웹훅이 opened 웹훅보다 먼저 처리되면 "닫힌 이슈에 열린 Todo"가 남았다(150\~450ms 조건에서 90건 중 7\~18건). 웹훅 배달 순서는 보장되지 않는다는 걸 숫자로 확인했다. After는 보상 close가 일어나지 않아 0건이지만, 웹훅 순서 문제 자체는 남은 한계다. → 이 문제는 이후 따로 고쳤다([포크 #3](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/3), 웹훅 순서 역전 보정. 무작위 배달 지연 재현에서 불일치 42% → 0%).

한계: GitHub 이슈 생성 300ms는 가정이고(PR 목록 조회 p50 376ms를 참고), 실제 웹훅 도착 지연은 모른다. 그래서 "몇 ms 안에 오면 터진다"는 조건으로 보였다. 프로젝트 기간에 실제로 일어났는지는 이 측정으로 알 수 없다.

단위 테스트: [#181](https://github.com/prgrms-fullcycle-devcourse/webfull_9_10_Todak/pull/181) 1건(화해), [포크 #2](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/2) 3건(부분 실패 보상 범위), 그리고 위 재현 테스트가 After에서 실패·불일치 0을 단언한다.

## 5. T: 배운 것

- **외부 시스템과 DB는 한 트랜잭션으로 묶을 수 없다.** 그래서 순서(외부 먼저냐 DB 먼저냐), 보상, 멱등성, DB 제약을 하나의 설계로 같이 봐야 한다.
- **"에러"의 의미를 목표 상태 기준으로 다시 읽는다.** 닫기의 404, 생성의 P2002는 모두 "이미 원하는 상태"였다. 이걸 에러로 다루니 막다른 길과 자기 이슈를 닫는 버그가 생겼다.
- **한 곳을 엄격하게 만들면 다른 경로가 막힌다.** 삭제 순서를 엄격하게 하니 404 dead-end, unique를 거니 경합 실패, 트랜잭션을 풀어 경합을 잡으니 부분 실패 경로가 생겼다. 고칠 때마다 영향받는 경로를 끝까지 따라가야 한다.
- 지금 다시 한다면(회고, 실제로 하지 않음): 이슈 생성을 BullMQ 잡으로 빼고 DB에 "이슈 발행 대기" 상태를 먼저 저장하는 outbox 방식, 또는 이슈 본문에 Todo ID를 심어 웹훅이 placeholder를 알아보게 하는 방식을 검토하겠다. 그리고 보상 close마저 실패한 이슈를 찾아 정리하는 reconcile 잡이 있어야 best-effort의 빈틈이 메워진다.

## 6. 설계 Q&A

| 질문                                                                 | 답의 뼈대                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1. 왜 GitHub 호출을 DB 트랜잭션 안에 넣지 않았나요?                 | 롤백해도 GitHub 이슈는 안 사라진다. 또 외부 HTTP를 기다리는 동안 DB 커넥션을 잡고 있게 되고, Prisma 인터랙티브 트랜잭션은 기본 타임아웃(5초)도 있다. Node.js는 기다리는 동안 이벤트 루프는 놀지 않지만 커넥션 풀은 고갈될 수 있다                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D1. 이슈는 왜 순서대로 만들었나요? `Promise.all`이 더 빠르지 않나요? | 병렬로 만들면 이슈 번호가 Todo 순서와 어긋난다. 회의록 순서대로 번호가 붙는 게 사용자에게 의미가 있었다. 대신 보상 close는 순서가 상관없어 `Promise.allSettled`로 병렬 처리했다                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D2. `Promise.all`이 아니라 `allSettled`를 쓴 이유는?                 | `Promise.all`은 하나가 reject되면 바로 reject되어 나머지 결과를 못 본다(나머지 호출 자체는 계속 진행됨). 보상은 하나가 실패해도 나머지를 최대한 닫는 게 목적이라 모든 결과를 기다리는 `allSettled`가 맞다                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D2. DB-first와 비교하면 어떤가요?                                    | 프로젝트 뒤에 정리한 비교다(3-4 표). 핵심은 연결 키가 없으면 경합이 그대로 남는다는 것, 그리고 원격 DB에서 쓰기가 2배가 된다는 것                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D2. 배달 ID dedup이 있는데 왜 unique 제약도 필요했나요?              | echo는 GitHub 입장에서 새 이벤트라 배달 ID가 다르다. dedup은 "같은 배달의 재전송"만 막는다. "같은 이슈에 대한 Todo는 하나"라는 불변식은 DB 제약으로만 보장된다                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D3. 화해 update에서 앱 값으로 덮어써도 되나요? 웹훅이 더 최신이면요? | 이 경합은 이슈 생성 직후 수십\~수백 ms 안에 생긴다. 그 사이 GitHub에서 사람이 수정할 가능성은 낮고, 앱 값이 이슈를 만든 원본 데이터다. 다만 `closed` 같은 이후 이벤트가 먼저 처리됐다면 isDone은 덮지 않는다(update 필드에 isDone이 없음)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D3. 웹훅 순서가 바뀌면요?                                            | 재현 측정에서 실제로 봤고 [포크 #3](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/3)으로 고쳤다. closed가 Todo 없이 오면 Redis에 닫힘 표식을 남기고, opened는 표식을 보면 완료 상태로 만든다. 둘이 겹치면 각자 "쓰고 → 다시 읽기"를 해서 한쪽이 반드시 상대를 본다. 무작위 배달 지연 재현에서 불일치 42% → 0%. GitHub API로 이슈의 현재 상태를 다시 읽는 안이 더 정확하고 가능하기도 했다(DB에 룸 멤버의 OAuth 토큰이 있음). 그래도 택하지 않은 이유: ① 웹훅 경로에 외부 호출을 넣으면 이벤트마다 지연이 늘고 GitHub 장애가 웹훅 처리 전체로 번진다 ② dedup이 쓰는 Redis에 키 하나만 더하는 가장 작은 변경이었다(마이그레이션·토큰 선택 로직 불필요) ③ 기존 재현 측정에 그대로 붙여 전후를 비교할 수 있었다. 정확성은 API를 쓰는 주기적 대조(reconcile) 잡으로 보완하는 게 다음 단계다. 한계: 표식 TTL 10분보다 늦은 역전, Redis 장애 시 best-effort |
| D3. 보상 close마저 실패하면?                                         | best-effort라 고아 이슈가 남는다. 현재는 로그로만 알 수 있다. 개선안: 실패한 보상을 BullMQ 재시도 잡으로 넘기거나, 주기적으로 GitHub 이슈와 Todo를 대조하는 reconcile 잡                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D3. 항목별 저장으로 바꾸면 원자성은요?                               | 포기했다. 그래서 부분 실패 시 "저장된 것은 남기고, 저장 안 된 이슈만 닫는" 쪽으로 정합성 기준을 바꿨다([포크 #2](https://github.com/tkdgh7063/webfull_9_10_Todak/pull/2)). 남은 문제는 응답이 실패인데 일부 Todo는 저장돼 있다는 점이다. 프론트(팀원 담당 `ReviewModal`)는 실패하면 `console.error`만 하고 모달이 그대로 열려 있으며 목록을 다시 불러오지 않는다. 서버도 실패 시 `todo:created`를 쏘지 않는다. 그래서 사용자는 저장된 Todo를 바로 못 보고, 다시 누르면 이미 저장된 항목의 이슈가 **한 번 더** 만들어진다. 개선안: 실패 응답에 저장된 항목 목록을 담거나, 요청에 멱등 키를 붙여 재시도를 안전하게 만들기                                                                                                                                                                                                                                     |

---

관련 문서: [웹훅 처리 흐름 다이어그램](./github-webhook-flow.md)
