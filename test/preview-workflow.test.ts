import { afterEach, describe, expect, it, vi } from "vitest";
import { unstable_readConfig } from "wrangler";
import {
  Cloudflare,
  PRODUCTION_KV,
  LEGACY_PREVIEW_KV,
  assertPreviewNamespace,
  namespaceTitle,
  parsePr,
  findNamespace,
  ensureGateway,
  deletePreview,
} from "../scripts/preview/cloudflare";
import {
  baselineKey,
  baselineValue,
  PreviewKV,
  PreviewStorage,
  SEED_KEY,
  STATUS_KEY,
} from "../scripts/preview/storage";
import {
  assertPullRequest,
  failureComment,
  previewAdminToken,
  previewConfig,
  PreviewWorker,
  refreshPreview,
  readinessComment,
  selectedChannels,
} from "../scripts/preview/workflow";
import { handleFetch } from "@/worker/fetch";
import type { WorkerEnv } from "@/worker/env";
import { MemoryKV } from "@/lib/store";
import { memoryChannels, memoryCollector } from "./memoryStorage";
import { createFixtureFetch } from "./fixtureFetch";
import { emptyDailySnowState } from "@/lib/dailysnow";
import type { ReportResponse } from "@/lib/types";
import { buildReport } from "@/lib/report";

const id = "a".repeat(32);
const namespace = { id, title: namespaceTitle(12) };
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).buffer;
const decode = (value: ArrayBuffer) =>
  JSON.parse(new TextDecoder().decode(value));

/** Cloudflare's KV REST API over two in-memory namespaces; production is read-only. */
function kvApi(production: Record<string, { value: ArrayBuffer; expiration?: number }>) {
  const pr = new Map<string, ArrayBuffer>();
  const writes: Array<{ key: string; expiration: string | null }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const isProduction = url.pathname.includes(PRODUCTION_KV);
    if (isProduction && init?.method && init.method !== "GET")
      throw new Error("Production write attempted");
    if (url.pathname.endsWith("/keys"))
      return Response.json({
        success: true,
        result: Object.entries(production).map(([name, { expiration }]) => ({ name, expiration })),
        result_info: {},
      });
    const key = decodeURIComponent(url.pathname.split("/values/")[1]);
    if (init?.method === "PUT") {
      const body = init.body;
      pr.set(key, typeof body === "string" ? (new TextEncoder().encode(body).buffer as ArrayBuffer) : (body as ArrayBuffer));
      writes.push({ key, expiration: url.searchParams.get("expiration") });
      return Response.json({ success: true });
    }
    const value = isProduction ? production[key]?.value : pr.get(key);
    return value ? new Response(value) : new Response("missing", { status: 404 });
  });
  const storage = new PreviewStorage(new Cloudflare("account", "credential", fetchImpl as typeof fetch), namespace, 12);
  return { pr, writes, fetchImpl, storage };
}

