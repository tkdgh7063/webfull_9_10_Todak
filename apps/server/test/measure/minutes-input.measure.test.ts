/*
 * [측정 1-5] #336 전후 AI 회의록 입력(채팅 로그) 크기
 *
 * Before(#336 이전): 모든 메시지를 `[${createdAt}] user: content` 로 이어 붙임
 *   - createdAt 은 Date → 템플릿 리터럴에서 Date#toString() 형식이 됨
 *     (예: "Wed Jun 17 2026 04:02:01 GMT+0000 (Coordinated Universal Time)")
 *   - 빈 내용·이모지만인 메시지도 그대로 포함
 * After(#336): filterChatNoise → formatChatLog (ISO 시각, 40,000자 초과 시 앞·뒤 보존 중략)
 *
 * 입력 데이터
 *   - 기본: 시드 고정 시뮬레이션 대화(아래 SCENARIOS). 실제 회의 데이터가 아니다.
 *   - MEASURE_MEETING_ID 가 있으면 DATABASE_URL 의 실제 회의 채팅을 워커와 같은 조건으로 읽는다.
 * 토큰 수
 *   - ANTHROPIC_API_KEY(실제 키)가 있으면 messages.countTokens 로 정확한 입력 토큰을 잰다.
 *   - 없으면 문자 수만 기록한다.
 */
import { describe, it } from 'vitest';

import {
  filterChatNoise,
  formatChatLog,
} from '@/services/rooms/minutes/minutes-input.js';

import { report } from './report.js';
import { type Msg, simulate } from './sim-chat.js';

// #336 이전 anthropic.service.ts 의 포맷 그대로
function formatBefore(messages: Msg[]): string {
  return messages
    .map(msg => `[${msg.createdAt}] ${msg.user.githubUsername}: ${msg.content}`)
    .join('\n');
}

// 기여 분해용: ISO 시각만 바꾼 경우 / ISO + 노이즈 필터(트렁케이션 전)
function isoLines(messages: Msg[]): string {
  return messages
    .map(
      m =>
        `[${m.createdAt.toISOString()}] ${m.user.githubUsername}: ${m.content ?? ''}`,
    )
    .join('\n');
}

function formatAfter(messages: Msg[]): string {
  return formatChatLog(filterChatNoise(messages));
}

const SCENARIOS = [
  { name: 'sim-100msg-noise10', count: 100, noise: 0.1 },
  { name: 'sim-300msg-noise10', count: 300, noise: 0.1 },
  { name: 'sim-300msg-noise30', count: 300, noise: 0.3 },
  { name: 'sim-1500msg-noise10', count: 1500, noise: 0.1 },
];

async function loadRealMeeting(meetingId: string): Promise<Msg[]> {
  const { prisma } = await import('@/lib/prisma.js');
  const meeting = await prisma.meeting.findUniqueOrThrow({
    where: { id: meetingId },
  });
  return prisma.chatMessage.findMany({
    where: {
      roomId: meeting.roomId,
      privateRoomId: meeting.privateRoomId,
      type: 'text',
      createdAt: { gte: meeting.startedAt, lte: meeting.endedAt ?? new Date() },
    },
    include: { user: { select: { githubUsername: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

async function countTokens(text: string): Promise<number | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key || key === 'test') {
    return null;
  }
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: key });
  const res = await client.messages.countTokens({
    model: process.env.MEASURE_MODEL ?? 'claude-sonnet-4-6',
    messages: [{ role: 'user', content: text }],
  });
  return res.input_tokens;
}

async function measure(name: string, messages: Msg[]) {
  const before = formatBefore(messages);
  const after = formatAfter(messages);
  const [tokBefore, tokAfter] = [
    await countTokens(before),
    await countTokens(after),
  ];
  const pct = (a: number, b: number) => +((1 - b / a) * 100).toFixed(1);
  report('minutes-input', {
    input: name,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    messages: messages.length,
    messages_after_filter: filterChatNoise(messages).length,
    chars_before: before.length,
    chars_iso_only: isoLines(messages).length,
    chars_iso_filter: isoLines(filterChatNoise(messages)).length,
    chars_after: after.length,
    chars_reduction_pct: pct(before.length, after.length),
    tokens_before: tokBefore,
    tokens_after: tokAfter,
    tokens_reduction_pct:
      tokBefore && tokAfter ? pct(tokBefore, tokAfter) : null,
  });
}

describe('[측정] #336 전후 회의록 입력 크기', () => {
  it('입력 문자 수(·토큰 수) Before/After', async () => {
    const meetingId = process.env.MEASURE_MEETING_ID;
    if (meetingId) {
      await measure(`real:${meetingId}`, await loadRealMeeting(meetingId));
      return;
    }
    for (const s of SCENARIOS) {
      await measure(s.name, simulate(s.count, s.noise, 42));
    }
  });
});
