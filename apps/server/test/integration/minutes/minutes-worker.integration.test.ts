/*
 * [영역 8] 회의록 생성 워커의 저장·알림 규칙 (실제 PostgreSQL 통합)
 * - BullMQ Worker 만 가짜로 바꿔 워커 처리 함수를 직접 실행한다(Redis 불필요).
 * - 작업 데이터는 생성 API 가 큐에 넣은 값을 그대로 쓴다.
 * - 늦게 끝난 옛 작업이 그 뒤의 재생성·확정을 덮지 않는지, 알림이 요청한 사람을
 *   기준으로 가는지 확인한다.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { addJob } from '@/jobs/queues/index.js';
import { prisma } from '@/lib/prisma.js';
import { MinutesService } from '@/services/rooms/minutes/minutes.service.js';

import {
  addMember,
  createUserWithToken,
  request,
  seedRoom,
  type TestUser,
} from '../app-harness.js';

interface TestJob {
  id: string;
  data: unknown;
  opts: { attempts: number };
  attemptsMade: number;
}

const h = vi.hoisted(() => ({
  processors: new Map<string, (job: unknown) => Promise<unknown>>(),
  failedHandlers: new Map<
    string,
    (job: unknown, err: Error) => Promise<void>
  >(),
  emit: vi.fn(),
  generateMinutesSummary: vi.fn(),
}));

// 워커 처리 함수와 failed 핸들러를 모아 두고 테스트에서 직접 부른다
vi.mock('bullmq', async importActual => {
  const actual = await importActual<typeof import('bullmq')>();

  class Worker {
    constructor(
      private readonly name: string,
      processor: (job: unknown) => Promise<unknown>,
    ) {
      h.processors.set(name, processor);
    }

    on(event: string, handler: (job: unknown, err: Error) => Promise<void>) {
      if (event === 'failed') {
        h.failedHandlers.set(this.name, handler);
      }
      return this;
    }
  }

  return { ...actual, Worker };
});

vi.mock('@/services/ai/anthropic.service.js', async importActual => ({
  ...(await importActual<
    typeof import('@/services/ai/anthropic.service.js')
  >()),
  generateMinutesSummary: h.generateMinutesSummary,
}));

vi.mock('@/socket/index.js', () => ({
  getIO: () => ({ to: () => ({ emit: h.emit }) }),
}));

await import('@/jobs/workers/index.js');

const minutesService = new MinutesService();

describe('회의록 생성 워커 (integration)', () => {
  let host: TestUser;
  let peer: TestUser;
  let roomId: string;
  let meetingId: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    host = await createUserWithToken();
    peer = await createUserWithToken();
    const room = await seedRoom(host.id);
    roomId = room.roomId;
    await addMember(roomId, peer.id);

    const meeting = await prisma.meeting.create({
      data: {
        roomId,
        privateRoomId: room.privateRoomIds[0],
        hostId: host.id,
        status: 'ended',
        startedAt: new Date(Date.now() - 60 * 60 * 1000),
        endedAt: new Date(),
        participants: { create: [{ userId: host.id }, { userId: peer.id }] },
      },
    });
    meetingId = meeting.id;

    await prisma.chatMessage.create({
      data: {
        roomId,
        privateRoomId: room.privateRoomIds[0],
        userId: host.id,
        content: '배포는 금요일로 하자',
        createdAt: new Date(Date.now() - 30 * 60 * 1000),
      },
    });
  });

  // 생성 API 를 부르고, 그때 큐에 등록된 작업을 돌려준다
  async function requestGeneration(user: TestUser): Promise<TestJob> {
    const res = await request()
      .post(`/api/rooms/${roomId}/minutes/generate`)
      .set('Authorization', user.auth)
      .send({ meeting_id: meetingId });
    expect(res.status).toBe(202);

    return {
      id: 'job',
      data: vi.mocked(addJob).mock.lastCall?.[1],
      opts: { attempts: 3 },
      attemptsMade: 3,
    };
  }

  // 작업이 AI 결과를 받아 끝났을 때
  async function finish(job: TestJob, title: string) {
    h.generateMinutesSummary.mockResolvedValueOnce({
      title,
      contentMd: `${title} 본문`,
      actionItems: [],
    });
    await h.processors.get('minutes-generation')!(job);
  }

  // 작업이 재시도까지 모두 실패했을 때
  async function fail(job: TestJob) {
    await h.failedHandlers.get('minutes-generation')!(
      job,
      new Error('AI 오류'),
    );
  }

  // 작업이 10분을 넘겨 sweeper 가 먼저 정리한 상황
  async function sweepAfterTimeout() {
    await prisma.$executeRaw`
      UPDATE minutes SET updated_at = now() - interval '11 minutes'
    `;
    return minutesService.sweepStuckGeneratingMinutes();
  }

  async function confirm(content: string) {
    const { id } = await prisma.minutes.findUniqueOrThrow({
      where: { meetingId },
    });
    const res = await request()
      .patch(`/api/rooms/${roomId}/minutes/${id}`)
      .set('Authorization', host.auth)
      .send({ content_md: content, status: 'confirmed' });
    expect(res.status).toBe(200);
  }

  const currentMinutes = () =>
    prisma.minutes.findUniqueOrThrow({ where: { meetingId } });

  const emittedEvents = () =>
    h.emit.mock.calls
      .map(([event]) => event as string)
      .filter(event => event.startsWith('minutes:'));

  const notifiedUserIds = async (type: string) =>
    (await prisma.notification.findMany({ where: { type } })).map(
      n => n.userId,
    );

  describe('늦게 끝난 옛 작업', () => {
    it('늦게 성공해도 그 뒤에 확정한 회의록을 덮지 않는다', async () => {
      const oldJob = await requestGeneration(host);
      await sweepAfterTimeout();
      await confirm('# 사람이 확정한 본문');
      h.emit.mockClear();

      await finish(oldJob, '옛 작업');

      expect(await currentMinutes()).toMatchObject({
        status: 'confirmed',
        contentMd: '# 사람이 확정한 본문',
      });
      expect(emittedEvents()).toEqual([]);
      expect(await notifiedUserIds('minutes_generated')).toEqual([]);
    });

    it('늦게 실패해도 그 뒤에 확정한 회의록을 failed 로 바꾸지 않는다', async () => {
      const oldJob = await requestGeneration(host);
      await sweepAfterTimeout();
      await confirm('# 사람이 확정한 본문');
      h.emit.mockClear();

      await fail(oldJob);

      expect((await currentMinutes()).status).toBe('confirmed');
      expect(emittedEvents()).toEqual([]);
      expect(await notifiedUserIds('minutes_generation_failed')).toEqual([]);
    });

    it('재생성이 시작됐으면 옛 결과는 버리고 새 결과만 저장한다', async () => {
      const oldJob = await requestGeneration(host);
      await sweepAfterTimeout();
      const newJob = await requestGeneration(host);

      await finish(oldJob, '옛 작업');
      expect((await currentMinutes()).status).toBe('generating');

      await finish(newJob, '새 작업');
      const minutes = await currentMinutes();
      expect(minutes).toMatchObject({ status: 'draft', title: '새 작업' });
      expect(minutes.contentMd).toContain('새 작업 본문');
    });

    it('재생성이 시작됐으면 옛 작업의 실패는 무시한다', async () => {
      const oldJob = await requestGeneration(host);
      await sweepAfterTimeout();
      await requestGeneration(host);
      h.emit.mockClear();

      await fail(oldJob);

      expect((await currentMinutes()).status).toBe('generating');
      expect(emittedEvents()).toEqual([]);
    });

    it('정리만 되고 아무도 손대지 않았으면 늦은 결과를 저장한다', async () => {
      const job = await requestGeneration(host);
      const swept = await sweepAfterTimeout();
      expect(swept).toHaveLength(1);
      expect((await currentMinutes()).status).toBe('failed');

      await finish(job, '늦은 작업');

      expect(await currentMinutes()).toMatchObject({
        status: 'draft',
        title: '늦은 작업',
      });
    });
  });

  describe('다른 멤버가 재생성했을 때 알림 받는 사람', () => {
    beforeEach(async () => {
      await finish(await requestGeneration(host), '첫 초안');
      await prisma.notification.deleteMany();
    });

    it('실패하면 처음 만든 사람이 아니라 재생성을 요청한 사람에게 알린다', async () => {
      await fail(await requestGeneration(peer));

      expect(await notifiedUserIds('minutes_generation_failed')).toEqual([
        peer.id,
      ]);
    });

    it('성공하면 재생성을 요청한 사람을 뺀 참여자에게 알린다', async () => {
      await finish(await requestGeneration(peer), '새 초안');

      expect(await notifiedUserIds('minutes_generated')).toEqual([host.id]);
    });
  });
});
