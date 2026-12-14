import type { Card } from "ts-fsrs";
export const subjects = [
  { id: "politics", name: "政治", short: "政", en: "POLITICS", color: "rose" },
  {
    id: "english",
    name: "英语二",
    short: "英",
    en: "ENGLISH II",
    color: "blue",
  },
  {
    id: "math",
    name: "数学二",
    short: "数",
    en: "MATHEMATICS II",
    color: "amber",
  },
  {
    id: "environment",
    name: "838 环境学",
    short: "环",
    en: "ENVIRONMENT",
    color: "green",
  },
] as const;
export type Subject = (typeof subjects)[number]["id"];
export interface CardImage {
  id: string;
  path: string;
  hash: string;
}
export const IMAGE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const imageMime = (path: string) =>
  path.endsWith(".png") ? "image/png" :
  path.endsWith(".jpg") || path.endsWith(".jpeg") ? "image/jpeg" :
  path.endsWith(".webp") ? "image/webp" : undefined;

export function hasImageSignature(bytes: Uint8Array, mime: string) {
  if (mime === "image/png")
    return [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte);
  if (mime === "image/jpeg")
    return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  return mime === "image/webp" && bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP";
}
export interface Entry {
  schema_version: 1;
  subject: Subject;
  module_id: string;
  module_title: string;
  chapter: string;
  knowledge_id: string;
  title: string;
  reading_path: string;
  reading_hash: string;
  listening_path?: string;
  listening_hash?: string;
  audio_path?: string;
  audio_hash?: string;
  images?: CardImage[];
  content_hash: string;
  learning_revision: number;
  status: "active" | "archived" | "deleted";
  order: number;
  source_note?: string;
  source_node_id?: string;
  learning_state?: string;
}
export interface Manifest {
  schema_version: 1;
  revision: string;
  generated_at: string;
  items: Entry[];
}
export interface Knowledge extends Entry {
  key: string;
  namespace: string;
  reading: string;
}
export interface Review {
  key: string;
  card: Card;
  revision: number;
  updated_at: string;
  practice?: Practice;
}
export interface Practice {
  day: string;
  remaining: 0 | 1 | 2;
  ready_at: string;
  round?: string;
  second_pass?: true;
  first_pass_misses?: number;
}
export const MAX_REVIEW_DAYS = 5;
export const localDay = (now = new Date()) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
export function reviewDue(r: Review) {
  const last = new Date(r.card.last_review || r.updated_at).getTime();
  return new Date(Math.min(new Date(r.card.due).getTime(), last + MAX_REVIEW_DAYS * 86400000));
}
export interface ReviewEvent {
  id: string;
  key: string;
  rating: 1 | 3;
  at: string;
  revision: number;
  card: Card;
}
export interface Position {
  key: string;
  seconds: number;
  updated_at: string;
}
export interface Config {
  owner: string;
  repo: string;
  branch: string;
  manifest_path: string;
  rememberToken: boolean;
  checkOnOpen: boolean;
}
export const defaultConfig: Config = {
  owner: "",
  repo: "",
  branch: "main",
  manifest_path: "manifest.json",
  rememberToken: false,
  checkOnOpen: false,
};
export const namespaceOf = (c: Config) =>
  `${c.owner.toLowerCase()}/${c.repo.toLowerCase()}/${c.manifest_path}`;
export const keyOf = (ns: string, e: Pick<Entry, "subject" | "knowledge_id">) =>
  `${ns}::${e.subject}::${e.knowledge_id}`;