describe("preview data built in memory", () => {
  const now = Date.parse("2026-11-07T15:00:00Z");
  const expiration = Math.floor(now / 1000) + 600;
  const image = new Uint8Array([137, 80, 78, 71, 255]).buffer;
  const production = () => ({
    "snapshot:v1": { value: encode({ production: true }) },
    "plume-panel:live": { value: image, expiration },
    "plume-panel:expiring": { value: image, expiration: Math.floor(now / 1000) + 30 },
    ADMIN_TOKEN: { value: encode("secret") },
  });

  it("reads the production baseline before anything is written, then stores it once with the seed marker last", async () => {
    const api = kvApi(production());
    const kv = await PreviewKV.open(api.storage, now);
    expect(api.writes).toEqual([]);
    expect(kv.copied).toBe(2);
    expect(JSON.parse((await kv.get("snapshot:v1", "text"))!)).toEqual({ production: true });
    expect(await kv.get("ADMIN_TOKEN", "text")).toBeNull();
    await kv.put("dailysnow:v1:2026-11-07", "post", { expirationTtl: 3600 });
    await kv.flush({ editions: {} }, now);
    expect(api.writes.map((w) => w.key)).toEqual([
      "snapshot:v1",
      "plume-panel:live",
      "dailysnow:v1:2026-11-07",
      STATUS_KEY,
      SEED_KEY,
    ]);
    expect(api.writes[1].expiration).toBe(String(expiration));
    expect(Number(api.writes[2].expiration)).toBeGreaterThan(Date.now() / 1000 + 3500);
    expect(new Uint8Array(api.pr.get("plume-panel:live")!)).toEqual(new Uint8Array(image));
  });

  it("reuses a seeded namespace and writes only values the run changed", async () => {
    const api = kvApi(production());
    await (await PreviewKV.open(api.storage, now)).flush({}, now);
    api.pr.set("snapshot:v1", encode({ previewEdit: true }));
    api.writes.length = 0;
    const kv = await PreviewKV.open(api.storage, now);
    expect(kv.copied).toBeNull();
    expect(JSON.parse((await kv.get("snapshot:v1", "text"))!)).toEqual({ previewEdit: true });
    await kv.put("snapshot:v1", JSON.stringify({ refreshed: true }));
    await kv.flush({}, now);
    expect(api.writes.map((w) => w.key)).toEqual(["snapshot:v1", STATUS_KEY]);
  });

  it("does not store anything, or mark the namespace seeded, when the production read fails", async () => {
    const api = kvApi(production());
    api.fetchImpl.mockImplementation(async (input) =>
      String(input).includes("/keys")
        ? Response.json({ success: true, result: [{ name: "snapshot:v1" }], result_info: {} })
        : String(input).includes(PRODUCTION_KV)
          ? new Response("unavailable", { status: 503 })
          : new Response("missing", { status: 404 }),
    );
    await expect(PreviewKV.open(api.storage, now)).rejects.toThrow(/503/);
    expect(api.writes).toEqual([]);
  });

});

/** A deployed Preview: the real Worker handler with in-memory Durable Objects behind the admin token. */
function previewWorker(opts: { fetchImpl?: typeof fetch; ai?: WorkerEnv["AI"] } = {}) {
  const env: WorkerEnv = {
    SNOW_KV: new MemoryKV(),
    ASSETS: { fetch: vi.fn() },
    ADMIN_TOKEN: previewAdminToken("deploy-token", 12),
    DAILY_SNOW_AUTOMATIC: "false",
    AI: opts.ai,
  };
  const collector = memoryCollector(env, { fetchImpl: opts.fetchImpl });
  env.COLLECTOR = collector.namespace;
  const channels = memoryChannels(env, { fetchImpl: opts.fetchImpl });
  env.CHANNEL = channels.namespace;
  const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
  const handle = (async (url: string | URL | Request, init?: RequestInit) => handleFetch(new Request(url, init), env, ctx)) as typeof fetch;
  const worker = new PreviewWorker("https://pr-12.example", previewAdminToken("deploy-token", 12), handle, async () => {});
  return { env, collector, channels, worker, handle };
}

