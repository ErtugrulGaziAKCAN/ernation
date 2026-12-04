/**
 * The `ernation-sql` Worker (worker/wrangler.sql.jsonc; Plan 7 Task 8, review round 3 P7-R110):
 * MCP `query` mode `sql` runs here, in its own script, so sql.js's memory and CPU never share an
 * isolate with the Workspace DO. Its only entry is the SqlRunner Durable Object, which the main
 * Worker binds as `SQL_RUNNER` (`script_name: "ernation-sql"`) and only the Workspace DO calls. It
 * has no public route: workers.dev and previews are off and `fetch` answers 404.
 */
export { SqlRunner } from './runner';

export default {
  fetch: () => new Response('Not found', { status: 404 }),
} satisfies ExportedHandler;
