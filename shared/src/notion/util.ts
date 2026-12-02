// Small pieces the Notion object model's files share: the UUID pattern and the refusal used while
// reading an untrusted input (thrown deep inside a walk, caught once at the entry point).

/** A dashed UUID (any version), lower-case. */
export const UUID_PART = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** An uploaded file of this workspace, exactly `/api/files/<page>/<file>` (as `files` values store it). */
export const OWN_FILE = new RegExp(`^/api/files/${UUID_PART}/${UUID_PART}$`);

/** An input that does not fit; each entry point turns it into its own code. */
export class Invalid extends Error {}
export const bad = (): never => {
  throw new Invalid();
};