export const active = (k: Knowledge) => k.status === "active";
export const safePath = (p: unknown): p is string =>
  typeof p === "string" &&
  p.length > 0 &&
  p.length < 500 &&
  !p.startsWith("/") &&
  !/[\\?#:%\u0000-\u001f]/.test(p) &&
  p.split("/").every((s) => s !== "." && s !== ".." && s !== "");
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export function validateManifest(value: unknown): Manifest {
  const m = value as Manifest;
  if (
    !m ||
    m.schema_version !== 1 ||
    !hash(m.revision) ||
    !Array.isArray(m.items) ||
    m.items.length > 20000 ||
    !Number.isFinite(Date.parse(m.generated_at))
  )
    throw Error("资料索引格式不受支持");
  const ids = new Set<string>();
  for (const e of m.items) {
    if (
      !e ||
      e.schema_version !== 1 ||
      !subjects.some((s) => s.id === e.subject) ||
      !["module_id", "module_title", "chapter", "knowledge_id", "title"].every(
        (k) =>
          typeof e[k as keyof Entry] === "string" &&
          String(e[k as keyof Entry]).length > 0 &&
          String(e[k as keyof Entry]).length < 500,
      ) ||
      !safePath(e.reading_path) ||
      !hash(e.reading_hash) ||
      !hash(e.content_hash) ||
      !Number.isSafeInteger(e.learning_revision) ||
      e.learning_revision < 1 ||
      !Number.isFinite(e.order) ||
      !["active", "archived", "deleted"].includes(e.status)
    )
      throw Error("知识点格式无效");
    if (
      (e.audio_path && (!safePath(e.audio_path) || !hash(e.audio_hash))) ||
      (e.listening_path &&
        (!safePath(e.listening_path) || !hash(e.listening_hash)))
    )
      throw Error("附件格式无效");
    const entryName = `${e.subject}/${e.knowledge_id}`;
    if (e.images !== undefined) {
      if (!Array.isArray(e.images) || e.images.length > 6 ||
        e.images.some((image) => !image || typeof image.id !== "string" ||
          !IMAGE_ID.test(image.id) || !safePath(image.path) || !imageMime(image.path) || !hash(image.hash)) ||
        new Set(e.images.map((image) => image.id)).size !== e.images.length)
        throw Error(`${entryName}：图片附件格式无效`);
    }
    if (
      e.source_node_id !== undefined &&
      (typeof e.source_node_id !== "string" ||
        !e.source_node_id ||
        e.source_node_id.length >= 200 ||
        (e.knowledge_id !== e.source_node_id &&
          (!e.knowledge_id.startsWith(e.source_node_id + "-K") ||
            !/^\d{2,}$/.test(
              e.knowledge_id.slice(e.source_node_id.length + 2),
            ))))
    )
      throw Error(
        `${entryName}：来源节点 source_node_id 无效，须等于本卡 ID 或其 -K01 形式的父节点`,
      );
    if (
      e.learning_state !== undefined &&
      (typeof e.learning_state !== "string" ||
        !e.learning_state ||
        e.learning_state.length > 160)
    )
      throw Error(
        `${entryName}：learning_state 长度为 ${typeof e.learning_state === "string" ? e.learning_state.length : "非文本"}，须为1—160个UTF-16单位；详细说明请放入source_note`,
      );
    const id = e.subject + "::" + e.knowledge_id;
    if (ids.has(id))
      throw Error(`${entryName}：资料存在重复知识点 ID（科目内唯一）`);
    ids.add(id);
  }
  return m;
}
export async function sha256(data: string | ArrayBuffer) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        typeof data === "string" ? new TextEncoder().encode(data) : data,
      ),
    ),
  )
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
export function due(k: Knowledge, r: Review | undefined, now = new Date()) {
  if (!r || r.revision !== k.learning_revision) return true;
  if (r.practice?.remaining) return true;
  if (r.practice?.day === localDay(now)) return false;
  return reviewDue(r) <= now;
}
export function dueQueue(
  items: Knowledge[],
  reviews: Review[],
  now = new Date(),
) {
  const map = new Map(reviews.map((r) => [r.key, r]));
  return items
    .filter((k) => active(k) && due(k, map.get(k.key), now))
    .sort((a, b) => {
      const x = map.get(a.key),
        y = map.get(b.key);
      return (
        (x ? new Date(x.card.due).getTime() : Infinity) -
          (y ? new Date(y.card.due).getTime() : Infinity) || a.order - b.order
      );
    });
}
