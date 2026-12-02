import { createFetchContext, type CollectorSecrets } from "../http";
import { hasModel, resolveModel, type ModelEnv } from "../ai/model";
import { channelById, type ChannelId } from "../catalog";
import { denverDate, localTime } from "./facts";
import { DAILY_SNOW_ARCHIVE_POSTS, dailySnowArchiveTtlS } from "../report";
import type { KVLike } from "../store";
import type { DailySnowFigure, DailySnowLink, DailySnowPost, DailySnowState, Snapshot } from "../types";
import { historyEntry } from "./continuity";
import { buildDailyDigest, type FigureCandidate } from "./digest";
import { askDailySnow } from "./llm";
import { FIGURE_LIMIT, significantStorm } from "./figure-plan";
import { isSnowPlume } from "./plume";
import { stormForPost } from "./storms";
import { shouldRunDailySnow } from "./schedule";
import { newSnowSince, regionalSignals, STORM_UPDATE_TRIGGER } from "./storm-update";

export interface DailySnowEnv extends CollectorSecrets, ModelEnv {
  /** "false" disables inference, for local collection without paid model calls. */
  AI_ENABLED?: string;
  DAILY_SNOW_CHANNEL?: ChannelId;
  beforePublish?: () => Promise<void>;
  SNOW_KV: KVLike;
}

/** Archived posts and their figure stills (one write per post, plus one per image figure).
    Each expires DAILY_SNOW_RETENTION_DAYS after its post date; /api/daily-snow serves any still stored. */
export const dailySnowKey = (date: string) => `dailysnow:v1:${date}`;
export const dailySnowFigureKey = (date: string, id: string, revision?: string) =>
  revision ? `dailysnow-fig:v2:${date}:${id}:${revision}` : `dailysnow-fig:v1:${date}:${id}`;
export const dailySnowFigureUrl = (date: string, id: string, revision?: string) =>
  `/api/daily-snow/figure/${date}/${id}${revision ? `?v=${revision}` : ""}`;
const MAX_IMAGE_BYTES = 3_000_000;

/** Point the archived post at `date` forward to its newer neighbor. A failure only costs that one
    "newer" link (the page falls back to the archive list), so it never fails the new post. */
export async function linkNewer(kv: KVLike, date: string, newer: DailySnowLink, now: Date): Promise<void> {
  try {
    const raw = await kv.get(dailySnowKey(date), "text");
    if (!raw) return;
    await kv.put(dailySnowKey(date), JSON.stringify({ ...(JSON.parse(raw) as DailySnowPost), newer }), {
      expirationTtl: dailySnowArchiveTtlS(date, now),
    });
  } catch (err) {
    console.warn("daily-snow: could not link the previous post forward", err);
  }
}

export function emptyDailySnowState(): DailySnowState {
  return {
    current: null,
    lastAttemptAt: null,
    lastFinishedAt: null,
    lastError: null,
    consecutiveFailures: 0,
    history: [],
  };
}

/** Drop the retired per-channel request counters when old state is read. */
export function normalizeDailySnowState(state: DailySnowState): DailySnowState {
  if (!("attempts" in state)) return state;
  const copy = { ...state } as DailySnowState & { attempts?: unknown };
  delete copy.attempts;
  return copy;
}

export interface DailySnowPlan {
  /** State to store before the model call (reserves the attempt). */
  state: DailySnowState;
  /** Resolves to the state to store afterwards. Never rejects. */
  run?: () => Promise<DailySnowState>;
  /** Why no post is written this run, when it was due. */
  skipped?: string;
}

/**
 * Our last post before `date`, for continuity. Usually the current post; when
 * today's post is being rewritten (a forced run), the one it links back to.
 * Without it the post is still written, just without the previous post's text.
 */
async function previousPost(kv: KVLike, current: DailySnowPost | null, date: string): Promise<DailySnowPost | null> {
  if (!current || current.date < date) return current;
  if (!current.older) return null;
  try {
    const raw = await kv.get(dailySnowKey(current.older.date), "text");
    return raw ? (JSON.parse(raw) as DailySnowPost) : null;
  } catch (err) {
    console.warn("daily-snow: could not read the previous post", err);
    return null;
  }
}