describe("preview refresh through the Preview's own Durable Objects", () => {
  const now = Date.parse("2026-11-07T15:00:00Z");
  const down = (async () => new Response("down", { status: 503 })) as typeof fetch;

  afterEach(() => vi.useRealTimers());

  it("keeps production's snow history when a new PR's first refresh fails every source", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    // PR #27 lost Alta's history: the refresh read an empty snapshot and wrote over the copy.
    const alta = { state: "reported", valueIn: 1, label: "24 Hour", windowEnd: "2026-11-05T08:00:00Z", collectedAt: "2026-11-05T14:00:00Z" };
    const api = kvApi({
      "snapshot:v1": {
        value: encode({ schemaVersion: 1, writtenAt: "2026-11-07T14:00:00Z", sources: {}, snowLog: { resorts: { alta: { "2026-11-05": alta } }, forecasts: {} } }),
      },
    });
    const kv = await PreviewKV.open(api.storage, now);
    const { worker, collector } = previewWorker({ fetchImpl: down });
    const { status, report } = await refreshPreview({ kv, worker, sha: "abcdef123456", channels: [] });
    // The object was seeded from the baseline before the refresh, so the failed refresh kept it.
    expect((await collector.collector.latest())?.snowLog?.resorts.alta?.["2026-11-05"]).toEqual(alta);
    expect(status.sourceFailures.length).toBeGreaterThan(0);
    expect(status.refreshedSha).toBe("abcdef123456");
    // The comment's report comes from the objects, not an edge KV read.
    expect(report.snapshotWrittenAt).toBe((await collector.collector.latest())?.writtenAt);
  });

  it("forces each channel through its object, waits for the alarm, and attributes the edition to the PR commit", async () => {
    const reply = { title: "A Snow Outlook", summary: "Mountain weather varies across the tracked locations.", sections: [{ id: "update", paragraphs: [{ text: "Check the source times for the latest mountain forecast.", figure: "none" }] }] };
    const kv = await PreviewKV.open(kvApi({}).storage, now);
    const preview = previewWorker({ fetchImpl: createFixtureFetch().fetchImpl, ai: { async run() { return { response: JSON.stringify(reply) }; } } });
    const { status, failures, report } = await refreshPreview({
      kv,
      worker: preview.worker,
      sha: "abcdef123456",
      channels: ["utah", "utah"],
      poll: { everyMs: 1, timeoutMs: 1000, wait: () => preview.channels.settle() },
    });
    const generatedAt = report.dailySnows?.utah?.generatedAt;
    expect(generatedAt).toBeTruthy();
    expect(status.editions.utah).toEqual({ sha: "abcdef123456", generatedAt });
    // The second forced run of the same channel counts toward its caps like any other.
    expect(failures).toEqual([]);
    expect(Object.keys(status.editions)).toEqual(["utah"]);
  });

  it("reports a channel that could not be scheduled instead of waiting for it", async () => {
    const kv = await PreviewKV.open(kvApi({}).storage, now);
    const { worker } = previewWorker({ fetchImpl: down }); // no AI binding: nothing is scheduled
    const { failures } = await refreshPreview({ kv, worker, sha: "abc", channels: ["utah"] });
    expect(failures).toEqual(["utah: not scheduled"]);
  });

  it("seeds a Preview's objects only once, so later pushes keep PR-generated state", async () => {
    const api = kvApi({ "snapshot:v1": { value: encode({ schemaVersion: 1, writtenAt: "2026-11-07T14:00:00Z", sources: {} }) } });
    const { worker, collector } = previewWorker({ fetchImpl: down });
    await refreshPreview({ kv: await PreviewKV.open(api.storage, now), worker, sha: "a", channels: [] });
    const first = await collector.collector.latest();
    api.pr.set("snapshot:v1", encode({ schemaVersion: 1, writtenAt: "2020-01-01T00:00:00Z", sources: {} }));
    await refreshPreview({ kv: await PreviewKV.open(api.storage, now), worker, sha: "b", channels: [] });
    expect((await collector.collector.latest())!.writtenAt >= first!.writtenAt).toBe(true);
  });

  it("sends a forced publication once, and reports a lost response for that channel without retrying it", async () => {
    const kv = await PreviewKV.open(kvApi({}).storage, now);
    const preview = previewWorker({ fetchImpl: down, ai: { run: vi.fn() } });
    const forced: string[] = [];
    const worker = new PreviewWorker("https://pr-12.example", previewAdminToken("deploy-token", 12), (async (url: string | URL | Request, init?: RequestInit) => {
      const response = await preview.handle(url, init);
      if (!String(url).includes("dailysnow=force")) return response;
      forced.push(String(url));
      // The Worker handled the request, but the edge lost the response.
      return new Response("bad gateway", { status: 502 });
    }) as typeof fetch, async () => {});
    const { failures } = await refreshPreview({ kv, worker, sha: "abc", channels: ["utah", "tahoe"] });
    expect(forced).toHaveLength(2); // once per channel, never retried
    expect(failures).toEqual([
      expect.stringMatching(/^utah: Preview POST \/api\/admin\/collect: HTTP 502/),
      expect.stringMatching(/^tahoe: Preview POST \/api\/admin\/collect: HTTP 502/),
    ]);
  });

  it("retries a just-deployed Preview's 404s, but not authorization failures", async () => {
    let calls = 0;
    const flaky = new PreviewWorker("https://p", "t", (async () => (++calls < 3 ? new Response("", { status: 404 }) : Response.json({ ok: true }))) as typeof fetch, async () => {});
    expect(await flaky.json("/api/admin/report")).toEqual({ ok: true });
    expect(calls).toBe(3);
    const denied = new PreviewWorker("https://p", "t", (async () => new Response("Unauthorized", { status: 401 })) as typeof fetch, async () => {});
    await expect(denied.json("/api/admin/report")).rejects.toThrow(/HTTP 401/);
    // A POST retries only when the caller marks it repeatable.
    calls = 0;
    const once = new PreviewWorker("https://p", "t", (async () => (++calls, new Response("", { status: 503 }))) as typeof fetch, async () => {});
    await expect(once.json("/api/admin/collect", { method: "POST" })).rejects.toThrow(/HTTP 503/);
    expect(calls).toBe(1);
  });

  it("derives a distinct admin token per PR that does not reveal the deployment token", () => {
    const token = previewAdminToken("deploy-token", 12);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).toBe(previewAdminToken("deploy-token", 12));
    expect(token).not.toBe(previewAdminToken("deploy-token", 13));
    expect(token).not.toContain("deploy-token");
  });
});

