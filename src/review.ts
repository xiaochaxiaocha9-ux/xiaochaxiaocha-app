import { createEmptyCard, fsrs, Rating, type Card } from "ts-fsrs";
import { database } from "./db";
import { MAX_REVIEW_DAYS, type Knowledge, type Review } from "./domain";
import { advancePractice, studyPlan, studyRoundKey, trackMisses, trackRecent, type StudyRound } from "./study";
const scheduler = fsrs({ request_retention: 0.95, maximum_interval: MAX_REVIEW_DAYS, enable_fuzz: false });
export const reviveCard = (c: Card): Card => ({
  ...c,
  due: new Date(c.due),
  last_review: c.last_review ? new Date(c.last_review) : undefined,
});
export function schedule(
  previous: Review | undefined,
  k: Knowledge,
  rating: 1 | 3,
  now = new Date(),
): Review {
  const card =
    previous?.revision === k.learning_revision
      ? reviveCard(previous.card)
      : createEmptyCard(now);
  const next = scheduler.next(
    card,
    now,
    rating === 1 ? Rating.Again : Rating.Good,
  );
  // FSRS may enforce an interval progression floor on mature imported cards.
  // Apply our exam-preparation horizon explicitly as well as via its parameter.
  next.card.due = new Date(Math.min(next.card.due.getTime(), now.getTime() + MAX_REVIEW_DAYS * 86400000));
  next.card.scheduled_days = Math.min(next.card.scheduled_days, MAX_REVIEW_DAYS);
  return {
    key: k.key,
    card: next.card,
    revision: k.learning_revision,
    updated_at: now.toISOString(),
  };
}
export async function rate(
  k: Knowledge,
  rating: 1 | 3,
  operationId: string,
  now = new Date(),
) {
  const db = await database(),
    tx = db.transaction(["knowledge", "reviews", "events", "settings"], "readwrite");
  if (await tx.objectStore("events").get(operationId)) {
    await tx.done;
    return false;
  }
  const previous = await tx.objectStore("reviews").get(k.key);
  if (previous && now.getTime() - Date.parse(previous.updated_at) < 2500) {
    await tx.done;
    return false;
  }
  const scope = `${k.namespace}::${k.subject}::`;
  const range = IDBKeyRange.bound(scope, scope + "\uffff");
  const storageKey = studyRoundKey(k);
  const [items, reviews, stored] = await Promise.all([
    tx.objectStore("knowledge").getAll(range), tx.objectStore("reviews").getAll(range),
    tx.objectStore("settings").get(storageKey),
  ]);
  const round = stored as StudyRound | undefined;
  const current = items.find(item => item.key === k.key);
  if (current && (current.learning_revision !== k.learning_revision || current.status !== "active")) {
    await tx.done;
    return false;
  }
  if (!current) items.push(k);
  const plan = studyPlan(items, reviews, k.namespace, k.subject, round, now);
  if (!plan.rateable.has(k.key)) {
    await tx.done;
    return false;
  }
  const batch = plan.continuing ? round! : undefined;
  const roundId = batch?.id ?? operationId;
  const priorPractice = plan.states.find(({ card }) => card.key === k.key)?.practice;
  const next = schedule(previous, k, rating, now);
  next.practice = advancePractice(priorPractice, rating, roundId, now);
  // Same-day reinforcement and long-term scheduling have distinct responsibilities.
  next.card.due = next.practice.remaining
    ? new Date(next.practice.ready_at)
    : new Date(Math.min(now.getTime() + MAX_REVIEW_DAYS * 86400000,
      Math.max(now.getTime() + 86400000, next.card.due.getTime())));
  next.card.scheduled_days = Math.floor((next.card.due.getTime() - now.getTime()) / 86400000);
  await tx.objectStore("reviews").put(next);
  const keys = plan.states.map(({ card }) => card.key);
  await tx.objectStore("settings").put({
    id: roundId, namespace: k.namespace, subject: k.subject,
    keys,
    recent: trackRecent(k.key, batch?.recent ?? [], keys),
    recentMisses: trackMisses(k.key, rating, batch?.recent ?? [], plan.recentMisses, keys),
    updated_at: now.toISOString(),
  } satisfies StudyRound, storageKey);
  await tx
    .objectStore("events")
    .put({
      id: operationId,
      key: k.key,
      rating,
      at: now.toISOString(),
      revision: k.learning_revision,
      card: next.card,
    });
  await tx.done;
  return true;
}
