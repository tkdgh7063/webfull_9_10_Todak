/*
 * AI 응답 완료 여부 검사 유닛 테스트
 * - Anthropic SDK 를 모킹해 stop_reason 별 처리를 검증한다.
 * - 출력 한도(max_tokens)에 걸린 응답도 HTTP 200 이고 도구 입력이 객체로 오므로,
 *   stop_reason 을 확인하지 않으면 잘린 회의록이 정상 결과로 저장된다.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  generateMinutesSummary,
  refineMinutesContent,
} from '@/services/ai/anthropic.service.js';

const { createMessage } = vi.hoisted(() => ({ createMessage: vi.fn() }));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: createMessage };
  },
}));

const usage = { input_tokens: 100, output_tokens: 500 };

const toolResponse = (input: unknown, stopReason = 'tool_use') => ({
  content: [{ type: 'tool_use', id: 'toolu_1', name: 'save_minutes', input }],
  stop_reason: stopReason,
  usage,
});

const textResponse = (text: string, stopReason = 'end_turn') => ({
  content: [{ type: 'text', text }],
  stop_reason: stopReason,
  usage,
});

beforeEach(() => {
  createMessage.mockReset();
});

describe('generateMinutesSummary - 응답 완료 검사', () => {
  it('끝까지 생성된 도구 호출은 정규화해 반환한다', async () => {
    createMessage.mockResolvedValue(
      toolResponse({
        title: '스프린트 회의',
        content_md: '## 논의\n로그인 버그를 먼저 고친다.',
        action_items: [{ title: '로그인 버그 수정' }],
      }),
    );

    await expect(generateMinutesSummary([])).resolves.toEqual({
      title: '스프린트 회의',
      contentMd: '## 논의\n로그인 버그를 먼저 고친다.',
      actionItems: [
        {
          title: '로그인 버그 수정',
          body: undefined,
          labels: [],
          assigneeGithubUsername: undefined,
        },
      ],
    });
  });

  it('max_tokens 에서 잘리면 본문이 일부 있어도 결과로 쓰지 않는다', async () => {
    createMessage.mockResolvedValue(
      toolResponse(
        { title: '긴 회의', content_md: '## 논의\n결제는 다음 주에 다시 논' },
        'max_tokens',
      ),
    );

    await expect(generateMinutesSummary([])).rejects.toMatchObject({
      code: 'AI_API_ERROR',
    });
  });

  it.each([
    ['누락', { title: '제목', action_items: [] }],
    ['공백', { title: '제목', content_md: ' \n', action_items: [] }],
  ])('본문이 비어 있으면(%s) 결과로 쓰지 않는다', async (_label, input) => {
    createMessage.mockResolvedValue(toolResponse(input));

    await expect(generateMinutesSummary([])).rejects.toMatchObject({
      code: 'AI_API_ERROR',
    });
  });

  it('save_minutes 호출이 없으면 결과로 쓰지 않는다', async () => {
    createMessage.mockResolvedValue(textResponse('회의록을 만들 수 없습니다.'));

    await expect(generateMinutesSummary([])).rejects.toMatchObject({
      code: 'AI_API_ERROR',
    });
  });
});

describe('refineMinutesContent - 응답 완료 검사', () => {
  it('끝까지 생성된 본문은 그대로 반환한다', async () => {
    createMessage.mockResolvedValue(textResponse('\n# 다듬은 회의록\n'));

    await expect(refineMinutesContent('# 원본', '짧게')).resolves.toBe(
      '# 다듬은 회의록',
    );
  });

  it('max_tokens 에서 잘리면 일부만 다듬어진 본문을 반환하지 않는다', async () => {
    createMessage.mockResolvedValue(
      textResponse('# 다듬은 회의록\n- 결정 1\n- 결정 2는 아', 'max_tokens'),
    );

    await expect(refineMinutesContent('# 원본', '짧게')).rejects.toMatchObject({
      code: 'AI_API_ERROR',
    });
  });

  it('본문이 비어 있으면 빈 회의록을 반환하지 않는다', async () => {
    createMessage.mockResolvedValue(textResponse('  '));

    await expect(refineMinutesContent('# 원본', '짧게')).rejects.toMatchObject({
      code: 'AI_API_ERROR',
    });
  });
});
