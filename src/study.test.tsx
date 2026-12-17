import { beforeEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createEmptyCard } from "ts-fsrs";
import { MaskedMarkdown } from "./MaskedMarkdown";
import { RecallActions } from "./RecallActions";
import { rate, schedule } from "./review";
import { advancePractice, pickNext, studyPlan, studyRoundKey } from "./study";
import { due, keyOf, reviewDue, type Knowledge, type Review } from "./domain";
import { commitContent, database, snapshot } from "./db";
import { exportBackup, restoreBackup } from "./backup";
const now = new Date("2026-11-18T08:00:00Z");
const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);
const card = (id: string, subject: Knowledge["subject"] = "politics", namespace = "demo"): Knowledge => ({
  schema_version: 1, subject, module_id: "POL-1", module_title: "模块", chapter: "章节",
  knowledge_id: id, title: id, reading_path: "assets/a.md", reading_hash: "a".repeat(64), content_hash: "b".repeat(64),
  learning_revision: 1, status: "active", order: 1, namespace, key: keyOf(namespace, { subject, knowledge_id: id }), reading: "定义：{{答案}}",
});
beforeEach(async () => { const db = await database(); for (const name of db.objectStoreNames) await db.clear(name); });
const planAt = async (seconds: number, subject: Knowledge["subject"] = "politics", namespace = "demo") => {
  const { items, reviews, rounds } = await snapshot();
  return studyPlan(items, reviews, namespace, subject, rounds.find(round => round.subject === subject && round.namespace === namespace), later(seconds));
};
describe("subject passes and FSRS", () => {
  it("uses a time fallback for a subject containing only one card", async () => {
    const k = card("A"), db = await database();
    await commitContent(k.namespace, [k]);
    await rate(k, 1, "miss", now);
    let r = (await db.get("reviews", k.key))!;
    expect(r.practice?.remaining).toBe(2);
    expect(due(k, r, now)).toBe(true);
    expect(pickNext(await planAt(44))).toBeUndefined();
    expect(await rate(k, 3, "too-early", later(44))).toBe(false);
    await rate(k, 3, "first", later(45));
    r = (await db.get("reviews", k.key))!;
    expect(r.practice?.remaining).toBe(1);
    expect((await planAt(45)).progress.passes).toBe(1);
    expect(pickNext(await planAt(89))).toBeUndefined();
    await rate(k, 3, "second", later(90));
    r = (await db.get("reviews", k.key))!;
    expect(r.practice?.remaining).toBe(0);
    expect((await planAt(90)).progress.passes).toBe(2);
    expect(due(k, r, later(91))).toBe(false);
    expect(r.card.due.getTime()).toBeGreaterThanOrEqual(later(90).getTime() + 86400000);
    expect(await db.getAll("events")).toHaveLength(3);
  });
  it("advances only on a confirmed Good in either pass", () => {
    const wrong = advancePractice(undefined, 1, "batch", now);
    const retry = advancePractice(wrong, 1, "batch", later(45));
    expect(retry).toMatchObject({ remaining: 2, first_pass_misses: 2 });
    const first = advancePractice(retry, 3, "batch", later(90));
    expect(first.remaining).toBe(1);
    expect(first.first_pass_misses).toBeUndefined();
    const missedAgain = advancePractice(first, 1, "batch", later(135));
    expect(missedAgain.remaining).toBe(1);
    expect(advancePractice(missedAgain, 3, "batch", later(180))).toMatchObject({ remaining: 0, second_pass: true });
  });
  it("unfinished cards survive midnight, completed cards return by their due date", () => {
    const k = card("A");
    const practice = advancePractice(undefined, 1, "batch", now);
    const r: Review = { ...schedule(undefined, k, 1, now), practice };
    expect(due(k, r, later(86400))).toBe(true);
    expect(advancePractice(practice, 3, "batch", later(86400)).remaining).toBe(1);
  });
  it("caps mature schedules at five days and makes old multiweek dates eligible without deleting evidence", () => {
    const k = card("A");
    const r: Review = { key: k.key, revision: 1, updated_at: now.toISOString(), card: { ...createEmptyCard(now), due: later(20 * 86400), last_review: now, state: 2, stability: 200, difficulty: 3, reps: 100 } };
    expect(reviewDue(r)).toEqual(later(5 * 86400));
    expect(due(k, r, later(5 * 86400))).toBe(true);
    expect(r.card.due).toEqual(later(20 * 86400));
    const next = schedule(r, k, 3, later(5 * 86400));
    expect(next.card.scheduled_days).toBeLessThanOrEqual(5);
  });
  it("randomizes within subject and repository and leaves out archived cards", () => {
    const a = card("A"), b = card("B"), c = card("C");
    const list = [a, b, c, card("ENV", "environment"), card("other", "politics", "private"), { ...card("archived"), status: "archived" as const }];
    const plan = studyPlan(list, [], "demo", "politics", undefined, now);
    expect(plan.pending).toEqual([a, b, c]);
    expect(pickNext(plan, a.key, () => 0)?.key).toBe(b.key);
    expect(pickNext(plan, a.key, () => .99)?.key).toBe(c.key);
  });
  it("spaces a failed card by two other cards, parks it, and resumes each subject independently", async () => {
    const [a, b, c, d, e] = ["A", "B", "C", "D", "E"].map(id => card(id));
    const env = card("ENV", "environment");
    await commitContent("demo", [a, b, c, d, e, env]);
    expect(await rate(a, 1, "a-fail", now)).toBe(true);
    expect(await rate(env, 3, "env-pass", later(4))).toBe(true);
    expect(await rate(b, 3, "b-pass", later(8))).toBe(true);
    expect(await rate(a, 3, "too-soon", later(44))).toBe(false);
    expect((await planAt(50)).eligible.has(a.key)).toBe(false);
    expect(await rate(c, 3, "c-pass", later(51))).toBe(true);
    expect(pickNext(await planAt(51))?.key).toBe(a.key);
    expect(await rate(a, 3, "a-reappear", later(52))).toBe(true);
    expect((await planAt(52)).progress).toMatchObject({ firstDone: 3, secondDue: 1, secondDone: 0, passes: 0 });
    expect((await planAt(52, "environment")).progress).toMatchObject({ passes: 1, firstDone: 1 });
    expect(await rate(d, 3, "d-pass", later(55))).toBe(true);
    expect(await rate(a, 3, "still-first-pass", later(101))).toBe(false);
    expect(await rate(e, 3, "e-pass", later(102))).toBe(true);
    const passTwo = await planAt(102);
    expect(passTwo.progress).toMatchObject({ firstDone: 5, passes: 1 });
    expect(pickNext(passTwo)?.key).toBe(a.key);
    expect(await rate(a, 3, "a-pass-two", later(103))).toBe(true);
    expect((await planAt(103)).progress).toMatchObject({ secondDone: 1, passes: 2 });
  });
  it("unlocks a manually opened first-pass miss at its own deadline without changing automatic spacing", async () => {
    const [a,b,c,d] = [..."ABCD"].map(id => card(id, "english"));
    await commitContent("demo", [a,b,c,d]);
    await rate(a, 1, "a-miss", now);
    await rate(b, 1, "b-miss", later(10));
    expect(await rate(a, 3, "too-early", later(44))).toBe(false);
    const plan = await planAt(45, "english");
    expect(plan.progress.firstDone).toBe(0);
    expect(plan.eligible.has(a.key)).toBe(false);
    expect(plan.preferred).toEqual([c,d]);
    expect(await rate(a, 3, "a-first", later(45))).toBe(true);
    expect(await rate(b, 1, "b-early", later(46))).toBe(false);
    expect(await rate(b, 1, "b-again", later(55))).toBe(true);
    expect(await rate(b, 3, "b-early-again", later(99))).toBe(false);
    expect(await rate(b, 3, "b-first", later(100))).toBe(true);
    expect(await rate(a, 3, "no-early-second", later(150))).toBe(false);
    expect((await planAt(150, "english")).progress).toMatchObject({firstDone:2,secondDue:2,secondDone:0});
  });
  it("accepts a manual retry after leaving the subject idle, with no intervening cards", async () => {
    const [a,b,c] = [..."ABC"].map(id => card(id, "english"));
    await commitContent("demo", [a,b,c]);
    await rate(a, 1, "miss", now);
    const resumed = await planAt(780, "english");
    expect(resumed.preferred).toEqual([b,c]);
    expect(await rate(a, 3, "manual", later(780))).toBe(true);
    expect((await planAt(781, "english")).progress.firstDone).toBe(1);
    expect((await snapshot()).reviews[0].practice?.remaining).toBe(1);
  });
  it("repeats misses in pass one across a backup restore without resetting other progress", async () => {
    const [a, b, c, d, e, f, g] = [..."ABCDEFG"].map(id => card(id));
    await commitContent("demo", [a, b, c, d, e, f, g]);
    await rate(a, 1, "miss", now);
    await rate(b, 3, "b", later(4));
    await rate(c, 3, "c", later(8));
    expect(pickNext(await planAt(8))?.key).toBe(a.key);
    expect(await rate(a, 1, "miss-again", later(12))).toBe(true);
    const backup = JSON.parse(JSON.stringify(await exportBackup()));
    const db = await database();
    await db.clear("settings");
    await db.clear("reviews");
    await restoreBackup(backup);
    const resumed = await planAt(13);
    expect(resumed.progress).toMatchObject({ firstDone: 2, secondDue: 0, total: 7 });
    expect(resumed.eligible.has(a.key)).toBe(false);
    expect((await db.get("reviews", a.key))?.practice?.first_pass_misses).toBe(2);
    await rate(d, 3, "d", later(16));
    expect((await planAt(16)).eligible.has(a.key)).toBe(false);
    await rate(e, 3, "e", later(20));
    expect(pickNext(await planAt(20))?.key).toBe(a.key);
    await rate(a, 3, "a-confirmed", later(24));
    expect((await planAt(24)).progress).toMatchObject({ firstDone: 5, secondDue: 1 });
    expect((await planAt(90)).eligible.has(a.key)).toBe(false);
    await rate(f, 3, "f", later(94));
    await rate(g, 3, "g", later(98));
    expect(pickNext(await planAt(98))?.key).toBe(a.key);
    expect(await rate(a, 3, "a-second", later(102))).toBe(true);
    expect((await planAt(102)).progress.passes).toBe(2);
  });
  it("keeps unseen cards moving when three cards are repeatedly missed", async () => {
    const [a, b, c, d] = [..."ABCD"].map(id => card(id));
    await commitContent("demo", [a, b, c, d]);
    await rate(a, 1, "a", now);
    await rate(b, 1, "b", later(4));
    await rate(c, 1, "c", later(8));
    expect(pickNext(await planAt(8))?.key).toBe(d.key);
    await rate(d, 3, "d", later(12));
    expect((await planAt(12)).preferred.map(k => k.key)).toContain(a.key);
  });
  it("never keeps inserting unseen cards when every answer is Again", async () => {
    const cards = [..."ABCDEFGHIJKL"].map(id => card(id));
    await commitContent("demo", cards);
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      const plan = await planAt(i * 4);
      const next = pickNext(plan, undefined, () => 0)!;
      seen.push(next.title);
      expect(await rate(next, 1, "miss-" + i, later(i * 4))).toBe(true);
    }
    expect(seen.join("")).toBe("ABCDABCDABCD");
    expect((await planAt(48)).progress.firstDone).toBe(0);
  });
  it("drains an existing backlog oldest first even when the random draw favors newer misses", async () => {
    const cards = [..."ABCDEFGH"].map(id => card(id));
    await commitContent("demo", cards);
    // An older client left multiple first-pass cards waiting.
    for (const [i, item] of cards.slice(0, 6).entries()) {
      expect(await rate(item, 1, "manual-" + i, later(4 * i))).toBe(true);
    }
    const [previous] = (await snapshot()).rounds;
    delete previous.recentMisses;
    await (await database()).put("settings", previous, studyRoundKey(previous));
    for (const [i, item] of cards.slice(0, 4).entries()) {
      const plan = await planAt(30 + i * 4);
      expect(pickNext(plan, undefined, () => .999)?.key).toBe(item.key);
      expect(await rate(item, 3, "good-" + i, later(30 + i * 4))).toBe(true);
    }
    expect((await planAt(48)).progress).toMatchObject({ firstDone: 4, secondDue: 4 });
  });
  it("honors the three-card limit when multiple recent misses compete with an older backlog", async () => {
    const cards = [..."ABCDEFGH"].map(id => card(id));
    await commitContent("demo", cards);
    for (const [i, item] of cards.entries()) {
      await rate(item, 1, "manual-" + i, later(4 * i));
    }
    const [a, b, c] = cards;
    await rate(a, 1, "again", later(40));
    await rate(b, 3, "b-good", later(44));
    await rate(c, 3, "c-good", later(48));
    const next = pickNext(await planAt(48), undefined, () => .999)!;
    expect(next.title).toBe("H");
    expect(await rate(next, 3, "h-good", later(52))).toBe(true);
    expect(pickNext(await planAt(52), undefined, () => .999)?.key).toBe(a.key);
  });
  it("also returns a second-pass miss before exhausting the rest of that pass", async () => {
    const cards = [..."ABCDEFGH"].map(id => card(id));
    await commitContent("demo", cards);
    for (const [i, item] of cards.entries()) await rate(item, 1, "miss-" + i, later(i * 4));
    for (const [i, item] of cards.entries()) await rate(item, 3, "first-" + i, later(40 + i * 4));
    expect((await planAt(70)).phase).toBe(2);
    const [a, b, c] = cards;
    await rate(a, 1, "a-second", later(80));
    await rate(b, 3, "b-second", later(84));
    await rate(c, 3, "c-second", later(88));
    expect(pickNext(await planAt(88), undefined, () => .999)?.key).toBe(a.key);
  });
  it("does not start a legacy second-pass card ahead of unseen cards", () => {
    const a = card("A"), b = card("B");
    const legacy: Review = { ...schedule(undefined, a, 3, now), practice: {
      day: "2026-11-18", remaining: 1, ready_at: now.toISOString(),
    } };
    const plan = studyPlan([a, b], [legacy], "demo", "politics", undefined, later(60));
    expect(plan.eligible.has(a.key)).toBe(false);
    expect(pickNext(plan)?.key).toBe(b.key);
    expect(plan.progress.firstDone).toBe(1);
  });
  it("restores the round position and keeps a completed card parked across midnight", async () => {
    const [a, b, c, d] = ["A", "B", "C", "D"].map(id => card(id));
    await commitContent("demo", [a, b, c, d]);
    await rate(a, 1, "a-miss", now);
    await rate(b, 3, "b-correct", later(5));
    await rate(c, 3, "c-correct", later(10));
    await rate(a, 3, "a-first-pass", later(12));
    const backup = JSON.parse(JSON.stringify(await exportBackup()));
    const db = await database();
    await db.clear("settings");
    await db.clear("reviews");
    await restoreBackup(backup);
    const recovered = await planAt(86420);
    expect(recovered.progress).toMatchObject({ passes: 0, firstDone: 3, secondDue: 1 });
    expect(recovered.eligible.has(a.key)).toBe(false);
    expect(pickNext(recovered)?.key).toBe(d.key);
    backup.study_rounds[0].recent = [card("OTHER", "environment").key];
    await expect(restoreBackup(backup)).rejects.toThrow("复习遍数");
  });
  it("backs up and restores pending reinforcement, and rejects malformed progress before writing", async () => {
    const k = card("A"), db = await database();
    await rate(k, 1, "pending", now);
    const backup = JSON.parse(JSON.stringify(await exportBackup()));
    await db.clear("reviews");
    await restoreBackup(backup);
    expect((await db.get("reviews", k.key))?.practice?.remaining).toBe(2);
    backup.reviews[0].practice.remaining = 99;
    await expect(restoreBackup(backup)).rejects.toThrow("复习记录");
    expect((await db.get("reviews", k.key))?.practice?.remaining).toBe(2);
  });
  it("substantive revisions start fresh and duplicate taps cannot count as two recalls", async () => {
    const k = card("A"), db = await database();
    await rate(k, 1, "wrong", now);
    await Promise.all([rate(k, 3, "same", later(45)), rate(k, 3, "same", later(45))]);
    expect((await db.get("reviews", k.key))?.practice?.remaining).toBe(1);
    await rate({ ...k, learning_revision: 2 }, 3, "revision", later(48));
    expect((await db.get("reviews", k.key))?.practice?.remaining).toBe(0);
    expect(await db.getAll("events")).toHaveLength(3);
  });
});
describe("opt-in recall rendering", () => {
  const render = (content: string, revealed = false) => renderToStaticMarkup(<MaskedMarkdown content={content} revealed={revealed} />);
  it("keeps the term visible while concealing only annotated answers; revealing removes masking", () => {
    const html = render("**A**：{{这是**规范定义**，以及 $x^2$。}}");
    expect(html).toContain("<strong>A</strong>");
    expect(html).toContain('class="recall-mask concealed"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="katex"');
    expect(html).toContain("style="); // preserve KaTeX layout attributes
    expect(render("A：{{定义}}", true)).not.toContain("concealed");
  });
  it("supports multiple spans, tables and lists without requiring a new content schema", () => {
    const html = render("- 定义：{{甲}}；条件：{{乙}}\n\n|名词|内容|\n|---|---|\n|A|{{丙}}|");
    expect(html.match(/recall-mask concealed/g)).toHaveLength(3);
    expect(html).toContain("<table>");
  });
  it("conceals explicitly marked display formulas and preserves KaTeX on reveal", () => {
    for (const formula of ["$x^2=4$", "$\nx^2=4\n$"]) {
      const content = "公式：\n\n{{\n\n" + formula + "\n\n}}\n\n后续线索";
      const html = render(content);
      expect(html).toContain('class="recall-block concealed"');
      expect(html).toContain('aria-label="公式已遮住"');
      expect(html).toContain('aria-hidden="true"');
      expect(html).toContain('class="katex"');
      expect(html).toContain("后续线索");
      const revealed = render(content, true);
      expect(revealed).toContain('class="recall-block"');
      expect(revealed).not.toContain("recall-block concealed");
      expect(revealed).toContain('class="katex"');
    }
  });
  it("does not conceal unmarked, nested or malformed formula blocks", () => {
    for (const content of [
      "$x^2$", "{{\n\n$x^2$", "{{\n\n普通段落\n\n}}",
      "{{\n\n{{\n\n$x^2$\n\n}}\n\n}}",
      "{{\n\n$x^2$\n\n普通段落\n\n}}",
      "```\n{{\n\n$x^2$\n\n}}\n```",
    ]) expect(render(content)).not.toContain("recall-block concealed");
  });
  it("can conceal multiple separately annotated formula blocks", () => {
    const html = render("{{\n\n$x^2$\n\n}}\n\n线索\n\n{{\n\n$y^2$\n\n}}");
    expect(html.match(/recall-block concealed/g)).toHaveLength(2);
    expect(html).toContain("线索");
  });
  it("leaves unmarked content and invalid/nested/cross-paragraph markers visible", () => {
    for (const text of ["A：定义", "A：{{未闭合", "A：{{嵌套{{内容}}}}", "A：{{甲\n\n乙}}"])
      expect(render(text)).not.toContain("concealed");
  });
  it("does not treat code or LaTeX braces as mask instructions or render raw HTML", () => {
    const html = render("`{{代码}}`\n\n$x^{{2}}$\n\n<script>alert(1)</script>");
    expect(html).not.toContain("concealed");
    expect(html).not.toContain("<script>");
  });
  it.each([ ["hidden", ["不记得", "记得"]], ["remembered", ["记错了", "下一张"]], ["forgotten", ["下一张"]] ] as const)("%s has only the intended action buttons", (phase, labels) => {
    const html = renderToStaticMarkup(<RecallActions phase={phase} busy={false} blocked={false} hint="先回想，再揭示" onRemember={() => {}} onForget={() => {}} onNext={() => {}} />);
    expect(html.match(/<button/g)).toHaveLength(labels.length);
    labels.forEach(label => expect(html).toContain(label));
  });
});
