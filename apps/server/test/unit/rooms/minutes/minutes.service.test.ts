/*
 * minutes.service triggerAiMinutesGeneration / updateMinutes 유닛 테스트
 * - prisma(룸/회의/회의록)·addJob(큐)를 모킹해 DB·큐 없이 "재생성 경합 가드"를 검증
 * - 핵심(I34): draft→generating 원자적 전이. 경합으로 count=0 이면 잡을 enqueue 하지 않고 409.
 * - 확정 저장(PATCH)도 같은 이유로 저장 조건에 상태를 건다.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '@/lib/prisma.js';
import { addJob } from '@/jobs/queues/index.js';
import { createNotifications } from '@/services/notifications/notifications.service.js';
import { MinutesService } from '@/services/rooms/minutes/minutes.service.js';

vi.mock('@/lib/prisma.js', () => ({
  prisma: {
    roomMember: { findFirst: vi.fn() },
    meeting: { findFirst: vi.fn() },
    minutes: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

vi.mock('@/jobs/queues/index.js', () => ({ addJob: vi.fn() }));

vi.mock('@/services/notifications/notifications.service.js', () => ({
  createNotifications: vi.fn(),
  getMeetingParticipantIds: vi.fn().mockResolvedValue(['user-1', 'user-2']),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = prisma as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const enqueue = addJob as any;

const ROOM_ID = 'room-1';
const AUTHOR_ID = 'user-1';
const MEETING_ID = 'meeting-1';
const MINUTES_ID = 'minutes-1';

const service = new MinutesService();

// findUniqueOrThrow 가 돌려줄 전체 회의록 행
const generatingRow = {
  id: MINUTES_ID,
  meetingId: MEETING_ID,
  roomId: ROOM_ID,
  authorId: AUTHOR_ID,
  title: 'AI가 회의록을 생성하고 있습니다...',
  type: 'meeting',
  contentMd: null,
  status: 'generating',
  linkedIssueNumbers: [] as number[],
  actionItems: [],
  createdAt: new Date('2026-06-17T00:00:00.000Z'),
  updatedAt: new Date('2026-06-17T00:00:00.000Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
  db.roomMember.findFirst.mockResolvedValue({ id: 'rm-1' });
  db.meeting.findFirst.mockResolvedValue({ id: MEETING_ID });
});

describe('triggerAiMinutesGeneration - 재생성 경합 가드', () => {
  it('기존 draft 를 원자적으로 generating 전환하고 잡을 enqueue 한다', async () => {
    db.minutes.findUnique.mockResolvedValue({
      id: MINUTES_ID,
      status: 'draft',
      title: '초안',
    });
    db.minutes.updateMany.mockResolvedValue({ count: 1 }); // 전이 성공
    db.minutes.findUniqueOrThrow.mockResolvedValue(generatingRow);

    const result = await service.triggerAiMinutesGeneration(
      ROOM_ID,
      AUTHOR_ID,
      {
        meeting_id: MEETING_ID,
      },
    );

    // status 가드가 걸린 updateMany 로 전이
    expect(db.minutes.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: MINUTES_ID,
          status: { notIn: ['generating', 'confirmed'] },
        }),
        data: expect.objectContaining({ status: 'generating' }),
      }),
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('generating');
  });

  it('경합에서 지면(count=0) 잡을 enqueue 하지 않고 MINUTES_GENERATING', async () => {
    db.minutes.findUnique.mockResolvedValue({
      id: MINUTES_ID,
      status: 'draft', // findUnique 시점엔 draft
      title: '초안',
    });
    db.minutes.updateMany.mockResolvedValue({ count: 0 }); // 그 사이 타 요청이 선점

    await expect(
      service.triggerAiMinutesGeneration(ROOM_ID, AUTHOR_ID, {
        meeting_id: MEETING_ID,
      }),
    ).rejects.toMatchObject({ code: 'MINUTES_GENERATING' });

    // 핵심: 중복 잡이 enqueue 되지 않는다
    expect(enqueue).not.toHaveBeenCalled();
    expect(db.minutes.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it('이미 generating 이면 즉시 409 (updateMany 시도 없음)', async () => {
    db.minutes.findUnique.mockResolvedValue({
      id: MINUTES_ID,
      status: 'generating',
      title: '생성 중',
    });

    await expect(
      service.triggerAiMinutesGeneration(ROOM_ID, AUTHOR_ID, {
        meeting_id: MEETING_ID,
      }),
    ).rejects.toMatchObject({ code: 'MINUTES_GENERATING' });

    expect(db.minutes.updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('이미 confirmed 면 MINUTES_ALREADY_EXISTS', async () => {
    db.minutes.findUnique.mockResolvedValue({
      id: MINUTES_ID,
      status: 'confirmed',
      title: '확정본',
    });

    await expect(
      service.triggerAiMinutesGeneration(ROOM_ID, AUTHOR_ID, {
        meeting_id: MEETING_ID,
      }),
    ).rejects.toMatchObject({ code: 'MINUTES_ALREADY_EXISTS' });

    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('updateMinutes - 확정 저장과 재생성이 겹칠 때', () => {
  const draftRow = { ...generatingRow, title: '초안', status: 'draft' };
  const confirmBody = { content_md: '# 확정본', status: 'confirmed' as const };

  it('생성 중이 아닐 때만 저장하도록 상태를 저장 조건에 건다', async () => {
    db.minutes.findFirst.mockResolvedValue(draftRow);
    db.minutes.updateManyAndReturn.mockResolvedValue([
      { ...draftRow, contentMd: '# 확정본', status: 'confirmed' },
    ]);

    const result = await service.updateMinutes(
      ROOM_ID,
      AUTHOR_ID,
      MINUTES_ID,
      confirmBody,
    );

    expect(db.minutes.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: MINUTES_ID, status: { not: 'generating' } },
      }),
    );
    expect(result).toMatchObject({
      content_md: '# 확정본',
      status: 'confirmed',
    });
    expect(createNotifications).toHaveBeenCalledTimes(1);
  });

  it('확인 직후 재생성이 시작되면 저장하지 않고 MINUTES_GENERATING', async () => {
    db.minutes.findFirst.mockResolvedValue(draftRow); // 확인할 때는 draft
    db.minutes.updateManyAndReturn.mockResolvedValue([]); // 저장할 때는 generating

    await expect(
      service.updateMinutes(ROOM_ID, AUTHOR_ID, MINUTES_ID, confirmBody),
    ).rejects.toMatchObject({ code: 'MINUTES_GENERATING' });

    // 저장되지 않았으므로 확정 알림도 보내지 않는다
    expect(createNotifications).not.toHaveBeenCalled();
  });
});
