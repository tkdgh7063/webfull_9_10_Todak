/*
 * [측정 1-9] createTodos 와 echo 웹훅의 경합 재현 (#181, 포크 #2)
 *
 * 시나리오: 회의록에서 이슈 발행 Todo N건을 만든다. GitHub 이슈 생성(createIssue)은
 *   가짜로 대체하되 응답 지연 L ms 를 주고, 이슈가 만들어질 때마다 D ms 뒤에
 *   실제 웹훅 핸들러(handleGithubEvent, issues.opened)를 실행한다(= GitHub 의 echo 배달).
 *   웹훅 핸들러와 createTodos 는 같은 실제 Postgres 를 쓴다.
 * 비교:
 *   - before: #181 직전 로직 재구성(legacy/create-todos.before-181.ts, 단일 트랜잭션 + 전체 보상)
 *   - after : 포크 최신 createTodos (항목별 저장 + P2002 화해 + 저장된 이슈는 보상 제외)
 * 라운드마다 센 것:
 *   - echo 가 먼저 Todo 를 만든 이슈 수 (웹훅 처리 직후 그 이슈의 Todo 가 minutesId 없이 존재)
 *   - 요청 실패 여부, 앱이 보상으로 close 한 이슈 수
 *   - 끝난 뒤 불일치 이슈 수: GitHub 이슈는 닫혔는데 보드에 열린 Todo 가 있음 / 이슈는 열렸는데 Todo 없음
 *   - 앱 값 유실: Todo 는 있는데 회의록 연결(minutesId)이 빠짐
 *
 * 환경변수: MEASURE_ROUNDS(30), MEASURE_TODOS(3), MEASURE_GH_LATENCY_MS(300),
 *          MEASURE_ECHO_DELAYS_MS("0,300,600,1000,2000")
 */
import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { prisma } from '@/lib/prisma.js';
import { closeIssue, createIssue } from '@/services/github/github.service.js';
import { handleGithubEvent } from '@/services/github/webhook.service.js';
import { createTodos } from '@/services/rooms/todos/todos.service.js';

import { createUserWithToken, seedRoom } from '../app-harness.js';
import { report } from '../../measure/report.js';

import { createTodosBefore181 } from './legacy/create-todos.before-181.js';

// 웹훅 dedup·닫힘 표식(1-12)이 실제처럼 동작하도록 값을 기억하는 인메모리 Redis
vi.mock('@/lib/redis.js', async () => {
  const { createMemoryRedis } = await import('./memory-redis.js');
  return { redis: createMemoryRedis() };
});

vi.mock('@/services/github/github.service.js', async importActual => {
  const actual =
    await importActual<typeof import('@/services/github/github.service.js')>();
  return {
    ...actual,
    registerWebhook: vi.fn().mockResolvedValue('webhook_test_id'),
    unregisterWebhook: vi.fn().mockResolvedValue(undefined),
    createIssue: vi.fn(),
    closeIssue: vi.fn(),
  };
});

const ROUNDS = Number(process.env.MEASURE_ROUNDS ?? 30);
const N = Number(process.env.MEASURE_TODOS ?? 3);
const GH_LATENCY = Number(process.env.MEASURE_GH_LATENCY_MS ?? 300);
const DELAYS = (process.env.MEASURE_ECHO_DELAYS_MS ?? '0,300,600,1000,2000')
  .split(',')
  .map(Number);

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const REPO_OWNER = 'measure-owner';
const REPO_NAME = 'measure-repo';

type Variant = 'before' | 'after';

