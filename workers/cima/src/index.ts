interface Env {
  DISCORD_PUBLIC_KEY?: string;
  CIMA_HEARTBEAT_SECRET?: string;
  DB: D1Database;
  OPTIMIZER: Fetcher;
}

interface DiscordInteraction {
  type: number;
  data?: {
    name?: string;
  };
}

const encoder = new TextEncoder();
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;
const STATUS_URL = "https://uabc.app/api/status";
const IMAGE_URL = "https://uabc.app/_next/image?url=%2Fuabc-app-logo-white.png&w=384&q=75";

function secretMatches(candidate: string | null, expected: string | undefined): boolean {
  if (!candidate || !expected || candidate.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) difference |= candidate.charCodeAt(index) ^ expected.charCodeAt(index);
  return difference === 0;
}

async function probe(request: () => Promise<boolean>): Promise<boolean> {
  try { return await request(); } catch { return false; }
}

async function runChecks(env: Env): Promise<Record<string, boolean>> {
  const results: Record<string, boolean> = { database: false, media: false, cimaInteractions: false };
  const website = await probe(async () => {
    const response = await fetch(STATUS_URL, { signal: AbortSignal.timeout(7000), cache: "no-store" });
    if (!response.ok) return false;
    const status = await response.json() as { web?: string; database?: string; media?: string; cimaInteractions?: string };
    results.database = status.database === "ok";
    results.media = status.media === "ok";
    results.cimaInteractions = status.cimaInteractions === "ok";
    return status.web === "ok";
  });
  results.web = website;
  results.images = await probe(async () => {
    const response = await fetch(IMAGE_URL, { signal: AbortSignal.timeout(7000), cache: "no-store" });
    return response.ok && (response.headers.get("content-type") ?? "").startsWith("image/");
  });
  results.optimizer = await probe(async () => {
    const response = await env.OPTIMIZER.fetch("https://optimizer/solve", {
      method: "POST",
      body: JSON.stringify({
        courses: [{ clave: "status-probe", materia: "Comprobación", bundles: [{
          id: "status-probe-1", clave: "status-probe", controls: [], teachers: [],
          sessions: [{ dia: "lunes", inicio: "09:00", fin: "10:00" }],
        }] }],
        preferences: { start: "07:00", end: "22:00", blockedDay: "ninguno", requireFreeBlock: false, freeStart: "13:00", freeEnd: "14:00" },
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return false;
    const result = await response.json() as { engine?: string; plans?: { bundleIds?: string[] }[] };
    return result.engine === "Google OR-Tools CP-SAT" && result.plans?.[0]?.bundleIds?.includes("status-probe-1") === true;
  });
  results.cimaBot = await probe(async () => {
    const heartbeat = await env.DB.prepare("SELECT last_seen FROM cima_shard_heartbeat WHERE shard_id = 0").first<{ last_seen: string }>();
    return Boolean(heartbeat && Date.now() - new Date(heartbeat.last_seen).getTime() < 150_000);
  });
  const checkedAt = new Date().toISOString();
  await env.DB.batch(Object.entries(results).map(([component, ok]) => env.DB
    .prepare("INSERT INTO service_checks (component, checked_at, ok) VALUES (?, ?, ?)")
    .bind(component, checkedAt, ok ? 1 : 0)));
  return results;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function fromHex(value: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function verifyDiscordRequest(request: Request, body: string, publicKeyHex: string): Promise<boolean> {
  const signatureHex = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signatureHex || !timestamp || !/^\d+$/.test(timestamp)) return false;

  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (ageSeconds > MAX_SIGNATURE_AGE_SECONDS) return false;

  const signature = fromHex(signatureHex);
  const publicKeyBytes = fromHex(publicKeyHex);
  if (!signature || signature.length !== 64 || !publicKeyBytes || publicKeyBytes.length !== 32) return false;

  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signature,
      encoder.encode(timestamp + body),
    );
  } catch {
    return false;
  }
}

async function handleInteraction(request: Request, env: Env): Promise<Response> {
  if (!env.DISCORD_PUBLIC_KEY) return json({ error: "Discord interaction verification is not configured." }, 503);

  const body = await request.text();
  const valid = await verifyDiscordRequest(request, body, env.DISCORD_PUBLIC_KEY);
  if (!valid) return json({ error: "Invalid Discord request signature." }, 401);

  let interaction: DiscordInteraction;
  try {
    interaction = JSON.parse(body) as DiscordInteraction;
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }

  if (interaction.type === 1) return json({ type: 1 });

  if (interaction.type === 2 && interaction.data?.name === "ping") {
    return json({
      type: 4,
      data: { content: "Pong — Cima responde desde Cloudflare Workers." },
    });
  }

  return json({
    type: 4,
    data: {
      content: "Esta interacción todavía no se ha migrado a Cima Workers.",
      flags: 64,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ worker: "cima-interactions", status: "ready" });
    }

    if (request.method === "POST" && url.pathname === "/heartbeat") {
      const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      if (!secretMatches(bearer, env.CIMA_HEARTBEAT_SECRET)) return json({ error: "Unauthorized" }, 401);
      let body: { shardId?: number; guildCount?: number };
      try { body = await request.json() as typeof body; } catch { return json({ error: "Invalid JSON" }, 400); }
      if (!Number.isSafeInteger(body.shardId) || body.shardId! < 0 || body.shardId! > 1024 ||
          !Number.isSafeInteger(body.guildCount) || body.guildCount! < 0 || body.guildCount! > 100000) {
        return json({ error: "Invalid heartbeat" }, 400);
      }
      await env.DB.prepare("INSERT INTO cima_shard_heartbeat (shard_id, last_seen, guild_count) VALUES (?, ?, ?) ON CONFLICT(shard_id) DO UPDATE SET last_seen = excluded.last_seen, guild_count = excluded.guild_count")
        .bind(body.shardId, new Date().toISOString(), body.guildCount).run();
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/check") {
      const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      if (!secretMatches(bearer, env.CIMA_HEARTBEAT_SECRET)) return json({ error: "Unauthorized" }, 401);
      return json(await runChecks(env));
    }

    if (request.method === "POST" && url.pathname === "/interactions") {
      return handleInteraction(request, env);
    }

    return json({ error: "Not found." }, 404);
  },
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await runChecks(env);
  },
};
