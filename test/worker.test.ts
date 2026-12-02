import { afterEach, describe, expect, it, vi } from "vitest";
import { handleFetch } from "@/worker/fetch";
import { scheduled } from "@/worker/scheduled";
const worker={fetch:handleFetch,scheduled};
import type { CollectSummary } from "@/lib/collect";
import type { WorkerEnv } from "@/worker/env";
import { MemoryKV, readSnapshot, writeSnapshot } from "@/lib/store";
import { dailySnowFigureKey, dailySnowKey, emptyDailySnowState } from "@/lib/dailysnow";
import { channelKV, channelStateKey } from "@/lib/dailysnow/regions";
import { DAILY_SNOW_ARCHIVE_POSTS } from "@/lib/report";
import type { ApiDailySnow, DailySnowHistoryEntry, DailySnowPost, ReportResponse } from "@/lib/types";
import { createFixtureFetch, FIXTURE_NOW } from "./fixtureFetch";
import { memoryChannels, memoryCollector } from "./memoryStorage";

function setup(adminToken?: string) {
  const env: WorkerEnv = {
    SNOW_KV: new MemoryKV(),
    ASSETS: { fetch: vi.fn(async () => new Response("static page")) },
    ADMIN_TOKEN: adminToken,
  };
  env.COLLECTOR = memoryCollector(env).namespace;
  const channels = memoryChannels(env);
  env.CHANNEL = channels.namespace;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://snow.test${path}`, init), env, ctx);
  return { env, ctx, pending, call, channels };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Worker request routing", () => {
  it("serves reports, plume panels and HEAD without invoking assets or upstreams", async () => {
    const { env, call } = setup();
    const fetch = vi.spyOn(globalThis, "fetch");
    expect((await call("/api/report")).status).toBe(200);
    const head = await call("/api/report", { method: "HEAD" });
    expect(head.headers.get("cache-control")).toBe("no-store");
    expect(await head.text()).toBe("");
    await env.SNOW_KV.put("plume-panel:v1:CLN:2026110100:snow", new Uint8Array([137, 80, 78, 71]).buffer);
    const panel = await call("/api/plume/CLN/2026110100/snow");
    expect(panel.headers.get("content-type")).toBe("image/png");
    expect(panel.headers.get("cache-control")).toContain("immutable");
    expect((await panel.arrayBuffer()).byteLength).toBe(4);
    expect(fetch).not.toHaveBeenCalled();
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it("keeps unknown APIs out of the static fallback and enforces methods", async () => {
    const { env, call } = setup();
    for (const path of ["/api", "/api/missing", "/api/report/extra", "/api/plume/CLN/2026110100/snow/extra"]) {
      expect((await call(path)).status).toBe(404);
    }
    for (const path of ["/api/report", "/api/daily-snow", "/api/daily-snow/figure/2026-11-01/stake-alta", "/api/plume/CLN/2026110100/snow", "/daily-snow/opengraph-image"]) {
      const res = await call(path, { method: "POST" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
    expect(await (await call("/weather")).text()).toBe("static page");
    expect(env.ASSETS.fetch).toHaveBeenCalledOnce();
  });

  it("serves archived Daily Snow and figure stills directly from KV", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-02T15:00:00Z"));
    const { env, call } = setup();
    const post: DailySnowPost = {
      date: "2026-11-01", phase: "quiet", title: "Daily forecast", summary: "Quiet weather.",
      sections: [], figures: {}, numbers: { canyons: [], resorts: [] },
      generatedAt: FIXTURE_NOW.toISOString(), model: "test-model", trigger: "morning",
    };
    expect((await call("/api/daily-snow")).status).toBe(400);
    expect((await call("/api/daily-snow?date=2026-11-01")).status).toBe(404);
    await channelKV(env.SNOW_KV,"western-us").put(dailySnowKey(post.date), JSON.stringify(post));
    const res = await call("/api/daily-snow?date=2026-11-01");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ title: post.title, date: post.date });
    const key = dailySnowFigureKey(post.date, "stake-alta");
    await channelKV(env.SNOW_KV,"western-us").put(key, new Uint8Array([0xff, 0xd8, 0xff]).buffer);
    const figure = await call("/api/daily-snow/figure/2026-11-01/stake-alta");
    expect(figure.status).toBe(200);
    expect(figure.headers.get("content-type")).toBe("image/jpeg");
    expect(figure.headers.get("cache-control")).toBe("public, max-age=300, must-revalidate");
    const revision = "a".repeat(64);
    await channelKV(env.SNOW_KV,"western-us").put(dailySnowFigureKey(post.date, "stake-alta", revision), new Uint8Array([0xff, 0xd8, 0xff, 1]).buffer);
    const revisedPath = `/api/daily-snow/figure/${post.date}/stake-alta?v=${revision}`;
    const revised = await call(revisedPath);
    expect(revised.headers.get("cache-control")).toContain("immutable");
    expect((await revised.arrayBuffer()).byteLength).toBe(4);
    expect((await call(revisedPath, { method: "HEAD" })).headers.get("cache-control")).toContain("immutable");
    expect((await call(revisedPath.replace(revision, "invalid"))).status).toBe(404);
    expect((await call(revisedPath.replace(revision, "b".repeat(64)))).status).toBe(404);
    expect((await figure.arrayBuffer()).byteLength).toBe(3);
    await channelKV(env.SNOW_KV,"western-us").put(key, new Uint8Array([0, 1, 2]).buffer);
    expect((await call("/api/daily-snow/figure/2026-11-01/stake-alta")).status).toBe(404);
    expect((await call("/api/daily-snow/figure/not-a-date/stake-alta")).status).toBe(404);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it("serves any stored post by date, and caps both archive lists at the same recent window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-02T15:00:00Z"));
    const { env, call } = setup();
    // Twelve stored posts, newest first; the snapshot indexes them all (as before the cap shrank).
    const posts: DailySnowPost[] = Array.from({ length: 12 }, (_, i) => {
      const date = `2026-10-${String(31 - i).padStart(2, "0")}`;
      return {
        date, phase: "quiet", title: `Post ${date}`, summary: "Quiet weather.", sections: [], figures: {},
        numbers: { canyons: [], resorts: [] }, generatedAt: FIXTURE_NOW.toISOString(), model: "test-model", trigger: "morning",
      };
    });
    for (const p of posts) await channelKV(env.SNOW_KV,"western-us").put(dailySnowKey(p.date), JSON.stringify(p));
    const history: DailySnowHistoryEntry[] = posts.map((p) => ({ date: p.date, title: p.title, phase: "quiet", forecast: [] }));
    await env.SNOW_KV.put(channelStateKey("western-us"), JSON.stringify({ ...emptyDailySnowState(), current: posts[0], history }));

    const report = (await (await call("/api/report")).json()) as { dailySnow: ApiDailySnow };
    expect(report.dailySnow.archive.map((a) => a.date)).toEqual(posts.slice(0, DAILY_SNOW_ARCHIVE_POSTS).map((p) => p.date));
    const second = (await (await call(`/api/daily-snow?date=${posts[1].date}`)).json()) as ApiDailySnow;
    expect(second.archive).toHaveLength(DAILY_SNOW_ARCHIVE_POSTS);
    // Old links keep working: the oldest post is outside every list but still served.
    const oldest = await call(`/api/daily-snow?date=${posts.at(-1)!.date}`);
    expect(oldest.status).toBe(200);
    expect(await oldest.json()).toMatchObject({ date: posts.at(-1)!.date });
  });

  it("disables admin collection without a token and requires authorization when enabled", async () => {
    const disabled = setup();
    expect((await disabled.call("/api/admin/collect", { method: "POST" })).status).toBe(404);
    const { call, env } = setup("test-token");
    expect((await call("/api/admin/collect")).headers.get("allow")).toBe("POST");
    expect((await call("/api/admin/collect", { method: "POST" })).status).toBe(401);
    const { fetchImpl } = createFixtureFetch();
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
    const res = await call("/api/admin/collect?source=alta", {
      method: "POST", headers: { Authorization: "Bearer test-token" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as CollectSummary).results.map((r: { id: string }) => r.id)).toEqual(["alta"]);
    expect((await readSnapshot(env.SNOW_KV))?.sources.alta?.payload).toBeTruthy();
  });

  it("collects on scheduled events using the same direct bindings", async () => {
    const { env, ctx, pending } = setup();
    vi.spyOn(globalThis, "fetch").mockImplementation(createFixtureFetch().fetchImpl);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.scheduled({ scheduledTime: FIXTURE_NOW.getTime(), cron: "*/5 * * * *" } as ScheduledController, env, ctx);
    await Promise.all(pending);
    expect((await readSnapshot(env.SNOW_KV))?.sources.alta?.status).toBe("ok");
  });

  it("logs a failed collection instead of leaving an unhandled rejection", async () => {
    const { env, ctx, pending } = setup();
    env.COLLECTOR = { getByName: () => ({ collect: async () => { throw new Error("storage reset"); }, latest: async () => null, seed: async () => false }) };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await worker.scheduled({ scheduledTime: FIXTURE_NOW.getTime(), cron: "*/5 * * * *" } as ScheduledController, env, ctx);
    await Promise.all(pending);
    expect(JSON.parse(String(error.mock.calls[0][0]))).toMatchObject({ event: "collection_failed", error: "storage reset" });
  });
});

describe("admin publication through channel objects", () => {
  const auth = { Authorization: "Bearer test-token" };
  const reply = { title: "A Snow Outlook", summary: "Mountain weather varies across the tracked locations.", sections: [{ id: "update", paragraphs: [{ text: "Check the source times for the latest mountain forecast.", figure: "none" }] }] };

  it("returns once a forced attempt is reserved; the channel's alarm publishes it", async () => {
    const { env, call, channels } = setup("test-token");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    env.MODEL_CLIENT = { async run() { await gate; return { response: JSON.stringify(reply) }; } };
    vi.spyOn(globalThis, "fetch").mockImplementation(createFixtureFetch().fetchImpl);
    const res = await call("/api/admin/collect?source=alta&dailysnow=force&channel=utah", { method: "POST", headers: auth });
    const summary = (await res.json()) as CollectSummary;
    // The model is still held: the request did not wait for it.
    expect(summary.publications).toEqual([{ channel: "utah", scheduled: expect.any(String) }]);
    const during = (await (await call("/api/admin/channel?channel=utah", { headers: auth })).json()) as { pending: boolean; state: { lastAttemptAt: string } };
    expect(during.pending).toBe(true);
    expect(during.state.lastAttemptAt).toBe(summary.publications![0].scheduled);
    release();
    await channels.settle();
    expect(channels.outcomes).toEqual([{ channel: "utah", published: expect.any(String) }]);
    const after = (await (await call("/api/admin/channel?channel=utah", { headers: auth })).json()) as { pending: boolean; state: { current: { generatedAt: string } } };
    expect(after.pending).toBe(false);
    expect(after.state.current.generatedAt).toBe(summary.publications![0].scheduled);
    // Readers see it through the KV read copy, and the admin report through the objects.
    const report = (await (await call("/api/report")).json()) as ReportResponse;
    expect(report.dailySnows?.utah?.generatedAt).toBe(after.state.current.generatedAt);
    const direct = (await (await call("/api/admin/report", { headers: auth })).json()) as ReportResponse;
    expect(direct.dailySnows?.utah?.generatedAt).toBe(after.state.current.generatedAt);
    expect(direct.sources.alta.status).toBe("ok");
  });

  it("seeds only empty objects", async () => {
    const { call } = setup("test-token");
    const snapshot = { schemaVersion: 1, writtenAt: FIXTURE_NOW.toISOString(), sources: {} };
    const channels = { utah: { ...emptyDailySnowState(), lastError: "seeded" } };
    const seed = () => call("/api/admin/seed", { method: "POST", headers: auth, body: JSON.stringify({ snapshot, channels }) }).then((r) => r.json());
    expect(await seed()).toEqual({ snapshot: true, channels: { utah: true } });
    expect(await seed()).toEqual({ snapshot: false, channels: { utah: false } });
    const status = (await (await call("/api/admin/channel?channel=utah", { headers: auth })).json()) as { state: { lastError: string } };
    expect(status.state.lastError).toBe("seeded");
    expect((await call("/api/admin/seed", { method: "POST", headers: auth, body: JSON.stringify({ channels: { nowhere: {} } }) })).status).toBe(400);
  });

  it("guards every admin route with the token and its method", async () => {
    const disabled = setup();
    for (const path of ["/api/admin/channel?channel=utah", "/api/admin/report", "/api/admin/seed"]) expect((await disabled.call(path)).status).toBe(404);
    const { call } = setup("test-token");
    expect((await call("/api/admin/report")).status).toBe(401);
    expect((await call("/api/admin/report", { method: "POST", headers: auth })).headers.get("allow")).toBe("GET");
    expect((await call("/api/admin/seed", { headers: auth })).headers.get("allow")).toBe("POST");
    expect((await call("/api/admin/channel?channel=nowhere", { headers: auth })).status).toBe(400);
  });
});
