import { createScheduledController, env } from 'cloudflare:test';
import { beforeAll, expect, it } from 'vitest';
import worker from '../src/index';
import { bootstrapOwner, type Who } from './helpers';

// The daily cron also drops auth leftovers: expired sessions and login backoff
// rows quiet for over a day (no lockout running), so neither table only grows.

const DAY = 86_400_000;
let owner: Who;

beforeAll(async () => {
  owner = await bootstrapOwner('owner@cron.test');
});

it('deletes expired sessions and login_attempts rows older than a day; keeps live ones', async () => {
  const now = Date.now();
  const session = (hash: string, expiresAt: number) =>
    env.DB.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?3)`)
      .bind(hash, owner.id, now - 40 * DAY, expiresAt);
  const attempt = (email: string, last: number, lockedUntil: number) =>
    env.DB.prepare('INSERT INTO login_attempts (email, failures, last_failure_at, locked_until) VALUES (?, 3, ?, ?)').bind(email, last, lockedUntil);
  await env.DB.batch([
    session('expired', now - 1000),
    session('live', now + DAY),
    attempt('old@cron.test', now - 2 * DAY, 0),
    attempt('recent@cron.test', now - 3_600_000, 0),
    attempt('locked@cron.test', now - 2 * DAY, now + 600_000),
  ]);

  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);

  const hashes = (await env.DB.prepare('SELECT token_hash FROM sessions WHERE user_id = ?').bind(owner.id).all<{ token_hash: string }>()).results.map((r) => r.token_hash);
  expect(hashes).toContain('live');
  expect(hashes).not.toContain('expired');
  expect(hashes.length).toBeGreaterThanOrEqual(2); // the owner's real session stays
  const emails = (await env.DB.prepare('SELECT email FROM login_attempts ORDER BY email').all<{ email: string }>()).results.map((r) => r.email);
  expect(emails).toEqual(['locked@cron.test', 'recent@cron.test']);
});

it('drops registration counters of past days and keeps today’s', async () => {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - DAY).toISOString().slice(0, 10);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?, 'all', 5)`).bind(yesterday),
    env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?, 'all', 3)`).bind(today),
  ]);
  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);
  const days = (await env.DB.prepare('SELECT day FROM register_quota').all<{ day: string }>()).results.map((r) => r.day);
  expect(days).toEqual([today]);
});
