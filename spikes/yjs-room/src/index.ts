import { YServer } from "y-partyserver";
import { routePartykitRequest } from "partyserver";
import * as Y from "yjs";

// Throwaway spike: Yjs room on a hibernating, SQLite-backed Durable Object.
export class Room extends YServer {
  // Hibernation: the DO is evicted from memory after ~10 s without messages;
  // sockets stay open at the edge and onStart runs again on the next message.
  static options = { hibernate: true };
  // Save 2 s after the last edit, at the latest 30 s after the first unsaved edit.
  static callbackOptions = { debounceWait: 2000, debounceMaxWait: 30000 };

  private dirty = false;
  private via = "debounce";

  private sql() {
    return (this as any).ctx.storage.sql as SqlStorage;
  }

  private init() {
    const sql = this.sql();
    sql.exec("CREATE TABLE IF NOT EXISTS ydoc (id INTEGER PRIMARY KEY CHECK (id = 1), state BLOB NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS stats (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
  }

  private bump(key: string, by: number) {
    this.sql().exec("INSERT INTO stats (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = v + excluded.v", key, by);
  }

  async onLoad() {
    this.init();
    // one log line per (re)start of the in-memory object: counts cold starts / wake-ups
    this.bump("starts", 1);
    const cur = this.sql().exec("SELECT v FROM stats WHERE k = 'starts'").one() as { v: number };
    console.log(`ROOM_START n=${cur.v}`);
    const row = this.sql().exec("SELECT state FROM ydoc WHERE id = 1").toArray()[0] as { state: ArrayBuffer } | undefined;
    if (row) Y.applyUpdate(this.document, new Uint8Array(row.state));
    this.dirty = false;
    // after the load: only real edits mark the room dirty
    this.document.on("update", () => { this.dirty = true; });
  }

  async onSave() {
    if (!this.dirty) return; // nothing changed since the last save
    this.dirty = false;
    const state = Y.encodeStateAsUpdate(this.document);
    const cur = this.sql().exec(
      "INSERT INTO ydoc (id, state) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state",
      state,
    );
    cur.toArray();
    this.bump("saves", 1);
    console.log(`ROOM_SAVE via=${this.via} bytes=${state.byteLength} rowsWritten=${cur.rowsWritten}`);
  }

  // The installed y-partyserver only saves on a debounce; also save when the last client leaves.
  // In hibernate mode the closing socket may still be listed by getConnections() inside onClose,
  // so it is excluded by id.
  onClose(connection: any, code: number, reason: string, wasClean: boolean) {
    super.onClose(connection, code, reason, wasClean);
    let others = 0;
    for (const c of this.getConnections()) if (c.id !== connection.id) others++;
    console.log(`ROOM_CLOSE others=${others} dirty=${this.dirty}`);
    if (others === 0 && this.dirty) {
      this.via = "close";
      this.onSave().catch((e) => console.error("close save failed", e)).finally(() => { this.via = "debounce"; });
    }
  }

  onRequest(): Response {
    this.init();
    const rows = this.sql().exec("SELECT k, v FROM stats").toArray();
    return Response.json({ stats: Object.fromEntries(rows.map((r: any) => [r.k, r.v])), text: this.document.getText("t").length });
  }
}

export default {
  async fetch(request: Request, env: any): Promise<Response> {
    return (await routePartykitRequest(request, env)) ?? new Response("not found", { status: 404 });
  },
};
