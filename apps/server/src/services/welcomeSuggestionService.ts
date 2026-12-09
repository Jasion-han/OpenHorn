import { conversations } from "db";
import { desc, eq } from "drizzle-orm";
import { createAdapter } from "../agent-adapters";
import { db } from "../db";
import { getChannels, getResolvedChannelForUser } from "./channelService";
import { decisionEnhancements } from "./decisionEnhancements";
import { getSettingValues, setSettingValue } from "./settingsService";

/**
 * Suggestions shown on the desktop welcome screen.
 *
 * Generating these costs a model round-trip, which must never sit in front of
 * the first paint. So the read path only ever returns what is already cached and
 * schedules a refresh in the background; the UI shows its built-in defaults
 * until a generated set exists, then swaps them in on a later visit.
 */

const SETTING_KEY = "welcome.suggestions";
const TTL_MS = 12 * 60 * 60 * 1000;
export const SUGGESTION_COUNT = 5;
/**
 * Ask for a few extra: the echo filter below removes anything restating a recent
 * conversation, and without slack a couple of drops would leave the row short.
 */
const GENERATE_COUNT = SUGGESTION_COUNT + 2;
/** Long enough to be a real task, short enough for one line in the UI. */
const MAX_SUGGESTION_LENGTH = 24;
/** How many recent titles describe "what this user works on". */
const CONTEXT_TITLE_COUNT = 15;

interface CachedSuggestions {
  items: string[];
  generatedAt: number;
  /** Fingerprint of the context used, so new activity invalidates the cache. */
  seed: string;
}

function parseCache(raw: string | undefined): CachedSuggestions | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedSuggestions>;
    if (!Array.isArray(parsed.items) || parsed.items.length === 0) return null;
    const items = parsed.items.filter((item): item is string => typeof item === "string");
    if (items.length === 0) return null;
    return {
      items,
      generatedAt: typeof parsed.generatedAt === "number" ? parsed.generatedAt : 0,
      seed: typeof parsed.seed === "string" ? parsed.seed : "",
    };
  } catch {
    return null;
  }
}

async function readContext(userId: string) {
  const rows = await db
    .select({ id: conversations.id, title: conversations.title })
    .from(conversations)
    .where(eq(conversations.userId, userId))
    .orderBy(desc(conversations.updatedAt))
    .limit(CONTEXT_TITLE_COUNT);

  const titles = rows.map((row) => row.title.trim()).filter((title) => title.length > 0);
  // The newest conversation id plus the count is enough to notice "the user has
  // done something since" without hashing every title.
  const seed = `${rows[0]?.id ?? "none"}:${rows.length}`;
  return { titles, seed };
}

function isFresh(cache: CachedSuggestions, seed: string, now: number): boolean {
  return cache.seed === seed && now - cache.generatedAt < TTL_MS;
}

/** Strips list numbering, bullets and quotes the model may wrap each line in. */
function normalizeSuggestion(line: string): string {
  const cleaned = line
    .replace(/^\s*[-*•]\s*/, "")
    .replace(/^\s*\d+[.、)]\s*/, "")
    .replace(/^["'“”‘’]|["'“”‘’]$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > MAX_SUGGESTION_LENGTH ? "" : cleaned;
}

function parseModelOutput(content: string): string[] {
  const out: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const item = normalizeSuggestion(line);
    if (item && !out.includes(item)) out.push(item);
    if (out.length === GENERATE_COUNT) break;
  }
  return out;
}

/** Comparison form: punctuation, spaces and case carry no meaning here. */
function normalizeForCompare(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
}

function bigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2));
  return out;
}

/**
 * Dice coefficient over character bigrams. Substring checks are not enough for
 * CJK: "特斯拉股价走势如何" and "分析特斯拉本周股价走势" contain neither one another
 * yet are plainly the same request.
 */
