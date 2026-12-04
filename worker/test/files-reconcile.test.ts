import { env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { Files } from '../src/files/files-do';
import { json } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, send, type Who } from './helpers';
import { codeOf, uploadText } from './import-helpers';

// The chunk reconcile after a D1 Time Travel restore (Plan 8 Task 12, P8-R101): chunks of files
// uploaded after the bookmark stay in the Files DOs with no `files` row, and no purge ever reaches a
// page D1 no longer holds. The owner's web session only, while maintenance is on; resumable.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let live = '';
let orphan = '';

const shardFiles = () => runInDurableObject(e.FILES.get(e.FILES.idFromName('files')), (inst: Files) => inst.listFiles('', 1000));
const reconcile = (who: Who | null, headers: Record<string, string> = {}) => send('POST', '/api/workspace/files/reconcile', who, {}, headers);

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@parca.test');
  member = await newUser(owner, 'uye@parca.test', 'member');
  const ts = await createTeamspace(owner, 'Parça', 'open');
  const page = await insertPage({ title: 'Dosyalı', createdBy: owner.id, teamspace: ts });
  live = await uploadText(owner, page, 'kalan.txt', 'kalır');
  orphan = await uploadText(owner, page, 'giden.txt', 'gider');
  // The restore took the second file's row away; its chunks stayed.
  await e.DB.prepare('DELETE FROM files WHERE id = ?1').bind(orphan).run();
});

describe('POST /api/workspace/files/reconcile', () => {
  it('needs the owner’s web session and maintenance on', async () => {
    expect(await codeOf(await reconcile(member))).toEqual({ status: 403, code: 'forbidden' });
    const token = await mintToken(owner);
    expect(await codeOf(await reconcile(null, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'workspace_session_required' });
    expect(await codeOf(await reconcile(owner))).toEqual({ status: 409, code: 'maintenance_required' });
    expect(await shardFiles()).toEqual(expect.arrayContaining([live, orphan]));
  });

  it('deletes the chunks of files D1 does not hold, keeps the others, and ends', async () => {
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: true })).status).toBe(200);
    let deleted = 0;
    for (let i = 0; i < 10; i++) {
      const out = await json(await reconcile(owner));
      deleted += out.deleted;
      if (out.done) break;
    }
    expect(deleted).toBe(1);
    const left = await shardFiles();
    expect(left).toContain(live);
    expect(left).not.toContain(orphan);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key = 'files_reconcile_cursor'`).first('n')).toBe(0);
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: false })).status).toBe(200);
  });
});
