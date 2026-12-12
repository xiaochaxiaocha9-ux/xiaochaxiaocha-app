import { active, type Knowledge, type Review, type Subject } from "./domain";

export interface Branch {
  id: string;
  name: string;
  color: number;
  cards: Knowledge[];
  children: Branch[];
  done: number;
  leaf?: Knowledge;
}

// A first miss needs a retry. Remaining=1 already crossed the first pass.
// Use the current revision only. A new round's first miss may follow an earlier pass.
export function passedOnce(card: Knowledge, r?: Review) {
  if (!r || card.key !== r.key || card.learning_revision !== r.revision) return false;
  if (!r.practice) return r.card.reps > 0 && r.card.reps > r.card.lapses && r.card.state !== 1;
  return r.practice.remaining !== 2 || r.card.reps > 1;
}

export function makeTree(items: Knowledge[], reviews: Review[], namespace: string, subject: Subject, title: string) {
  const byKey = new Map(reviews.map(r => [r.key, r]));
  const index = new Map<string, Branch>();
  const parent = new Map<string, Branch>();
  const colors = new Map<string, number>();
  function add(id: string, name: string, color: number, up?: Branch): Branch {
    const found = index.get(id);
    if (found) return found;
    const node: Branch = {id, name, color, cards: [], children: [], done: 0};
    index.set(id, node);
    if (up) {
      up.children.push(node);
      parent.set(id, up);
    }
    return node;
  }
  const root = add("", title, 0);
  const cards = items.filter(k => active(k) && k.namespace === namespace && k.subject === subject)
    .sort((a,b) => a.module_id.localeCompare(b.module_id, "en", {numeric:true}) ||
      a.order - b.order || a.knowledge_id.localeCompare(b.knowledge_id, "en", {numeric:true}));
  for (const k of cards) {
    const group = k.module_id.split(".")[0];
    if (!colors.has(group)) colors.set(group, colors.size % 7);
    const color = colors.get(group)!;
    const mod = add(JSON.stringify([k.module_id]), k.module_title, color, root);
    const ch = add(JSON.stringify([k.module_id, k.source_node_id || k.chapter]), k.chapter, color, mod);
    const tip = add(k.key, k.title, color, ch);
    tip.leaf = k;
    const done = Number(passedOnce(k, byKey.get(k.key)));
    for (const node of [root,mod,ch,tip]) {
      node.cards.push(k);
      node.done += done;
    }
  }
  return { root, index, parent };
}

export type Tree = ReturnType<typeof makeTree>;

export function ancestors(tree: Tree, branch: Branch) {
  const path = [branch];
  while (tree.parent.has(path[0].id)) path.unshift(tree.parent.get(path[0].id)!);
  return path;
}

export function findCards(tree: Tree, query: string, pending: boolean) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return tree.root.cards.filter(k => {
    if (pending && tree.index.get(k.key)?.done) return false;
    const haystack = [k.knowledge_id,k.source_node_id,k.module_id,k.module_title,k.chapter,k.title,k.reading].join(" ").toLowerCase();
    return words.every(w => haystack.includes(w));
  }).sort((a,b) => Number(b.title.toLowerCase().includes(words[0])) - Number(a.title.toLowerCase().includes(words[0])));
}

// Match actual repeated terms across chapters locally. Never send card text to a search service.
export function connections(tree: Tree, card: Knowledge) {
  const terms = new Set<string>();
  const clean = (s: string) => s.replace(/口径|换算|分母|边界|直接|不同|是否|正确|错误|单位|含义|组成|条件下|原理|区别|分类|作用|方法|条件|控制|特点|主要|技术|基本|处理|比较|计算|指标|定义|概念|影响|因素|过程|保护|关系|选择|三个|及其|两种|环境|污染物|使用|范围|判别|意义|辨析|要求|类型|常见|原因|措施|公式|适用|[和与及的、]/g," ");
  const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh",{granularity:"word"}) : null;
  for (const s of clean(card.title).match(/[\u4e00-\u9fff]{2,}|[A-Za-z][A-Za-z₀-₉0-9]{1,}/g) || []) {
    if (/^[a-z]/i.test(s)) terms.add(s);
    else {
      terms.add(s);
      if (!segmenter) continue;
      const tokens = Array.from(segmenter.segment(s), part=>part.segment);
      for (let i=0; i<tokens.length; i++) {
        let word = "";
        for (let j=i; j<tokens.length; j++) {
          word += tokens[j];
          if (word.length > 9) break;
          if (word.length>=2 && (word.length>=3 || i===j)) terms.add(word);
        }
      }
    }
  }
  // A card may use a concept as a prerequisite without naming it in its own title.
  const bodyTerms = new Set<string>();
  for (const k of tree.root.cards) {
    if (tree.parent.get(k.key) === tree.parent.get(card.key)) continue;
    for (const term of clean(k.title).match(/[\u4e00-\u9fff]{3,}|[A-Z]{2,}[₀-₉0-9]*/g) || []) {
      if (!terms.has(term) && card.reading.includes(term)) bodyTerms.add(term);
    }
  }
  const scored = new Map<string, {card: Knowledge; term: string; score: number}>();
  for (const term of [...terms,...bodyTerms]) {
    const matches = tree.root.cards.filter(k => tree.parent.get(k.key) !== tree.parent.get(card.key)
      && (k.title.includes(term) || (!bodyTerms.has(term) && k.reading.includes(term))));
    if (matches.length>40 && term.length<3) continue;
    for (const k of matches) {
      if (matches.length>40 && !k.title.includes(term)) continue;
      const score = term.length - Number(bodyTerms.has(term)) + (k.title.includes(term) ? 2 : 0) - Math.log10(matches.length);
      if ((scored.get(k.key)?.score ?? 0) < score) scored.set(k.key, {card:k,term,score});
    }
  }
  const seen = new Set<Branch>();
  return [...scored.values()].sort((a,b) => b.score-a.score).filter(({card}) => {
    const chapter = tree.parent.get(card.key)!;
    if (seen.has(chapter)) return false;
    seen.add(chapter);
    return true;
  }).slice(0,3);
}
