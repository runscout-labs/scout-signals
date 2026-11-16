import assert from "node:assert/strict";
import test from "node:test";
import { classify, engagementScore } from "../src/intent.ts";
import { decodeEntities, firstUrl, matchesKeyword, normalizeKeyword, stripHtml, truncate } from "../src/text.ts";

test("stripHtml turns API HTML into plain text", () => {
  assert.equal(stripHtml("<p>We need a CRM.</p><p>Any <i>ideas</i>?<br>Thanks &amp; regards</p>"), "We need a CRM.\nAny ideas?\nThanks & regards");
  assert.equal(stripHtml('it&#x27;s &quot;fine&quot; &lt;3 &#128512;'), 'it\'s "fine" <3 😀');
  assert.equal(stripHtml("<script>alert(1)</script>hello"), "hello");
  assert.equal(decodeEntities("&unknown; &#xZZ; &amp;"), "&unknown; &#xZZ; &");
});

test("keywords match whole words only, in any case", () => {
  assert.equal(matchesKeyword("Looking for a CRM today", "crm"), true);
  assert.equal(matchesKeyword("best CRM.", "CRM"), true);
  assert.equal(matchesKeyword("The scrmble was completely fine", "crm"), false, "inside another word");
  assert.equal(matchesKeyword("crms are everywhere", "crm"), false, "plural is another word");
  assert.equal(matchesKeyword("we use C++ a lot", "c++"), true, "regex characters are literal");
  assert.equal(matchesKeyword("anything", ""), false);
});

test("multi-word keywords match across spacing, hyphens and as a hashtag", () => {
  assert.equal(matchesKeyword("we want sales   automation soon", "Sales Automation"), true);
  assert.equal(matchesKeyword("sales-automation tools", "sales automation"), true);
  assert.equal(matchesKeyword("tips #SalesAutomation", "sales automation"), true);
  assert.equal(matchesKeyword("sales and automation", "sales automation"), false);
  assert.equal(matchesKeyword("#salesautomationpro", "sales automation"), false);
});

test("normalizeKeyword, firstUrl and truncate", () => {
  assert.equal(normalizeKeyword("  Sales   Automation "), "sales automation");
  assert.equal(firstUrl("Founder of Acme (https://acme.example/about). Hi!"), "https://acme.example/about");
  assert.equal(firstUrl("no links here"), undefined);
  assert.equal(firstUrl(null), undefined);
  assert.equal(truncate("abcdef", 4), "abc…");
  assert.equal(truncate("abc", 4), "abc");
});

const cases: [string, string][] = [
  ["Can anyone recommend a good CRM for a small agency?", "asking_recommendation"],
  ["Any good alternatives to Salesforce for a 10 person team?", "asking_recommendation"],
  ["Looking for a tool that syncs calendars across the whole company", "asking_recommendation"],
  ["What do you all use for invoicing these days in a small studio?", "asking_recommendation"],
  ["What's the best way to track leads without paying a fortune?", "asking_recommendation"],
  ["Is there a tool that can dedupe contacts automatically for us?", "asking_recommendation"],
  ["We are switching from HubSpot after the latest pricing change.", "competitor_complaint"],
  ["Honestly fed up with Pipedrive, it is too expensive for what it does.", "competitor_complaint"],
  ["Their app keeps crashing every time I export the contact list.", "competitor_complaint"],
  ["Struggling with keeping our contact data clean across three systems.", "problem"],
  ["How do you handle follow-ups when the team is remote and busy?", "problem"],
  ["Our CRM rollout went live on Tuesday and the office had cake.", "engaging"],
  ["A legal alternative to the patent laws we have today is to simply never publish.", "engaging"],
  ["I tried once but could not find a viable alternative to Illustrator for print work.", "asking_recommendation"],
  ["We just launched our new CRM, sign up free today!", "noise"],
  ["Show HN: a tiny CRM I wrote in a weekend for my own use", "noise"],
  ["Use code SAVE20 for 20% off our CRM this week only", "noise"],
  ["We're hiring a CRM administrator in Berlin, great benefits", "noise"],
  ["crm?", "noise"],
  ["https://example.com/a-very-long-link-with-nothing-else-at-all", "noise"],
];

for (const [text, expected] of cases) {
  test(`classify: "${text.slice(0, 50)}" is ${expected}`, () => {
    const result = classify(text);
    assert.equal(result.intent, expected, result.reason);
    assert.ok(result.reason.length > 0);
    if (expected === "noise") assert.equal(result.score, 0);
  });
}

test("stronger intent scores higher, and every score explains itself", () => {
  const asking = classify("Can anyone recommend a good CRM for a small agency?");
  const complaint = classify("Honestly fed up with Pipedrive, the reports are confusing.");
  const problem = classify("Struggling with keeping our contact data clean across systems.");
  const chatter = classify("Our CRM rollout went live on Tuesday and the office had cake.");
  assert.ok(asking.score > complaint.score && complaint.score > problem.score && problem.score > chatter.score);
  assert.ok(chatter.score < 40, "plain mentions stay below the default signal threshold");
  assert.match(asking.reason, /Asks for a recommendation \("/);
  assert.match(asking.reason, /asks a question/);

  const team = classify("We are looking for a tool to replace our spreadsheets, any alternatives to Airtable?");
  assert.match(team.reason, /speaks for a team or business/);
  assert.ok(team.score > classify("Looking for a tool to replace spreadsheets today, please help").score);
  assert.ok(team.score <= 100);
});

test("a like or repost is worth about half the post it was on", () => {
  assert.equal(engagementScore("like", 80), 40);
  assert.equal(engagementScore("repost", 80), 44);
  assert.ok(engagementScore("like", 55) < 40, "likes on weak posts do not qualify by default");
});