describe('[측정] createTodos ↔ echo 웹훅 경합', () => {
  it(`이슈 ${N}건 × ${ROUNDS}라운드, GitHub 지연 ${GH_LATENCY}ms, echo 지연 ${DELAYS.join('/')}ms`, async () => {
    const host = await createUserWithToken();
    const assignee = await createUserWithToken('assignee-login');
    const room = await seedRoom(host.id);
    await prisma.roomMember.create({
      data: {
        roomId: room.roomId,
        userId: assignee.id,
        roles: ['frontend'],
        characterType: 'dog',
      },
    });
    const repo = await prisma.repo.create({
      data: { roomId: room.roomId, fullName: `${REPO_OWNER}/${REPO_NAME}` },
    });
    const minutes = await prisma.minutes.create({
      data: {
        roomId: room.roomId,
        authorId: host.id,
        title: '회의록',
        type: 'meeting',
        status: 'confirmed',
      },
    });

    let issueSeq = 0;
    let echoes: Promise<void>[] = [];
    let echoDelay = 0;
    const webhookFirst = new Set<number>();
    const closed = new Set<number>();

    vi.mocked(createIssue).mockImplementation(
      async (_t, _o, _r, title, body, labels = [], assignees = []) => {
        await sleep(GH_LATENCY);
        issueSeq += 1;
        const number = issueSeq;
        echoes.push(
          (async () => {
            await sleep(echoDelay);
            await handleGithubEvent('issues', randomUUID(), {
              action: 'opened',
              issue: {
                number,
                title,
                body: body ?? null,
                state: 'open',
                labels: labels.map(name => ({ name })),
                assignees: assignees.map(login => ({ login })),
                html_url: `https://github.com/${REPO_OWNER}/${REPO_NAME}/issues/${number}`,
              },
              sender: { login: host.githubUsername },
              repository: { name: REPO_NAME, owner: { login: REPO_OWNER } },
            });
            const todo = await prisma.todo.findFirst({
              where: { repoId: repo.id, githubIssueNumber: number },
            });
            if (todo !== null && todo.minutesId === null)
              webhookFirst.add(number);
          })().catch(() => undefined),
        );
        return number;
      },
    );
    // 이슈를 닫으면 GitHub 이 issues.closed 웹훅도 보낸다 → 같은 지연으로 재현
    vi.mocked(closeIssue).mockImplementation(async (_t, _o, _r, n) => {
      closed.add(n);
      echoes.push(
        (async () => {
          await sleep(echoDelay);
          await handleGithubEvent('issues', randomUUID(), {
            action: 'closed',
            issue: { number: n, title: '', state: 'closed', labels: [] },
            repository: { name: REPO_NAME, owner: { login: REPO_OWNER } },
          });
        })().catch(() => undefined),
      );
    });

    const input = {
      todos: Array.from({ length: N }, (_, i) => ({
        title: `할 일 ${i + 1}`,
        body: '회의에서 나온 작업',
        labels: ['backend'],
        assignee_id: assignee.id,
        minutes_id: minutes.id,
        create_issue: true,
      })),
    };

    const rows: Record<string, unknown>[] = [];

    for (const delay of DELAYS) {
      for (const variant of ['before', 'after'] as Variant[]) {
        echoDelay = delay;
        const agg = {
          rounds_failed: 0,
          rounds_with_race: 0,
          issues_race: 0,
          issues_closed_by_app: 0,
          issues_inconsistent: 0,
          todos_missing_minutes: 0,
          todos_duplicate: 0,
          todos_left_for_closed_issue: 0,
        };

        for (let round = 0; round < ROUNDS; round++) {
          await prisma.todo.deleteMany({ where: { roomId: room.roomId } });
          echoes = [];
          webhookFirst.clear();
          closed.clear();
          const startSeq = issueSeq;

          let failed = false;
          try {
            if (variant === 'before') {
              await createTodosBefore181(host.id, room.roomId, input);
            } else {
              await createTodos(host.id, room.roomId, input);
            }
          } catch {
            failed = true;
          }
          while (echoes.length > 0) {
            const pending = echoes;
            echoes = [];
            await Promise.all(pending);
          }

          const numbers = Array.from(
            { length: issueSeq - startSeq },
            (_, i) => startSeq + i + 1,
          );
          const todos = await prisma.todo.findMany({
            where: { roomId: room.roomId },
          });
          let inconsistent = 0;
          let dup = 0;
          let leftover = 0;
          for (const n of numbers) {
            const forIssue = todos.filter(t => t.githubIssueNumber === n);
            if (forIssue.length > 1) dup += forIssue.length - 1;
            // 일치 = (이슈 열림 ↔ 열린 Todo 1건) 또는 (이슈 닫힘 ↔ Todo 없음/완료)
            const hasOpenTodo = forIssue.some(t => !t.isDone);
            const issueOpen = !closed.has(n);
            if (issueOpen !== hasOpenTodo) inconsistent += 1;
            if (!issueOpen && forIssue.length > 0) leftover += 1;
          }

          if (failed) agg.rounds_failed += 1;
          if (webhookFirst.size > 0) agg.rounds_with_race += 1;
          agg.issues_race += webhookFirst.size;
          agg.issues_closed_by_app += closed.size;
          agg.issues_inconsistent += inconsistent;
          agg.todos_missing_minutes += todos.filter(
            t => t.minutesId === null,
          ).length;
          agg.todos_duplicate += dup;
          agg.todos_left_for_closed_issue += leftover;
        }

        const row = {
          variant,
          echo_delay_ms: delay,
          gh_latency_ms: GH_LATENCY,
          todos_per_request: N,
          rounds: ROUNDS,
          issues_total: ROUNDS * N,
          ...agg,
        };
        rows.push(row);
        report('echo-race', row);
      }
    }

    // after 는 어떤 지연에서도 실패·불일치가 없어야 한다
    for (const r of rows.filter(r => r.variant === 'after')) {
      expect(r.rounds_failed).toBe(0);
      expect(r.issues_inconsistent).toBe(0);
      expect(r.todos_missing_minutes).toBe(0);
    }
  }, 1_800_000);
});
