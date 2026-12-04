// The subset of Notion's API objects (Notion-Version 2025-09-03) the migrate CLI reads (Plan 8 Task 7).
// Only the fields the CLI looks at are typed; every other field Notion sends stays in the cached JSON
// untouched, so later steps (transform, verify) see the object exactly as Notion gave it.
import type { NotionRichText } from '@ernation/shared/src/notion/rich-text';

export type { NotionRichText };

export type NotionUser = {
  object: 'user';
  id: string;
  type?: 'person' | 'bot';
  name?: string | null;
  avatar_url?: string | null;
  person?: { email?: string };
  bot?: Record<string, unknown>;
  [key: string]: unknown;
};

/** A user reference inside another object (`created_by`, people values). */
export type NotionUserRef = { object: 'user'; id: string; [key: string]: unknown };

/** A Notion-hosted file (signed URL, about an hour) or an external link. */
export type NotionFile =
  | { type: 'file'; name?: string; file: { url: string; expiry_time?: string }; [key: string]: unknown }
  | { type: 'external'; name?: string; external: { url: string }; [key: string]: unknown }
  | { type: 'file_upload'; name?: string; file_upload: { id: string }; [key: string]: unknown };

export type NotionIcon =
  | { type: 'emoji'; emoji: string }
  | { type: 'custom_emoji'; custom_emoji: { id: string; name?: string; url?: string } }
  | ({ type: 'file' | 'external' | 'file_upload' } & NotionFile);

export type NotionParent =
  | { type: 'workspace'; workspace: true }
  | { type: 'page_id'; page_id: string }
  | { type: 'block_id'; block_id: string }
  | { type: 'database_id'; database_id: string }
  | { type: 'data_source_id'; data_source_id: string; database_id?: string }
  | { type: 'teamspace_id'; teamspace_id: string };

/** A property value on a page object: `{ id, type, [type]: … }`. */
export type NotionPropertyValue = { id: string; type: string; has_more?: boolean; [key: string]: unknown };

export type NotionPage = {
  object: 'page';
  id: string;
  parent: NotionParent;
  icon: NotionIcon | null;
  cover: NotionFile | null;
  created_time: string;
  created_by: NotionUserRef;
  last_edited_time: string;
  last_edited_by: NotionUserRef;
  in_trash: boolean;
  is_locked?: boolean;
  properties: Record<string, NotionPropertyValue>;
  [key: string]: unknown;
};

export type NotionDatabase = {
  object: 'database';
  id: string;
  parent: NotionParent;
  title?: NotionRichText[];
  icon: NotionIcon | null;
  cover: NotionFile | null;
  created_time: string;
  last_edited_time: string;
  in_trash?: boolean;
  is_inline: boolean;
  data_sources: { id: string; name: string }[];
  [key: string]: unknown;
};

/** A property definition of a data source: `{ id, name, type, [type]: config }`. */
export type NotionPropertySchema = { id: string; name?: string; type: string; [key: string]: unknown };

export type NotionDataSource = {
  object: 'data_source';
  id: string;
  title: NotionRichText[];
  last_edited_time?: string;
  properties: Record<string, NotionPropertySchema>;
  [key: string]: unknown;
};

export type NotionBlock = {
  object: 'block';
  id: string;
  type: string;
  has_children: boolean;
  parent?: NotionParent;
  created_time?: string;
  last_edited_time?: string;
  in_trash?: boolean;
  archived?: boolean;
  [key: string]: unknown;
};

export type NotionBlockTree = NotionBlock & { children: NotionBlockTree[] };

export type NotionComment = {
  object: 'comment';
  id: string;
  discussion_id: string;
  parent: { type: 'page_id'; page_id: string } | { type: 'block_id'; block_id: string };
  created_by: NotionUserRef;
  created_time: string;
  rich_text: NotionRichText[];
  attachments?: { category?: string; file: { url: string; expiry_time?: string }; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** `GET /v1/pages/:id/properties/:propId`: one item (formula, number, …) or a list (relation, people, text, rollup). */
export type NotionPropertyItem = { object: 'property_item'; id: string; type: string; [key: string]: unknown };
export type NotionPropertyItemList = {
  object: 'list';
  results: NotionPropertyItem[];
  has_more: boolean;
  next_cursor: string | null;
  property_item?: Record<string, unknown>;
  [key: string]: unknown;
};
