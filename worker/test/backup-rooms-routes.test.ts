import { env } from 'cloudflare:test';
import { markdownToBlocks, readBlocks } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { Env } from '../src/env';
import { room } from '../src/rooms/page-room';
import { backupDoor } from './backup-door-helpers';

// Plan 9 Task 2: GET /api/backup/rooms (the pages whose D1 copy lags their room) and
// GET /api/backup/rooms/:id/state (the room's stored Yjs state, 404 file_not_found for a page that is gone, P9-R55).

const e = env as unknown as Env;
const U = '00000000-0000-4000-8000-0000000000d1';

async function page(): Promise<string> {
  const id = crypto.randomUUID();
  const blocks = markdownToBlocks('Yedeklenecek oda metni.', () => crypto.randomUUID());
  await e.DB.prepare(
    `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, content_json, search_title, search_body, created_by, created_at, edited_by, edited_at)
     VALUES (?1, 'teamspace', 'page', 'teamspace', 'ts', 't:ts', 'Oda', ?2, 'oda', '', ?3, 1, ?3, 1)`,
  ).bind(id, JSON.stringify(blocks), U).run();
  return id;
}

describe('backup room routes', () => {
  it('GET /api/backup/rooms lists the lag rows', async () => {
    const id = await page();
    await e.DB.prepare(`INSERT INTO room_d1_lag (page_id, since, reason) VALUES (?1, 5, 'too_large')`).bind(id).run();
    const res = await backupDoor('/api/backup/rooms');
    expect(res.status).toBe(200);
    const out = (await res.json()) as { rooms: { page_id: string; since: number; reason: string }[] };
    expect(out.rooms).toContainEqual({ page_id: id, since: 5, reason: 'too_large' });
  });

  it('GET /api/backup/rooms/:id/state streams the stored ydoc; a gone page → 404 file_not_found', async () => {
    const id = await page();
    await room(e, id);
    const res = await backupDoor(`/api/backup/rooms/${id}/state`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(await res.arrayBuffer()));
    expect(JSON.stringify(readBlocks(doc))).toContain('Yedeklenecek oda metni.');
    const gone = await backupDoor(`/api/backup/rooms/${crypto.randomUUID()}/state`);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ code: 'file_not_found' });
  });
});
