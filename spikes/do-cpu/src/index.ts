import { DurableObject } from "cloudflare:workers";

interface Env {
  BURN: DurableObjectNamespace<Burn>;
}

export class Burn extends DurableObject<Env> {
  // Date.now()/performance.now() do not advance during pure CPU work in Workers,
  // so the busy loop runs a fixed number of SHA-256 rounds; the Worker converts
  // requested ms to rounds with a calibrated rate (ROUNDS_PER_MS).
  async burn(ms: number, roundsPerMs: number): Promise<{ ms: number; rounds: number }> {
    const rounds = Math.round(ms * roundsPerMs);
    let buf = new Uint8Array(32);
    for (let i = 0; i < rounds; i++) {
      buf = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    }
    return { ms, rounds };
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== "/burn") return new Response("not found", { status: 404 });
    const ms = Number(url.searchParams.get("ms") ?? "5");
    const t = Date.now();
    try {
      const stub = env.BURN.get(env.BURN.idFromName("spike"));
      const rpm = Number(url.searchParams.get("rpm") ?? "10");
      const r = await stub.burn(ms, rpm);
      return Response.json({ ok: true, ...r, wall: Date.now() - t });
    } catch (e) {
      return Response.json({ ok: false, error: String(e), wall: Date.now() - t }, { status: 500 });
    }
  },
};
