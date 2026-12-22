/*
 * 본문을 읽지 못하는 요청 (HTTP 통합)
 * 클라이언트가 잘못 보낸 요청이므로 500 이 아니라 4xx 로 답해야 한다.
 */
import crypto from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { env } from '@/config/env.js';

import { createUserWithToken, request } from './app-harness.js';

const sign = (body: string) =>
  `sha256=${crypto.createHmac('sha256', env.WEBHOOK_SECRET).update(body).digest('hex')}`;

describe('본문을 읽지 못하는 요청 (integration)', () => {
  it('깨진 JSON → 400 BAD_REQUEST', async () => {
    const user = await createUserWithToken();
    const res = await request()
      .post('/api/rooms')
      .set('Authorization', user.auth)
      .set('Content-Type', 'application/json')
      .send('{"name": "방');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'BAD_REQUEST' });
  });

  it('본문이 1MB 를 넘음 → 413 PAYLOAD_TOO_LARGE', async () => {
    const user = await createUserWithToken();
    const res = await request()
      .post('/api/rooms')
      .set('Authorization', user.auth)
      .send({ name: 'x'.repeat(1024 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      success: false,
      code: 'PAYLOAD_TOO_LARGE',
    });
  });

  it('웹훅 본문이 5MB 를 넘음 → 413 PAYLOAD_TOO_LARGE', async () => {
    const body = JSON.stringify({ commits: 'x'.repeat(5 * 1024 * 1024) });
    const res = await request()
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body))
      .send(body);

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('웹훅이 JSON 형식이 아님 → 401 WEBHOOK_SIGNATURE_INVALID', async () => {
    // GitHub 화면에서 웹훅을 직접 만들면 기본값이 폼 형식이다. 원문을 받지 못해 서명을 확인할 수 없다
    const body = `payload=${encodeURIComponent('{"zen":"hi"}')}`;
    const res = await request()
      .post('/webhooks/github')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('X-Hub-Signature-256', sign(body))
      .send(body);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'WEBHOOK_SIGNATURE_INVALID' });
  });
});
