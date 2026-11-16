import type { Intent } from "./intent.ts";
import { SourceError, requestJson } from "./sources/http.ts";
import type { SourceDeps } from "./sources/types.ts";
import { truncate } from "./text.ts";

/**
 * The AI pass. The rules in intent.ts are a cheap first filter; whatever they
 * let through is read by a language model, which removes marketing written as
 * a question, opinions, and keywords used in another sense.
 *
 * It is optional: without an API key, or when the daily cap is used up or the
 * model fails, the rules' answer stands.
 */
export type JudgeItem = {
  id: string;
  keyword: string;
  text: string;
  /** For a comment or reply: the title or text it answers. */
  context?: string;
};

export type Verdict = {
  intent: Intent;
  reason: string;
  /** The author's company, only when they state it themselves. */
  company?: string;
};

export type Judge = {
  readonly model: string;
  /** Verdicts by item id. Items the model did not answer for are left out. */
  judge(items: JudgeItem[]): Promise<Map<string, Verdict>>;
};

export type JudgeOptions = {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
};

export const JUDGE_BATCH_SIZE = 8;
const MAX_ITEM_CHARS = 900;

const SYSTEM = `You screen public social media posts for a B2B sales team. For each item decide whether the AUTHOR is a possible buyer showing intent about the topic keyword.

Intent labels:
- "asking_recommendation": the author is looking for a product, tool, service or alternative, for themselves or their team.
- "competitor_complaint": the author is unhappy with a product they use, or is leaving it.
- "problem": the author describes a problem they have that a product in this topic could solve.
- "none": everything else. This includes promotion or announcements of the author's own product, marketing written as a question, news, tutorials, job ads, jokes, general opinions, answers that help someone else, and the keyword used in an unrelated sense.

Be strict: when unsure, answer "none".

Reply with JSON only, in this shape:
{"items":[{"id":"<item id>","intent":"<label>","reason":"<at most 12 words>","company":"<the author's own company if they name it, else null>"}]}`;

const LABELS: Record<string, Intent> = {
  asking_recommendation: "asking_recommendation",
  competitor_complaint: "competitor_complaint",
  problem: "problem",
  none: "noise",
};

function userMessage(items: JudgeItem[]) {
  return items
    .map((item) => {
      const context = item.context ? `\nIn reply to: ${truncate(item.context.replace(/\s+/g, " "), 200)}` : "";
      return `Item ${item.id}\nTopic keyword: ${item.keyword}${context}\nText: ${truncate(item.text.replace(/\s+/g, " "), MAX_ITEM_CHARS)}`;
    })
    .join("\n\n");
}

/** Models wrap JSON in prose or code fences often enough to plan for it. */
export function parseVerdicts(content: string, ids: Set<string>) {
  const verdicts = new Map<string, Verdict>();
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return verdicts;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    return verdicts;
  }
  const list = (parsed as { items?: unknown } | null)?.items;
  if (!Array.isArray(list)) return verdicts;
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const id = String(entry.id ?? "").replace(/^item\s+/i, "");
    const intent = LABELS[String(entry.intent ?? "").toLowerCase().trim()];
    if (!ids.has(id) || !intent || verdicts.has(id)) continue;
    const reason = typeof entry.reason === "string" && entry.reason.trim() ? truncate(entry.reason.trim(), 140) : "No reason given";
    const company = typeof entry.company === "string" && entry.company.trim() && !/^(null|none|n\/a|unknown)$/i.test(entry.company.trim()) ? truncate(entry.company.trim(), 120) : undefined;
    verdicts.set(id, { intent, reason, company });
  }
  return verdicts;
}

export function createJudge(deps: SourceDeps, options: JudgeOptions): Judge {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const openRouter = /(^|\.)openrouter\.ai$/i.test(new URL(baseUrl).hostname);
  return {
    model: options.model,
    async judge(items) {
      if (!items.length) return new Map();
      const body = (await requestJson(deps, `${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
        timeoutMs: options.timeoutMs ?? 60_000,
        body: JSON.stringify({
          model: options.model,
          temperature: 0,
          max_tokens: 150 + items.length * 90,
          // Thinking models spend the whole budget reasoning; this task does not need it.
          ...(openRouter ? { reasoning: { enabled: false } } : {}),
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: userMessage(items) },
          ],
        }),
      })) as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = body.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) throw new SourceError("The intent model returned no text");
      return parseVerdicts(content, new Set(items.map((item) => item.id)));
    },
  };
}