/** Copy each used image figure into KV so the post keeps this morning's still. Figures that fail are dropped. */
export async function storeFigures(
  used: FigureCandidate[],
  date: string,
  env: DailySnowEnv,
  now: Date,
  fetchImpl: typeof fetch | undefined,
): Promise<Record<string, DailySnowFigure>> {
  const ctx = createFetchContext(env, now, fetchImpl);
  const out: Record<string, DailySnowFigure> = {};
  await Promise.all(
    used.map(async (c) => {
      const f = c.figure;
      if (f.kind !== "image") return void (out[f.id] = f);
      try {
        const bytes =
          c.source?.kind === "kv"
            ? await env.SNOW_KV.get(c.source.key, "arrayBuffer")
            : c.source?.kind === "url"
              ? ((
                  await ctx.fetchBytes(c.source.url, {
                    contentType: "image/",
                    maxBytes: MAX_IMAGE_BYTES,
                    browserLike: true,
                  })
                ).buffer as ArrayBuffer)
              : null;
        if (!bytes || !bytes.byteLength) return;
        const hash = await crypto.subtle.digest("SHA-256", bytes);
        const revision = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
        await env.SNOW_KV.put(dailySnowFigureKey(date, f.id, revision), bytes, {
          expirationTtl: dailySnowArchiveTtlS(date, now),
        });
        out[f.id] = {
          ...f,
          url:
            dailySnowFigureUrl(date, f.id, revision) +
            (env.DAILY_SNOW_CHANNEL ? `&channel=${env.DAILY_SNOW_CHANNEL}` : ""),
        };
      } catch (e) {
        console.error(`dailysnow: figure ${f.id} not stored`, e);
      }
    }),
  );
  return out;
}

/**
 * Decide whether to write today's post after a collection run. Same two-phase
 * shape as planRecommendation: the attempt is stored with the fresh sources,
 * then `run` asks the model. Returns undefined without an OpenRouter key or
 * injected model client.
 */
