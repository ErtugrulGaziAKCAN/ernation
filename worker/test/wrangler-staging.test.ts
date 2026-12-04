import { describe, expect, it } from 'vitest';
import mainText from '../wrangler.jsonc?raw';
import sqlText from '../wrangler.sql.jsonc?raw';

// Plan 8 Task 12 (F38): the staging environment the import is checked on before the live load. A
// Wrangler environment does not inherit vars, D1, KV, Durable Object bindings or rate limits, so
// `env.staging` restates each one, with its own D1, KV and SqlRunner Worker; it inherits the cron
// trigger, so it sets none. Its D1 and KV ids are filled by the controller in Task 13 (F38).

/** JSONC → JSON: comments and trailing commas removed outside strings. */
function parseJsonc(text: string): any {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

const main = parseJsonc(mainText);
const sql = parseJsonc(sqlText);

describe('wrangler env.staging (F38)', () => {
  it('env.staging restates vars.WORKSPACE_TZ, d1_databases, kv_namespaces (or OAUTH_DISABLED), the three durable_objects and assets, and has no triggers', () => {
    const s = main.env.staging;
    expect(s.name).toBe('ernation-staging');
    // OAUTH_DISABLED only with no KV namespace (the owner declined one, F38).
    const { OAUTH_DISABLED, ...vars } = s.vars as Record<string, string>;
    expect(vars).toEqual({ WORKSPACE_TZ: main.vars.WORKSPACE_TZ, ENVIRONMENT: 'staging' });
    expect(OAUTH_DISABLED === undefined || (OAUTH_DISABLED === '1' && s.kv_namespaces === undefined)).toBe(true);
    // Its own D1, never production's.
    expect(s.d1_databases).toHaveLength(1);
    expect(s.d1_databases[0]).toMatchObject({ binding: 'DB', database_name: 'ernation-staging', migrations_dir: 'migrations' });
    expect(s.d1_databases[0].database_id).not.toBe(main.d1_databases[0].database_id);
    // Its own OAuth KV namespace, or none with the OAuth routes off.
    if (s.vars.OAUTH_DISABLED !== '1') {
      expect(s.kv_namespaces).toHaveLength(1);
      expect(s.kv_namespaces[0].binding).toBe('OAUTH_KV');
      expect(s.kv_namespaces[0].id).not.toBe(main.kv_namespaces[0].id);
    }
    // The three Durable Object classes of this script as production binds them, and SQL_RUNNER from the staging SqlRunner Worker.
    const own = (list: { name: string; class_name: string; script_name?: string }[]) => list.filter((b) => b.script_name === undefined);
    expect(own(s.durable_objects.bindings)).toEqual(own(main.durable_objects.bindings));
    expect(own(s.durable_objects.bindings).map((b) => b.name)).toEqual(['PAGE_ROOM', 'FILES', 'WORKSPACE']);
    expect(s.durable_objects.bindings.find((b: { name: string }) => b.name === 'SQL_RUNNER')).toEqual({ name: 'SQL_RUNNER', class_name: 'SqlRunner', script_name: 'ernation-sql-staging' });
    expect(s.assets).toEqual(main.assets);
    // The rate limit binding the Worker calls, with its own counter space.
    expect(s.ratelimits.map((r: { name: string }) => r.name)).toEqual(['API_LIMIT']);
    expect(s.ratelimits[0].namespace_id).not.toBe(main.ratelimits[0].namespace_id);
    // An environment inherits the top-level cron: staging must say it has none.
    expect(s.triggers).toEqual({ crons: [] });
  });

  it('the production top level is untouched by staging: its Worker, D1, KV, SqlRunner script, cron and limit', () => {
    expect(main.name).toBe('ernation');
    expect(main.vars).toEqual({ WORKSPACE_TZ: 'Europe/Istanbul' });
    expect(main.triggers).toEqual({ crons: ['17 3 * * *'] });
    expect(main.d1_databases).toEqual([{ binding: 'DB', database_name: 'ernation', database_id: 'e1ec1371-b7c6-4c1b-bf27-9a2dfa21f6c0', migrations_dir: 'migrations' }]);
    expect(main.kv_namespaces).toEqual([{ binding: 'OAUTH_KV', id: '7faed6d8061c4806948c0b780ab6629d' }]);
    expect(main.durable_objects.bindings.find((b: { name: string }) => b.name === 'SQL_RUNNER')).toEqual({ name: 'SQL_RUNNER', class_name: 'SqlRunner', script_name: 'ernation-sql' });
    expect(main.ratelimits).toEqual([{ name: 'API_LIMIT', namespace_id: '1001', simple: { limit: 180, period: 60 } }]);
    expect(main.migrations.map((m: { tag: string }) => m.tag)).toEqual(['v1', 'v2']);
    expect(sql.name).toBe('ernation-sql');
    expect(sql.workers_dev).toBe(false);
  });

  it('the staging SqlRunner Worker is its own script with the same class', () => {
    expect(sql.env.staging.name).toBe('ernation-sql-staging');
    expect(sql.env.staging.durable_objects.bindings).toEqual(sql.durable_objects.bindings);
  });

  it('the placeholders are named for Task 13 until the owner approves the resources', () => {
    const ids = [main.env.staging.d1_databases[0].database_id, main.env.staging.kv_namespaces?.[0]?.id].filter(Boolean);
    // Either still the placeholders, or real ids (Task 13): never production's.
    for (const id of ids) expect(id === 'TASK13_STAGING_D1_ID' || id === 'TASK13_STAGING_KV_ID' || /^[0-9a-f-]{32,36}$/.test(id)).toBe(true);
  });
});
