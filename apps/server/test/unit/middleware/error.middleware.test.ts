/*
 * errorMiddleware 가 "본문을 읽다 난 오류"와 "status 를 가진 다른 오류"를 구분하는지 검증한다.
 */
import { RequestError } from '@octokit/request-error';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import { errorMiddleware } from '@/middleware/error.middleware.js';

function handle(err: unknown) {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  errorMiddleware(
    err,
    {} as Request,
    { status } as unknown as Response,
    vi.fn(),
  );

  return { status: status.mock.calls[0], body: json.mock.calls[0]?.[0] };
}

describe('errorMiddleware', () => {
  it('처리하지 못한 GitHub 오류는 status 가 있어도 500 으로 숨긴다', () => {
    const err = new RequestError('Not Found', 404, {
      request: { method: 'GET', url: 'https://api.github.com', headers: {} },
    });

    expect(handle(err)).toEqual({
      status: [500],
      body: { success: false, error: 'Internal server error' },
    });
  });
});
