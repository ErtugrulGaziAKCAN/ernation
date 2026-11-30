import { DurableObject } from 'cloudflare:workers';

/**
 * Images and attachments in 1 MB SQLite chunks (spec §2: no R2). An empty stub until Plan 3
 * Task 8: the class exists now so that the `v1` Durable Object migration names it once.
 */
export class Files extends DurableObject {}
