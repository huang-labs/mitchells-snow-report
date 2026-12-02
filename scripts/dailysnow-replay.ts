/**
 * Replays saved Daily Snow digests against the real model, for prompt tuning
 * across several days of data instead of one live run. Each digest goes
 * through the current prompt and validator; nothing is stored.
 *
 *   npm run -s dailysnow:once -- --now 2026-11-03T13:00:00Z --save-digest digests/2026-11-03.json > /dev/null
 *   OPENROUTER_API_KEY=… npm run dailysnow:replay -- digests/ [--model <id>] [--reasoning low|medium|high] [--max-tokens <n>] [--out <dir>]
 *
 * Takes regional or Western digest files (or directories of them). Calls
 * OpenRouter directly with the production 5-minute timeout. Prints one line
 * per digest: validity, words, sections, figures, tokens and time; --out saves
 * each raw response and the validated post.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { MODEL, createOpenRouterClient, responseJson } from "../src/lib/ai/model";
import type { DailyDigest } from "../src/lib/dailysnow/digest";
import { buildModelInput, DAILY_SNOW_TIMEOUT_MS, validateDailySnow } from "../src/lib/dailysnow/llm";
import { buildWesternInput, validateWestern, westernModelInput } from "../src/lib/dailysnow/western";

type WesternInput = ReturnType<typeof buildWesternInput>;

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const model = option("--model") ?? MODEL;
const reasoning = option("--reasoning");
if (reasoning && !["low", "medium", "high"].includes(reasoning)) {
  console.error("--reasoning must be low, medium or high");
  process.exit(2);
}
const maxTokens = Number(option("--max-tokens") ?? 0);
if (maxTokens < 0 || !Number.isInteger(maxTokens)) {
  console.error("--max-tokens must be a positive integer");
  process.exit(2);
}
const outDir = option("--out");
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey || !args.length) {
  console.error("Usage: OPENROUTER_API_KEY=… npm run dailysnow:replay -- <digest.json | dir>… [--model <id>] [--reasoning low|medium|high] [--max-tokens <n>] [--out <dir>]");
  process.exit(2);
}
const ai = createOpenRouterClient(apiKey, { baseUrl: process.env.OPENROUTER_BASE_URL });
const files = args.flatMap((p) => (statSync(p).isDirectory() ? readdirSync(p).filter((f) => f.endsWith(".json")).sort().map((f) => join(p, f)) : [p]));
if (outDir) mkdirSync(outDir, { recursive: true });

let failures = 0;
for (const file of files) {
  const digest = JSON.parse(readFileSync(file, "utf8")) as DailyDigest | WesternInput;
  const western = !("figures" in digest);
  const started = Date.now();
  const line = [`${basename(file)} ${model}${western ? " western" : ""}${reasoning ? ` reasoning=${reasoning}` : ""}`];
  try {
    const input = western
      ? westernModelInput(model, digest as WesternInput)
      : buildModelInput(model, digest as DailyDigest);
    if (reasoning) input.reasoning = { effort: reasoning };
    if (maxTokens) input.max_tokens = maxTokens;
    const result = await ai.run(model, input, { timeoutMs: DAILY_SNOW_TIMEOUT_MS });
    const usage = (result as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage;
    if (outDir) writeFileSync(join(outDir, `${basename(file, ".json")}.response.json`), JSON.stringify(result, null, 2));
    const post = western
      ? validateWestern(responseJson(result), digest as WesternInput)
      : validateDailySnow(responseJson(result), digest as DailyDigest);
    if (outDir) writeFileSync(join(outDir, `${basename(file, ".json")}.post.json`), JSON.stringify(post, null, 2));
    const regionalPost = western ? null : post as ReturnType<typeof validateDailySnow>;
    const westernPost = western ? post as ReturnType<typeof validateWestern> : null;
    const paragraphs = westernPost
      ? [...westernPost.overview, ...westernPost.shortTerm, ...westernPost.extended]
      : regionalPost!.sections.flatMap((s) => s.paragraphs);
    const words = paragraphs.map((p) => typeof p === "string" ? p : p.text).join(" ").split(/\s+/).filter(Boolean).length;
    line.push(
      `ok "${post.title}"`,
      `${words} words`,
      `sections ${westernPost ? "update+short-term+extended" : regionalPost!.sections.map((s) => s.id).join("+")}`,
      `figures ${westernPost ? "none" : regionalPost!.sections.flatMap((s) => s.paragraphs).flatMap((p) => (p.figure ? [p.figure] : [])).join(",") || "none"}`,
      `tokens ${usage?.prompt_tokens ?? "?"} in / ${usage?.completion_tokens ?? "?"} out`,
    );
  } catch (e) {
    failures++;
    line.push(`FAILED ${e instanceof Error ? e.message : String(e)}`);
  }
  line.push(`${Math.round((Date.now() - started) / 1000)} s`);
  console.log(line.join(" · "));
}
process.exit(failures ? 1 : 0);