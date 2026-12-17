import { active, due, localDay, subjects, type Knowledge, type Practice, type Review, type Subject } from "./domain";

export const RECALL_GAP_MS = 45_000;
const recallGapCards = 2;
const studyRoundPrefix = "study-round:";

export interface StudyRound {
  id: string;
  namespace: string;
  subject: Subject;
  keys: string[];
  recent: string[];
  // Misses among the last four answers, newest first, including the card
  // that just left the three-card spacing window.
  recentMisses?: string[];
  updated_at: string;
}

export const studyRoundKey = ({ namespace, subject }: Pick<StudyRound, "namespace" | "subject">) =>
  studyRoundPrefix + JSON.stringify([namespace, subject]);

export const studyRoundRange = () => IDBKeyRange.bound(studyRoundPrefix, studyRoundPrefix + "\uffff");

export const trackRecent = (key: string, recent: string[], keys: string[]) =>
  [key, ...recent.filter(other => other !== key && keys.includes(other))].slice(0, recallGapCards + 1);

export function trackMisses(key: string, rating: 1 | 3, recent: string[], misses: string[], keys: string[]) {
  const waiting = recent.filter(other => other !== key && misses.includes(other) && keys.includes(other));
  return rating === 1 ? [key, ...waiting] : waiting;
}

export function validStudyRound(input: unknown): input is StudyRound {
  const round = input as StudyRound;
  if (!round || typeof round.id !== "string" || !round.id || round.id.length > 128 ||
    typeof round.namespace !== "string" || !round.namespace || !subjects.some(s => s.id === round.subject) ||
    typeof round.updated_at !== "string" || !Number.isFinite(Date.parse(round.updated_at)) ||
    !Array.isArray(round.keys) || !round.keys.length || round.keys.length > 20000 ||
    !Array.isArray(round.recent) || round.recent.length > recallGapCards + 1) return false;
  const prefix = `${round.namespace}::${round.subject}::`;
  const keys = new Set(round.keys);
  if (round.recentMisses !== undefined && (!Array.isArray(round.recentMisses) ||
    round.recentMisses.length > recallGapCards + 2 || new Set(round.recentMisses).size !== round.recentMisses.length ||
    !round.recentMisses.every(key => keys.has(key)))) return false;
  return keys.size === round.keys.length && round.keys.every(key => typeof key === "string" && key.startsWith(prefix) && key.length > prefix.length) &&
    new Set(round.recent).size === round.recent.length && round.recent.every(key => keys.has(key));
}

export function advancePractice(previous: Practice | undefined, rating: 1 | 3, round: string, now: Date): Practice {
  // A miss never counts as completing a pass, even on repeated attempts.
  const pending = previous?.remaining || 2;
  const remaining = rating === 1 ? pending : previous?.remaining === 2 ? 1 : 0;
  return {
    day: localDay(now),
    remaining,
    ready_at: new Date(now.getTime() + (remaining ? RECALL_GAP_MS : 0)).toISOString(),
    round,
    ...(remaining === 2 && previous?.remaining === 2
      ? { first_pass_misses: (previous.first_pass_misses ?? 1) + 1 }
      : {}),
    ...(previous?.remaining === 1 && rating === 3 ? { second_pass: true as const } : {}),
  };
}

function practiceFor(card: Knowledge, review: Review | undefined, round: StudyRound | undefined) {
  if (card.learning_revision !== review?.revision) return;
  const practice = review.practice;
  if (practice?.round && practice.round === round?.id) return practice;
  // Older records did not have a round ID. Keep their pending repetitions.
  if (practice?.remaining && !practice.round) return practice;
}

