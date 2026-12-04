// What every transform reads (TransformCtx) and the Notion objects they take. The Notion types are
// the subset the transforms read, as Notion-Version 2025-09-03 returns them; Task 7's
// `src/notion/types.ts` (the extract's types) should take them over when it lands.
import { ReportSink, type ReportKey } from '../report-keys';

export type NotionUserRef = { object: 'user'; id: string; name?: string | null };

/** A person or bot of `GET /v1/users`. */
export type NotionUser = {
  object: 'user';
  id: string;
  type?: 'person' | 'bot';
  name?: string | null;
  avatar_url?: string | null;
  person?: { email?: string | null };
  bot?: object;
};

/** A property of a data source's schema: `{ id, name, type, description, [type]: config }`. */
export type NotionPropertySchema = { id: string; name: string; type: string; description?: string; [config: string]: unknown };

export type NotionDataSource = {
  object?: 'data_source';
  id: string;
  title?: unknown[];
  parent: { type: 'database_id'; database_id: string };
  properties: Record<string /* name */, NotionPropertySchema>;
};

/** A property value of a page object: `{ id, type, [type]: value }`. */
export type NotionPropertyValue = { id: string; type: string; [value: string]: unknown };

export type NotionPage = {
  object?: 'page';
  id: string;
  parent: Record<string, unknown>;
  created_time: string;
  created_by: NotionUserRef;
  last_edited_time: string;
  last_edited_by: NotionUserRef;
  in_trash?: boolean;
  is_locked?: boolean;
  properties: Record<string /* name */, NotionPropertyValue>;
};

/** The parts of Task 7's Inventory the database transforms read. */
export type InventoryPart = {
  /** Database ids with templates (F48). */
  templates: string[];
  /** Property id → Notion's date display format, when the MCP inventory saw one (F53). */
  date_formats?: Record<string, string>;
};

/** Why a property is not kept: the report key and its detail. */
export type Drop = { what: ReportKey; detail: string };

export type DataSourceIndex = {
  databaseId: string;
  /** The properties ErNation keeps, by Notion id → cleaned name (formulas are rewritten with these). */
  props: Map<string, string>;
  /** The properties that go, by Notion id → why (indexDataSources). */
  dropped?: Map<string, Drop>;
};

export type TransformCtx = {
  /** Notion user → ErNation user (accounts and placeholders, Task 2). */
  people: Map<string, string>;
  /** Page, database and row ids in the extract. */
  migrated: Set<string>;
  /** A Notion linked database's id → the ErNation page that holds its linked view (links and mentions of it go there). */
  aliases?: Map<string, string>;
  /** Every data source of the extract (indexDataSources). */
  dataSources: Map<string, DataSourceIndex>;
  /** Notion option id → ErNation option id (F2), filled by transformSchema. */
  options: Map<string, string>;
  /** sourceKey → the uploaded file, filled in load. */
  files: Map<string, { url: string; ref: string }>;
  origin: string;
  tz: 'Europe/Istanbul';
  report: ReportSink;
  /** Templates and date formats from the inventory. */
  inventory?: InventoryPart;
  /** Database id → the unique-id prefix the user picked in preflight (F11). */
  uidPrefixes?: Map<string, string>;
};

export function createTransformCtx(o: { origin: string } & Partial<Omit<TransformCtx, 'origin' | 'tz'>>): TransformCtx {
  return {
    people: o.people ?? new Map(),
    migrated: o.migrated ?? new Set(),
    ...(o.aliases ? { aliases: o.aliases } : {}),
    dataSources: o.dataSources ?? new Map(),
    options: o.options ?? new Map(),
    files: o.files ?? new Map(),
    origin: o.origin,
    tz: 'Europe/Istanbul',
    report: o.report ?? new ReportSink(),
    ...(o.inventory ? { inventory: o.inventory } : {}),
    ...(o.uidPrefixes ? { uidPrefixes: o.uidPrefixes } : {}),
  };
}

/** A transform input that breaks an invariant preflight guarantees (an unmapped person, an unreadable value). */
export class TransformError extends Error {
  constructor(
    readonly code: string,
    readonly object: string,
    readonly detail?: string,
  ) {
    super(`${code}: ${object}${detail ? ` (${detail})` : ''}`);
  }
}

/** The ErNation user of a Notion user; an unmapped one stops the transform (preflight lists them, F47). */
export function personOf(ctx: TransformCtx, notionUser: string, object: string): string {
  const id = ctx.people.get(notionUser);
  if (id === undefined) throw new TransformError('person_unmapped', object, notionUser);
  return id;
}