describe("closed-PR preview deletion", () => {
  it("deletes only the PR's own Preview and accepts one that is already gone", async () => {
    const mock = vi.fn(async () => Response.json({ success: true }));
    expect(await deletePreview(new Cloudflare("account", "test-token", mock), 18)).toBe(true);
    expect(String((mock.mock.calls[0] as unknown[])[0])).toMatch(/\/workers\/workers\/mitchells-snow-report-preview\/previews\/pr-18$/);
    const absent = vi.fn(async () => new Response(null, { status: 404 }));
    expect(await deletePreview(new Cloudflare("account", "test-token", absent), 18)).toBe(false);
  });

  it.each([401, 403, 429, 500])("propagates HTTP %i instead of reporting the Preview removed", async (status) => {
    const mock = vi.fn(async () => Response.json({ errors: [{ code: 1, message: "API failure" }] }, { status }));
    await expect(deletePreview(new Cloudflare("account", "test-token", mock), 18)).rejects.toThrow(`HTTP ${status}`);
    expect(mock).toHaveBeenCalledOnce();
  });
});

describe("preview AI quota", () => {
  it("accepts the separate preview gateway's 1,000-request sliding-day limit", async () => {
    const cf = new Cloudflare("account", "test-token", (async () => Response.json({
      success: true,
      result: { rate_limiting_limit: 1000, rate_limiting_interval: 86400, rate_limiting_technique: "sliding" },
    })) as typeof fetch);
    await expect(ensureGateway(cf)).resolves.toBeUndefined();
  });

  it("provisions a missing preview gateway at 1,000 requests without touching production", async () => {
    let created: Record<string, unknown> | undefined;
    const cf = new Cloudflare("account", "test-token", (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === "POST") {
        expect(path).toBe("/client/v4/accounts/account/ai-gateway/gateways");
        created = JSON.parse(String(init.body));
        return Response.json({ success: true });
      }
      expect(path).toBe("/client/v4/accounts/account/ai-gateway/gateways/mitchells-snow-report-preview");
      return created ? Response.json({ success: true, result: created }) : new Response(null, { status: 404 });
    }) as typeof fetch);
    await ensureGateway(cf);
    expect(created).toMatchObject({ id: "mitchells-snow-report-preview", rate_limiting_limit: 1000 });
  });
});

