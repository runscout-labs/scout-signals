import { truncate } from "./text.ts";

/**
 * Rule-based intent check. It costs nothing and is deterministic; an LLM pass
 * can be layered on later for the borderline cases.
 */
export type Intent = "asking_recommendation" | "competitor_complaint" | "problem" | "engaging" | "noise";

export type Classification = { intent: Intent; score: number; reason: string };

/** `alsoNeeds` makes a loose phrase count only next to a second clue. */
type Rule = { pattern: RegExp; alsoNeeds?: RegExp };

/** Words that show the writer is the one searching. */
const SEEKING = /\?|\b(looking|searching|need|needs|want|wants|recommend|suggest|find|found|switch|switching|replace|replacing|try|tried|trying)\b/i;

const PROMOTION: Rule[] = [
  { pattern: /\b(we|i)(['’]ve| have)? (just |recently |finally )?(launched|released|shipped|open[- ]sourced)\b/i },
  { pattern: /\b(check out|try|introducing|announcing|presenting) (our|my)\b/i },
  { pattern: /^\s*(show hn|launch hn|introducing|announcing)\b/i },
  { pattern: /\b(sign up (now|today|here|free)|free trial|use (the )?code|\d+% off|discount code|link in bio|book a (demo|call)|dm me|limited[- ]time offer)\b/i },
  { pattern: /\b(we are|we['’]re|i am|i['’]m) hiring\b/i },
  { pattern: /\b(sponsored|affiliate link|#ad)\b/i },
];

const RECOMMENDATION: Rule[] = [
  { pattern: /\b(any|some|good|better|cheaper|free|open[- ]source)\s+(\w+\s+)?(alternatives?|recommendations?|suggestions?)\b/i },
  // "An alternative to X" is often just an opinion; it counts when the writer is searching.
  { pattern: /\balternatives? (to|for)\b/i, alsoNeeds: SEEKING },
  { pattern: /\b(looking|searching|hunting|shopping) for (a|an|some|the|any|good|better)\b/i },
  { pattern: /\b(can|could|would) (anyone|anybody|someone|somebody|you) (recommend|suggest)\b/i },
  { pattern: /\b(recommendations?|suggestions?) (for|on|please|needed|wanted)\b/i },
  { pattern: /\bwhat (do|does|did|are|is) (you|people|everyone|y['’]?all|folks|your team|your company)\b[^.?!]{0,80}\b(use|using|recommend)\b/i },
  { pattern: /\bwhat(['’]s| is| are) (the|a) (best|good|go-to)\b/i },
  { pattern: /\bbest (tool|tools|software|app|apps|platform|service|solution|way)\b[^.?!]{0,40}\b(for|to)\b/i },
  { pattern: /\bwhich (tool|software|app|platform|service|solution|crm|provider|one)\b/i },
  { pattern: /\b(need|want|require)s? (a|an|some) (new |better |good |simple |cheap |free )?(tool|software|app|platform|solution|service|system)\b/i },
  { pattern: /\bis there (a|an|any) (tool|software|app|way|service|platform|solution)\b/i },
  { pattern: /\b(tool|software|app|platform) (recommendations?|suggestions?)\b/i },
];

const COMPLAINT: Rule[] = [
  { pattern: /\b(switch(ing|ed)?|mov(e|ing|ed)|migrat(e|ing|ed)|leav(e|ing)) (away )?from\b/i },
  { pattern: /\b(frustrated|fed up|annoyed|disappointed|unhappy|dissatisfied) (with|by)\b/i },
  { pattern: /\b(hate|can['’]?t stand|sick of|tired of|done with|giving up on|ditch(ing|ed)?)\b/i },
  { pattern: /\btoo (expensive|pricey|slow|complicated|complex|buggy|clunky|limited)\b/i },
  { pattern: /\b(cancel(l)?ed|cancel(l)?ing) (my|our)\b/i },
  { pattern: /\bprice (hike|increase|jump)|raised (their|the) prices?\b/i },
  { pattern: /\b(terrible|awful|horrible|worst|useless) (support|experience|ux|ui|product|service)\b/i },
  { pattern: /\bkeeps? (crashing|breaking|failing|going down)\b/i },
];

const PROBLEM: Rule[] = [
  { pattern: /\bstruggl(e|es|ing) (with|to)\b/i },
  { pattern: /\bhow (do|can|should|would|did) (i|we|you|people)\b/i },
  { pattern: /\b(any|anyone have|anyone got) (tips|advice|ideas|experience)\b/i },
  { pattern: /\b(having|have|had|run into|running into) (trouble|issues?|problems?|a hard time)\b/i },
  { pattern: /\b(pain point|bottleneck|nightmare|headache)\b/i },
  { pattern: /\bneeds? (help|a way|to find|advice)\b/i },
  { pattern: /\bwasting (hours|time|money)\b/i },
];

const BUSINESS_VOICE = /\b(we|our (team|company|startup|agency|business|org)|my (team|company|startup|agency|business|clients?))\b/i;

function firstMatch(rules: Rule[], text: string) {
  for (const rule of rules) {
    const match = rule.pattern.exec(text);
    if (match && (!rule.alsoNeeds || rule.alsoNeeds.test(text))) return match[0];
  }
  return undefined;
}

const BASE: Record<Exclude<Intent, "noise">, number> = {
  asking_recommendation: 80,
  competitor_complaint: 70,
  problem: 55,
  engaging: 25,
};

const LABEL: Record<Exclude<Intent, "noise">, string> = {
  asking_recommendation: "Asks for a recommendation",
  competitor_complaint: "Complains about a current tool",
  problem: "Describes a problem",
  engaging: "Mentions the topic",
};

/** Decide whether a post or comment shows buying intent, and how strongly. */
export function classify(text: string): Classification {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.replace(/https?:\/\/\S+/g, "").trim().length < 20) {
    return { intent: "noise", score: 0, reason: "Too short to judge" };
  }
  const promotion = firstMatch(PROMOTION, clean);
  if (promotion) return { intent: "noise", score: 0, reason: `Looks like promotion ("${truncate(promotion, 60)}")` };

  const found: [Exclude<Intent, "noise">, string | undefined][] = [
    ["asking_recommendation", firstMatch(RECOMMENDATION, clean)],
    ["competitor_complaint", firstMatch(COMPLAINT, clean)],
    ["problem", firstMatch(PROBLEM, clean)],
  ];
  const hit = found.find(([, phrase]) => phrase);
  const intent = hit ? hit[0] : "engaging";
  let score = BASE[intent];
  const extras: string[] = [];
  if (hit && clean.includes("?")) {
    score += 5;
    extras.push("asks a question");
  }
  if (hit && BUSINESS_VOICE.test(clean)) {
    score += 5;
    extras.push("speaks for a team or business");
  }
  // A second kind of intent in the same text makes it stronger.
  if (found.filter(([, phrase]) => phrase).length > 1) {
    score += 5;
    extras.push("more than one intent phrase");
  }
  const phrase = hit?.[1];
  const reason = `${LABEL[intent]}${phrase ? ` ("${truncate(phrase, 60)}")` : ""}${extras.length ? `; ${extras.join(", ")}` : ""}`;
  return { intent, score: Math.min(score, 100), reason };
}

/** Someone who liked or reposted an intent post: weaker than writing it. */
export function engagementScore(kind: "like" | "repost", postScore: number) {
  return Math.round(postScore * (kind === "repost" ? 0.55 : 0.5));
}

/** Score and wording for an intent the AI pass chose. */
export function scoreForIntent(intent: Exclude<Intent, "noise">) {
  return BASE[intent];
}

export function labelForIntent(intent: Exclude<Intent, "noise">) {
  return LABEL[intent];
}
