import { expect, it } from "vitest";
import { keyOf, type Knowledge } from "./domain";
import { schedule } from "./review";
import { advancePractice } from "./study";
import { ancestors, connections, findCards, makeTree, passedOnce } from "./mapTree";

const make = (id:string, module="1.1", chapter="节", namespace="test"):Knowledge=>({
  subject:"math", namespace, key:keyOf(namespace,{subject:"math",knowledge_id:id}),
  knowledge_id:id, schema_version:1, status:"active", order:1, title:"函数与区间",
  module_id:module, module_title:"同名", chapter, reading:"连续函数",
  reading_path:"a", reading_hash:"a", content_hash:"a", learning_revision:1,
});
it("keeps each active scoped key once, including legacy cards and identical chapter names",()=>{
  const rows=[make("a"),make("b","1.2"),{...make("c"),source_node_id:"3"},make("d","1.1","节","other"),
    {...make("e"),status:"archived" as const},{...make("f"),status:"deleted" as const},{...make("g"),subject:"english" as const}];
  const tree=makeTree(rows,[],"test","math","学科");
  expect(tree.root.cards).toHaveLength(3);
  expect(tree.root.children).toHaveLength(2);
  expect(tree.root.children.flatMap(m=>m.children.flatMap(c=>c.children.map(n=>n.leaf!.key))).sort())
    .toEqual(rows.slice(0,3).map(x=>x.key));
  expect(ancestors(tree,tree.index.get(rows[0].key)!)).toHaveLength(4);
});
it("uses first pass, not views, a single miss, a different key or an old revision",()=>{
  const c=make("x"),now=new Date();
  const afterMiss={...schedule(undefined,c,1),practice:advancePractice(undefined,1,"a",now)};
  const retry={...schedule(afterMiss,c,1),practice:advancePractice(afterMiss.practice,1,"a",now)};
  const firstGood={...schedule(undefined,c,3),practice:advancePractice(undefined,3,"a",now)};
  expect(passedOnce(c)).toBe(false);
  expect(passedOnce(c,afterMiss)).toBe(false);
  expect(passedOnce(c,retry)).toBe(false);
  const thirdMiss={...schedule(retry,c,1),practice:advancePractice(retry.practice,1,"a",now)};
  expect(passedOnce(c,thirdMiss)).toBe(false);
  expect(passedOnce(c,{...schedule(thirdMiss,c,3),practice:advancePractice(thirdMiss.practice,3,"a",now)})).toBe(true);
  expect(passedOnce(c,firstGood)).toBe(true);
  const laterMiss={...schedule(firstGood,c,1),practice:advancePractice(undefined,1,"b",now)};
  expect(passedOnce(c,laterMiss)).toBe(true);
  expect(passedOnce(c,{...schedule(laterMiss,c,1),practice:advancePractice(laterMiss.practice,1,"b",now)})).toBe(true);
  expect(passedOnce({...c,learning_revision:2},retry)).toBe(false);
  expect(passedOnce(make("z"),retry)).toBe(false);
});
it("counts branches and filters search independently of the review queue",()=>{
  const a=make("a"),b=make("b","1.2"),c=make("c");
  const r={...schedule(undefined,a,3),practice:advancePractice(undefined,3,"a",new Date())};
  const tree=makeTree([a,b,c],[r],"test","math","学科");
  expect(tree.root.done).toBe(1);
  expect(tree.root.children.map(m=>m.done)).toEqual([1,0]);
  expect(findCards(tree,"连续",true)).toEqual([c,b]);
  expect(findCards(tree,"1.2 区间",false)).toEqual([b]);
  expect(connections(tree,a).map(r=>r.card)).toEqual([b]);
  expect(connections(tree,{...a,title:"公式与口径"})).toEqual([]);
  const other = {...b,title:"多项式的定义"};
  expect(connections(makeTree([a,other],[],"test","math","学科"),
    {...a,reading:"多项式"}).map(r=>r.term)).toEqual(["多项式"]);
});