function similarity(a: string, b: string): number {
  const left = bigrams(normalizeForCompare(a));
  const right = bigrams(normalizeForCompare(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

/** Above this, a suggestion is just restating something already in the list. */
const ECHO_SIMILARITY = 0.5;
/** Only the most recent handful count as "already done" — older ones may recur. */
const ECHO_TITLE_COUNT = 5;

/**
 * Drops suggestions that echo what the user just did. The context feeding
 * generation is the recent conversation titles, so the model happily proposes
 * the very task whose conversation it is reading.
 */
export function dropEchoes(items: string[], recentTitles: string[]): string[] {
  const recent = recentTitles.slice(0, ECHO_TITLE_COUNT);
  return items.filter(
    (item) => !recent.some((title) => similarity(item, title) >= ECHO_SIMILARITY),
  );
}

function buildPrompt(titles: string[]): string {
  return [
    "下面是一位用户最近的对话标题，反映了他平时在做的事：",
    "",
    titles.map((title) => `- ${title}`).join("\n"),
    "",
    `请据此写 ${GENERATE_COUNT} 条他接下来可能想做的任务，作为新会话的输入建议。要求：`,
    "- 每条独立成行，不要编号、不要符号前缀、不要引号",
    `- 每条不超过 ${MAX_SUGGESTION_LENGTH} 个字，是一句可以直接发给助手的话`,
    "- 每条方向都不同，不要互相重复",
    "- 不要复述上面已经出现过的标题，写他还没做过的下一步",
    `- 只输出这 ${GENERATE_COUNT} 行，不要任何其他内容`,
  ].join("\n");
}

async function tryChannel(userId: string, channelId: string, titles: string[]): Promise<string[]> {
  const resolved = await getResolvedChannelForUser(userId, channelId);
  if (!resolved) return [];

  const adapter = createAdapter(
    resolved.channel.protocol,
    resolved.apiKey,
    resolved.channel.baseUrl || undefined,
  );

  const response = await adapter.chat({
    model: resolved.modelId,
    messages: [{ role: "user", content: buildPrompt(titles) }],
    maxTokens: 320,
    requestTimeoutMs: 25_000,
  });

  return parseModelOutput(response.content ?? "");
}

async function generate(userId: string, titles: string[]): Promise<string[]> {
  const channels = await getChannels(userId);
  const enabled = channels.filter((channel) => channel.enabled);
  if (enabled.length === 0) return [];

  // Default channel first, then the rest — the default is out of quota often
  // enough (429) that giving up on it would mean never producing suggestions,
  // even with other working channels configured. Mirrors autoTitleService.
  const ordered = [
    ...enabled.filter((channel) => channel.isDefault),
    ...enabled.filter((channel) => !channel.isDefault),
  ];

  for (const channel of ordered) {
    try {
      const items = await tryChannel(userId, channel.id, titles);
      if (items.length > 0) return items;
    } catch {
      // Quota, network, or a model that ignored the format — try the next one.
    }
  }
  return [];
}

export const SUGGESTION_RETRY_MS = 60_000;

interface WelcomeSuggestionDeps {
  readContext: typeof readContext;
  readCache: (userId: string) => Promise<string | undefined>;
  writeCache: (userId: string, value: string) => Promise<unknown>;
  generate: typeof generate;
  now?: () => number;
  filter?: (userId: string, items: string[], titles: string[]) => Promise<string[] | null>;
}

/** Scoped coordination keeps failed automatic refreshes from becoming paid retry loops. */
export function createWelcomeSuggestionService(deps: WelcomeSuggestionDeps) {
  const now = deps.now ?? Date.now;
  const inFlight = new Set<string>();
  const retryAfter = new Map<string, number>();

  async function refreshWelcomeSuggestions(userId: string): Promise<string[]> {
    if (inFlight.has(userId) || (retryAfter.get(userId) ?? 0) > now()) return [];
    // Prune expired cooldowns, including users who never visit again.
    for (const [id, until] of retryAfter) if (until <= now()) retryAfter.delete(id);
    inFlight.add(userId);
    let succeeded = false;
    try {
      const { titles, seed } = await deps.readContext(userId);
      if (titles.length === 0) return [];
      const generated = await deps.generate(userId, titles);
      const semantic = deps.filter
        ? await deps.filter(userId, generated, titles).catch(() => null)
        : null;
      const items = (semantic ?? dropEchoes(generated, titles)).slice(0, SUGGESTION_COUNT);
      if (items.length === 0) return [];
      await deps.writeCache(userId, JSON.stringify({ items, generatedAt: now(), seed }));
      succeeded = true;
      return items;
    } catch {
      return [];
    } finally {
      if (!succeeded) retryAfter.set(userId, now() + SUGGESTION_RETRY_MS);
      inFlight.delete(userId);
    }
  }

  async function getWelcomeSuggestions(userId: string) {
    const cache = parseCache(await deps.readCache(userId));
    const { seed } = await deps.readContext(userId);
    const fresh = cache ? isFresh(cache, seed, now()) : false;
    if (!fresh) void refreshWelcomeSuggestions(userId);
    return { suggestions: cache?.items ?? [], stale: !fresh };
  }

  return { refreshWelcomeSuggestions, getWelcomeSuggestions };
}

const service = createWelcomeSuggestionService({
  readContext,
  readCache: async (userId) => (await getSettingValues(userId, [SETTING_KEY]))[SETTING_KEY],
  writeCache: (userId, value) => setSettingValue(userId, SETTING_KEY, value),
  generate,
  filter: (userId, items, titles) => decisionEnhancements.filterSuggestions(userId, items, titles),
});

export const { refreshWelcomeSuggestions, getWelcomeSuggestions } = service;
