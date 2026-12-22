import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';

import { AppError } from '../errors/index.js';
import { logger } from '../lib/logger.js';

/*
 * express.json / express.raw 가 본문을 읽다 던진 오류를 AppError 로 바꾼다.
 * (깨진 JSON, 크기 제한 초과 등) 클라이언트가 잘못 보낸 요청이므로 500 으로 답하지 않는다.
 *
 * 이 오류들은 http-errors 가 만들며, 4xx 일 때 expose 가 true 다. GitHub 호출 오류(octokit)도
 * status 를 갖고 있어서 status 만 보고 판단하면 GitHub 의 404 가 그대로 나가게 된다.
 */
function toRequestBodyError(err: unknown): AppError | null {
  if (!(err instanceof Error) || !('expose' in err) || err.expose !== true) {
    return null;
  }

  const isTooLarge = 'status' in err && err.status === 413;

  return new AppError(isTooLarge ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST');
}

export function errorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      error: 'Validation error',
      details: err.flatten().fieldErrors,
    });
    return;
  }

  const appError = err instanceof AppError ? err : toRequestBodyError(err);
  if (appError !== null) {
    res.status(appError.statusCode).json({
      success: false,
      error: appError.message,
      code: appError.code,
    });
    return;
  }

  logger.error({ err }, 'Unhandled error');
  res.status(500).json({
    success: false,
    error: 'Internal server error',
  });
}