export function studyPlan(items: Knowledge[], reviews: Review[], namespace: string, subject: Subject,
  round: StudyRound | undefined, now = new Date()) {
  const byCard = new Map(reviews.map(r => [r.key, r]));
  const entries = items.filter(k => active(k) && k.subject === subject && k.namespace === namespace)
    .map(card => ({ card, practice: practiceFor(card, byCard.get(card.key), round) }));
  const roundKeys = new Set(round?.keys);
  const roster = entries.filter(({ card }) => roundKeys.has(card.key));
  const continuing = roster.some(({ practice }) => practice?.remaining !== 0);
  const dueEntries = entries.filter(({ card }) => due(card, byCard.get(card.key), now));
  const batch = continuing ? [...roster, ...dueEntries.filter(({ card }) => !roundKeys.has(card.key))] : dueEntries;
  const states = batch.map(entry => ({ ...entry, practice: continuing ? entry.practice : practiceFor(entry.card, byCard.get(entry.card.key), undefined) }));
  const pending = states.filter(({ practice }) => practice?.remaining !== 0);
  const first = pending.filter(({ practice }) => practice?.remaining !== 1);
  const second = pending.filter(({ practice }) => practice?.remaining === 1);
  const phase = first.length ? 1 : 2;
  const pool = first.length ? first : second;
  const recent = continuing ? round?.recent ?? [] : [];
  const recentMisses = continuing ? round?.recentMisses ?? [] : [];
  const fresh = pool.filter(({ practice }) => !practice);
  const retries = pool.filter(({ practice }) => practice).map(entry => ({
    ...entry,
    gap: recent.indexOf(entry.card.key),
  }));
  const readyAt = ({ practice }: (typeof retries)[number]) => Date.parse(practice!.ready_at);
  const timeReady = (entry: (typeof retries)[number]) => readyAt(entry) <= now.getTime();
  const spaced = retries.filter(entry => entry.practice!.round ? entry.gap < 0 || entry.gap >= recallGapCards : timeReady(entry));
  const fallback = fresh.length || spaced.length ? [] : retries.filter(entry => entry.gap > 0 || timeReady(entry));
  const longestGap = Math.max(...fallback.map(entry => entry.gap));
  const availableFallback = fallback.filter(entry => entry.gap === longestGap);
  const eligible = new Set([...fresh, ...spaced, ...availableFallback].map(({ card }) => card.key));
  // A manually opened retry can use its own timer. Only the active pass is
  // in retries, so this cannot move a second-pass card ahead of the first.
  const rateable = new Set(eligible);
  for (const entry of retries) if (timeReady(entry)) rateable.add(entry.card.key);
  // A new miss must not wait behind the whole backlog (or the second pass).
  // Allow one extra intervening card, then always serve the oldest recent miss.
  const recentRetries = spaced.filter(entry => recentMisses.includes(entry.card.key));
  const atLimit = recentRetries.find(entry => entry.gap < 0);
  const insertFresh = fresh.length && recent.length > recallGapCards &&
    recent.every(key => recentMisses.includes(key));
  let preferred = spaced.length ? spaced : fresh.length ? fresh : availableFallback;
  if (atLimit) {
    preferred = [atLimit];
  } else if (insertFresh) {
    preferred = fresh;
  } else if (recentRetries.length) {
    preferred = recentRetries;
  } else if (phase === 1 && spaced.length) {
    const oldest = Math.min(...spaced.map(readyAt));
    preferred = spaced.filter(entry => readyAt(entry) === oldest);
  }
  const nextAt = preferred.length || !retries.length ? undefined : Math.min(...retries.map(readyAt));
  const progressEntries = continuing || !roster.length ? states : roster;
  const firstDone = progressEntries.filter(({ practice }) => practice?.remaining === 0 || practice?.remaining === 1).length;
  const secondDue = progressEntries.filter(({ practice }) => practice?.remaining === 1 || practice?.second_pass).length;
  const secondDone = progressEntries.filter(({ practice }) => practice?.second_pass).length;
  const total = progressEntries.length;
  const passes = total > 0 && firstDone === total ? (secondDue > 0 && secondDone === secondDue ? 2 : 1) : 0;
  return {
    continuing, phase, states, nextAt, recentMisses,
    pending: [...first, ...second].map(({ card }) => card),
    eligible, rateable,
    preferred: preferred.map(({ card }) => card),
    progress: { total, firstDone, secondDue, secondDone, passes },
  };
}

export function pickNext(plan: ReturnType<typeof studyPlan>, current?: string, random = Math.random) {
  const others = plan.preferred.filter(card => card.key !== current);
  const candidates = others.length ? others : plan.preferred;
  return candidates[Math.min(candidates.length - 1, Math.floor(Math.max(0, random()) * candidates.length))];
}