describe("preview storage ownership and baseline", () => {
  it("refuses production, shared preview and mismatched PR namespaces", () => {
    for (const n of [
      { ...namespace, id: PRODUCTION_KV },
      { ...namespace, id: LEGACY_PREVIEW_KV },
      { ...namespace, title: namespaceTitle(13) },
    ])
      expect(() => assertPreviewNamespace(n, 12)).toThrow(/Refusing/);
    expect(() => assertPreviewNamespace(namespace, 12)).not.toThrow();
    for (const value of [
      undefined,
      "0",
      "-1",
      "12abc",
      "1/../2",
      "99999999999999999999999",
    ])
      expect(() => parsePr(value)).toThrow();
  });
  it("copies only known application content and resets inherited attempt bookkeeping", () => {
    expect(baselineKey("ADMIN_TOKEN")).toBe(false);
    expect(baselineKey("preview-workflow:status:v1")).toBe(false);
    expect(baselineKey("channel:v1:unknown:dailysnow:v1:2026-11-05")).toBe(
      false,
    );
    expect(
      baselineKey("channel:v1:utah:dailysnow-fig:v2:date:id:revision"),
    ).toBe(true);
    const state = {
      ...emptyDailySnowState(),
      current: { title: "Existing edition" },
      history: [{ date: "2026-11-05" }],
      attempts: { date: "2026-11-05", count: 3, calls: 6 },
      lastAttemptAt: "today",
      lastError: "old failure",
    };
    const copied = decode(baselineValue("daily-state:v2:utah", encode(state)));
    expect(copied.current).toEqual(state.current);
    expect(copied.history).toEqual(state.history);
    expect(copied.attempts).toEqual(emptyDailySnowState().attempts);
    expect(copied.lastError).toBeNull();
    expect(copied.lastAttemptAt).toBeNull();
  });
  it("finds namespaces beyond the first page rather than creating duplicates", async () => {
    const cf = new Cloudflare("account", "credential", (async (input) => {
      const second = new URL(String(input)).searchParams.get("page") === "2";
      return Response.json({
        success: true,
        result: second ? [namespace] : [{ id: "other", title: "other" }],
        result_info: { total_pages: 2 },
      });
    }) as typeof fetch);
    expect(await findNamespace(cf, 12, true)).toEqual(namespace);
  });
});

it("requires an open same-repository PR at the exact checked-out head", () => {
  const pr = {
    state: "open",
    head: {
      sha: "head",
      repo: { full_name: "huang-labs/mitchells-snow-report" },
    },
  };
  expect(() => assertPullRequest(pr, "head")).not.toThrow();
  expect(() => assertPullRequest(pr, "old-head")).toThrow();
  expect(() => assertPullRequest({ ...pr, state: "closed" }, "head")).toThrow();
  expect(() =>
    assertPullRequest({ ...pr, head: { ...pr.head, repo: null } }),
  ).toThrow();
});

it("orders all regions before Western and rejects unknown channels", () => {
  expect(selectedChannels("none")).toEqual([]);
  expect(selectedChannels("all").at(-1)).toBe("western-us");
  expect(selectedChannels("all")).toHaveLength(10);
  expect(() => selectedChannels("bogus")).toThrow();
});

it("never carries production bindings, routes, secrets or crons into generated preview config", () => {
  const base = unstable_readConfig({ config: "wrangler.jsonc" });
  const config = previewConfig(base, id);
  expect(config.routes).toEqual([]);
  expect(config.triggers.crons).toEqual([]);
  expect(JSON.stringify(config)).not.toContain(PRODUCTION_KV);
  expect(JSON.stringify(config)).not.toContain(LEGACY_PREVIEW_KV);
  // The admin token is uploaded as a secret file, never written into config.
  expect(JSON.stringify(config)).not.toContain("ADMIN_TOKEN");
  for (const bindings of [config, config.previews]) {
    // Workers AI only through the separate preview gateway, and only for forced runs.
    expect(bindings.ai).toEqual({ binding: "AI" });
    expect(bindings.vars).toMatchObject({ AI_GATEWAY_ID: "mitchells-snow-report-preview", DAILY_SNOW_AUTOMATIC: "false" });
    expect(bindings.vars).not.toHaveProperty("AI_ENABLED");
    // The Preview runs the same single writers, in its own Durable Object namespace.
    expect(bindings.durable_objects.bindings.map((b) => b.class_name)).toEqual(["CollectorObject", "ChannelObject"]);
  }
  expect(config.migrations).toEqual(base.migrations);
});

