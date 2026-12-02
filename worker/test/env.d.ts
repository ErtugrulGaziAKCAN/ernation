import type { D1Migration } from '@cloudflare/vitest-pool-workers';
import type { Workspace } from '../src/databases/workspace-do';
import type { Files } from '../src/files/files-do';
import type { PageRoom } from '../src/rooms/page-room';
import type { SqlRunner } from '../src/databases/sql-runner';

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      OAUTH_KV: KVNamespace;
      TEST_MIGRATIONS: D1Migration[];
      PAGE_ROOM: DurableObjectNamespace<PageRoom>;
      FILES: DurableObjectNamespace<Files>;
      WORKSPACE: DurableObjectNamespace<Workspace>;
      SQL_RUNNER: DurableObjectNamespace<SqlRunner>;
      ROOM_FLUSH_MS?: string;
      ROOM_SNAPSHOT_IDLE_MS?: string;
      ROOM_SNAPSHOT_MAX_MS?: string;
      ROOM_RECHECK_MS?: string;
      WORKSPACE_TZ?: string;
      DB_LIVE_MAX_MS?: string;
      API_LIMIT: RateLimit;
    }
  }
}
export {};