export function planDailySnow(
  prev: DailySnowState | undefined,
  snapshot: Snapshot,
  env: DailySnowEnv,
  now: Date,
  opts: { force?: boolean; trigger?: typeof STORM_UPDATE_TRIGGER; fetchImpl?: typeof fetch } = {},
): DailySnowPlan | undefined {
  if (env.AI_ENABLED === "false" || !hasModel(env)) return undefined;
  const ai = resolveModel(env, opts.fetchImpl)!;
  const base = normalizeDailySnowState(prev ?? emptyDailySnowState());
  const trigger = opts.force
    ? "manual"
    : (opts.trigger ?? shouldRunDailySnow(base, now, env.DAILY_SNOW_CHANNEL));
  if (!trigger) return { state: base };

  const build = buildDailyDigest(snapshot, base.current, base.history, now);
  if (!build.worthPosting && !opts.force) return { state: base, skipped: "off-season" };

  const date = denverDate(now, channelById(env.DAILY_SNOW_CHANNEL ?? "utah")!.timeZone);
  // A storm update rewrites today's edition with the reports that arrived after it.
  // Re-checked against the snapshot it writes from: a report since corrected is no reason to rewrite.
  const morning = trigger === STORM_UPDATE_TRIGGER && base.current?.date === date ? base.current : null;
  const newReports = morning ? newSnowSince(morning, regionalSignals(snapshot, now)) : [];
  if (trigger === STORM_UPDATE_TRIGGER && !newReports.length) return { state: base, skipped: "storm update no longer due" };
  const startedAt = Date.now();
  const attempt: Partial<DailySnowState> = {
    lastAttemptAt: now.toISOString(),
  };
  const reserved: DailySnowState = { ...base, ...attempt };
  const finishedAt = () => new Date(now.getTime() + (Date.now() - startedAt)).toISOString();

  const run = async (): Promise<DailySnowState> => {
    try {
      await env.beforePublish?.();
      const previous = await previousPost(env.SNOW_KV, base.current, date);
      // Collection may have merged newer source/storm records before this call.
      const {
        digest,
        numbers,
        stormRecap,
        figures: candidates,
      } = buildDailyDigest(snapshot, previous, base.history, now);
      if (morning)
        digest.stormUpdate = {
          morningPostedLocal: localTime(morning.generatedAt, now, digest.timeZone),
          newReports,
          morningEdition: {
            title: morning.title,
            summary: morning.summary,
            paragraphs: morning.sections.flatMap((s) => s.paragraphs.map((p) => p.text)),
          },
        };
      const { value: r, model, retryReason } = await askDailySnow(ai, digest);
      const wanted = new Set(
        r.sections.flatMap((s) => s.paragraphs.map((p) => p.figure)).filter((f): f is string => !!f),
      );
      // Area-specific event records stay separate even within one editorial region.
      const required = new Set(
        candidates.filter((c) => c.figure.id.startsWith("storm-recap-")).map((c) => c.figure.id),
      );
      // A storm recap must accompany its event facts, even if prose omits it.
      if (stormRecap) {
        required.add("storm-recap");
      }
      for (const id of required) wanted.add(id);
      // One slot stays free for the accumulated-snow plume code adds below.
      const limit = FIGURE_LIMIT[digest.phase];
      const plumeSlot = candidates.some((c) => isSnowPlume(c.figure.id)) ? 1 : 0;
      while (wanted.size > limit - plumeSlot) {
        const optional = [...wanted].reverse().find((id) => !required.has(id));
        if (!optional) break;
        wanted.delete(optional);
      }
      const figures = await storeFigures(
        candidates.filter((c) => wanted.has(c.figure.id)),
        date,
        env,
        now,
        opts.fetchImpl,
      );
      // A plume is part of the report even if the model omitted it. Prefer CLN,
      // then try another station if its frozen still is unavailable. Never invent
      // prose or values for the image; the article renders its code-written caption.
      if (!Object.keys(figures).some(isSnowPlume)) {
        const plumes = candidates
          .filter((c) => isSnowPlume(c.figure.id) && !wanted.has(c.figure.id))
          .sort((a, b) => Number(b.figure.id === "plume-snow-cln") - Number(a.figure.id === "plume-snow-cln"));
        for (const candidate of plumes) {
          const copied = await storeFigures([candidate], date, env, now, opts.fetchImpl);
          if (!copied[candidate.figure.id]) continue;
          // Reserve one of the phase's figure slots for the required plume.
          if (Object.keys(figures).length >= limit) {
            const lastOptional = [...wanted].reverse().find((id) => !required.has(id) && figures[id]);
            if (lastOptional) delete figures[lastOptional];
          }
          Object.assign(figures, copied);
          break;
        }
      }
      const older = base.history.find((h) => h.date < date);
      const post: DailySnowPost = {
        date,
        channel: env.DAILY_SNOW_CHANNEL,
        timeZone: channelById(env.DAILY_SNOW_CHANNEL ?? "utah")!.timeZone,
        areaStormRecaps: Object.values(snapshot.areaStorms ?? {}).flatMap((s) => {
          const event = stormForPost(s, now);
          return significantStorm(event) ? [event] : [];
        }),
        phase: digest.phase,
        title: r.title,
        summary: r.summary,
        sections: r.sections.map((s) => ({
          ...s,
          paragraphs: s.paragraphs.map((p) => ({ ...p, figure: p.figure && figures[p.figure] ? p.figure : null })),
        })),
        figures,
        numbers,
        ...(stormRecap ? { stormRecap } : {}),
        generatedAt: now.toISOString(),
        ...(morning ? { firstPostedAt: morning.firstPostedAt ?? morning.generatedAt } : {}),
        model,
        trigger,
        ...(retryReason ? { fallbackReason: retryReason } : {}),
        ...(older ? { older: { date: older.date, title: older.title } } : {}),
      };
      await env.beforePublish?.();
      await env.SNOW_KV.put(dailySnowKey(date), JSON.stringify(post), {
        expirationTtl: dailySnowArchiveTtlS(date, now),
      });
      if (older) await linkNewer(env.SNOW_KV, older.date, { date, title: post.title }, now);
      const history = [historyEntry(post), ...base.history.filter((h) => h.date !== date)].slice(
        0,
        DAILY_SNOW_ARCHIVE_POSTS,
      );
      return {
        ...reserved,
        current: post,
        history,
        lastError: null,
        consecutiveFailures: 0,
        lastFinishedAt: finishedAt(),
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        ...reserved,
        lastError: message.slice(0, 500),
        consecutiveFailures: base.consecutiveFailures + 1,
        lastFinishedAt: finishedAt(),
      };
    }
  };
  return { state: reserved, run };
}
