/*
 * [측정 1-12] 웹훅 issues.opened / issues.closed 배달 순서 역전
 *
 * 시나리오: 이슈가 열리자마자 닫힌다(앱의 보상 close, 사람이 바로 닫음 등).
 *   GitHub 은 opened·closed 두 웹훅을 보내는데 배달 순서를 보장하지 않으므로,
 *   각 배달에 0~J ms 의 독립적인 무작위 지연을 주고 실제 웹훅 핸들러로 처리한다.
 *   - webhook-only : 앱 밖에서 만든 이슈 (Todo 는 웹훅만 만든다)
 *   - with-app-save: 앱이 만든 이슈 (앱도 0~J ms 사이에 Todo 를 저장한다. P2002 면 화해 update)
 * 측정값: 끝난 뒤 "닫힌 이슈에 열린 Todo" 가 남은 이슈 수 (정상 0)
 *
 * Before/After 는 같은 파일을 webhook.service.ts 만 바꿔 두 번 실행한다(MEASURE_LABEL).
 * 환경변수: MEASURE_ROUNDS(200), MEASURE_JITTERS_MS("20,100,300")
 */
import { randomUUID } from 'node:crypto';

import { describe, it, vi } from 'vitest';

import { prisma } from '@/lib/prisma.js';
import { redis } from '@/lib/redis.js';
import { handleGithubEvent } from '@/services/github/webhook.service.js';

import { createUserWithToken, seedRoom } from '../app-harness.js';
import { report } from '../../measure/report.js';

vi.mock('@/lib/redis.js', async () => {
  const { createMemoryRedis } = await import('./memory-redis.js');
  return { redis: createMemoryRedis() };
});

const ROUNDS = Number(process.env.MEASURE_ROUNDS ?? 200);
const JITTERS = (process.env.MEASURE_JITTERS_MS ?? '20,100,300')
  .split(',')
  .map(Number);
const OWNER = 'order-owner';
const NAME = 'order-repo';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const jitter = (max: number) => Math.floor(Math.random() * (max + 1));

describe('[측정] 웹훅 opened/closed 배달 순서 역전', () => {
  it(`이슈 열고 바로 닫기 × ${ROUNDS}라운드, 배달 지연 0~${JITTERS.join('/')}ms`, async () => {
    const host = await createUserWithToken();
    const room = await seedRoom(host.id);
    const repo = await prisma.repo.create({
      data: { roomId: room.roomId, fullName: `${OWNER}/${NAME}` },
    });

    let issueSeq = 0;
    const issuePayload = (action: string, number: number) => ({
      action,
      issue: {
        number,
        title: `이슈 ${number}`,
        body: null,
        state: action === 'closed' ? 'closed' : 'open',
        labels: [],
      },
      sender: { login: 'someone' },
      repository: { name: NAME, owner: { login: OWNER } },
    });

    for (const mode of ['webhook-only', 'with-app-save'] as const) {
      for (const j of JITTERS) {
        let openTodoForClosedIssue = 0;
        let missingTodo = 0;
        let closedFirst = 0;

        for (let round = 0; round < ROUNDS; round++) {
          issueSeq += 1;
          const number = issueSeq;
          const dOpened = jitter(j);
          const dClosed = jitter(j);
          if (dClosed < dOpened) closedFirst += 1;

          const tasks = [
            sleep(dOpened).then(() =>
              handleGithubEvent(
                'issues',
                randomUUID(),
                issuePayload('opened', number),
              ),
            ),
            sleep(dClosed).then(() =>
              handleGithubEvent(
                'issues',
                randomUUID(),
                issuePayload('closed', number),
              ),
            ),
          ];
          if (mode === 'with-app-save') {
            // createTodos 의 저장 단계와 같은 동작: create, P2002 면 앱 값으로 update(isDone 은 건드리지 않음)
            tasks.push(
              sleep(jitter(j)).then(async () => {
                try {
                  await prisma.todo.create({
                    data: {
                      roomId: room.roomId,
                      repoId: repo.id,
                      title: `이슈 ${number}`,
                      labels: [],
                      githubIssueNumber: number,
                    },
                  });
                } catch {
                  await prisma.todo.update({
                    where: {
                      repoId_githubIssueNumber: {
                        repoId: repo.id,
                        githubIssueNumber: number,
                      },
                    },
                    data: { title: `이슈 ${number}` },
                  });
                }
              }),
            );
          }
          await Promise.all(tasks);

          const todo = await prisma.todo.findFirst({
            where: { repoId: repo.id, githubIssueNumber: number },
          });
          if (todo === null) missingTodo += 1;
          else if (!todo.isDone) openTodoForClosedIssue += 1;
        }

        report('webhook-order', {
          mode,
          jitter_ms: j,
          rounds: ROUNDS,
          closed_delivered_first: closedFirst,
          open_todo_for_closed_issue: openTodoForClosedIssue,
          missing_todo: missingTodo,
        });
      }
    }

    await (redis as unknown as { flushall: () => Promise<unknown> }).flushall();
  }, 1_800_000);
});