it("distinguishes baseline articles from regenerated ones and surfaces source failures in the PR comment", () => {
  const report = {
    ...buildReport(null),
    dailySnows: {
      utah: { generatedAt: "today", date: "2026-11-05", model: "model" },
      tahoe: { generatedAt: "yesterday", date: "2026-11-04", model: "model" },
    },
  } as ReportResponse;
  const body = readinessComment(
    12,
    "abcdef123456",
    {
      sourceFailures: ["nws: HTTP 503"],
      refreshedAt: "now",
      editions: { utah: { sha: "abcdef123456", generatedAt: "today" } },
    },
    report,
  );
  expect(body).toContain("Production baseline");
  expect(body).toContain("PR commit abcdef1");
  expect(body).toContain("nws: HTTP 503");
  expect(body).toContain("No edition");
  expect(failureComment(12, "abcdef123456", new Error("KV `down`\nretry"))).toContain(
    "**Preview update for `abcdef1` failed:** KV  down  retry",
  );
});

it("waits for a newly created namespace to accept the first baseline write", async () => {
  vi.useFakeTimers();
  try {
    let attempts = 0;
    const fetchImpl = vi.fn(async () => {
      attempts++;
      return attempts < 3
        ? Response.json(
            {
              success: false,
              errors: [
                {
                  code: 10013,
                  message: "get namespace: 'namespace not found'",
                },
              ],
            },
            { status: 404 },
          )
        : Response.json({ success: true });
    });
    const storage = new PreviewStorage(
      new Cloudflare("account", "credential", fetchImpl as typeof fetch),
      namespace,
      12,
    );
    const assertion = expect(
      storage.put(
        "plume-panel:first",
        new Uint8Array([137, 80, 78, 71]).buffer,
      ),
    ).resolves.toBeUndefined();
    await Promise.all([assertion, vi.runAllTimersAsync()]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("stops namespace readiness retries after five delays", async () => {
  vi.useFakeTimers();
  try {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        {
          success: false,
          errors: [
            { code: 10013, message: "get namespace: 'namespace not found'" },
          ],
        },
        { status: 404 },
      ),
    );
    const storage = new PreviewStorage(
      new Cloudflare("account", "credential", fetchImpl as typeof fetch),
      namespace,
      12,
    );
    const outcome = storage.put("plume-panel:first", "bytes").then(
      () => null,
      (error) => error,
    );
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Error);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [403, 10013, "namespace not found"],
  [404, 10009, "key not found"],
  [404, 10013, "a different resource is missing"],
  [429, 10013, "namespace not found"],
])(
  "does not retry unrelated KV failure HTTP %s / code %s",
  async (status, code, message) => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { success: false, errors: [{ code, message }] },
        { status },
      ),
    );
    const storage = new PreviewStorage(
      new Cloudflare("account", "credential", fetchImpl as typeof fetch),
      namespace,
      12,
    );
    await expect(storage.put("plume-panel:first", "bytes")).rejects.toThrow(
      `HTTP ${status}`,
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
  },
);

it("retries a dropped preview KV write and a timed-out read with the same requests", async () => {
  vi.useFakeTimers();
  try {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } }))
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }))
      .mockResolvedValueOnce(new Response("bytes"));
    const storage = new PreviewStorage(new Cloudflare("account", "credential", fetchImpl), namespace, 12);
    const outcome = (async () => {
      await storage.put("plume-panel:first", "bytes");
      return new TextDecoder().decode((await storage.get("plume-panel:first"))!);
    })();
    await Promise.all([expect(outcome).resolves.toBe("bytes"), vi.runAllTimersAsync()]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [expect.any(String), "PUT", "bytes"],
      [fetchImpl.mock.calls[0][0], "PUT", "bytes"],
      [fetchImpl.mock.calls[0][0], undefined, undefined],
      [fetchImpl.mock.calls[0][0], undefined, undefined],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not retry namespace creation after a dropped response", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(
    new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } }),
  );
  const cf = new Cloudflare("account", "credential", fetchImpl);
  await expect(cf.response("/storage/kv/namespaces", { method: "POST" })).rejects.toThrow("fetch failed");
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("retries a KV read when the socket drops after the response headers arrive", async () => {
  vi.useFakeTimers();
  try {
    const brokenBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
      },
    });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(brokenBody))
      .mockResolvedValueOnce(new Response("complete"));
    const storage = new PreviewStorage(new Cloudflare("account", "credential", fetchImpl), namespace, 12);
    const outcome = storage.get("plume-panel:first");
    await Promise.all([
      expect(outcome).resolves.toEqual(new TextEncoder().encode("complete").buffer),
      vi.runAllTimersAsync(),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
