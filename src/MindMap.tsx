import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowLeft, Check, ChevronRight, CircleCheck, Eye, EyeOff, GitFork, Layers, LocateFixed, Map as Atlas, Minus, Plus, Search, X, BookOpen, Network, RotateCcw } from "lucide-react";
import { subjects, type Knowledge, type Review, type Subject } from "./domain";
import { ancestors, connections, findCards, makeTree, type Branch, type Tree } from "./mapTree";
import "./mindMap.css";

const Reader = lazy(() => import("./MaskedMarkdown").then(m => ({default:m.MaskedMarkdown})));
const tone = (n: Branch) => " mm-tone-" + n.color;
const complete = (n: Branch) => n.done > 0 && n.done === n.cards.length;

function Node({n, select, hide}: {n:Branch; select:(n:Branch)=>void; hide:boolean}) {
  const [shown, setShown] = useState(false);
  const concealed = hide && !shown;
  return <button className={"mm-node"+tone(n)+(complete(n)?" mm-done":"")+(n.leaf?" mm-leaf":"")}
    onClick={() => concealed ? setShown(true) : select(n)}>
    <span className="mm-label">{concealed ? <><EyeOff size={14}/> 点按揭晓</> : n.name}</span>
    <span className="mm-meta">
      {complete(n) && <CircleCheck size={14}/>}
      {n.leaf ? <>{n.done ? "已过" : "未过"} <BookOpen size={13}/></> :
        <><span>{n.done} / {n.cards.length}</span><span className="mm-track"><i style={{width:(100*n.done/n.cards.length)+"%"}}/></span><ChevronRight size={14}/></>}
    </span>
  </button>;
}

function FullBranch({n, select, pending}: {n:Branch; select:(n:Branch)=>void; pending:boolean}) {
  const children = n.children.filter(c=>!pending || !complete(c));
  return <li className={tone(n)}>
    <Node n={n} select={select} hide={false}/>
    {children.length>0 && <ul>{children.map(c=><FullBranch key={c.id} n={c} select={select} pending={pending}/>)}</ul>}
  </li>;
}

function Preview({tree, node, close, locate, read}: {tree:Tree; node:Branch; close:()=>void; locate:(n:Branch)=>void; read:(k:Knowledge)=>void}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [stack,setStack] = useState([node.id]);
  const [shown,setShown] = useState(false);
  const current = tree.index.get(stack[stack.length-1])?.leaf || node.leaf!;
  const links = useMemo(()=>connections(tree,current),[tree,current]);
  const chapter = tree.parent.get(current.key)!;
  const change = (ids:string[]) => { setShown(false); setStack(ids); ref.current?.scrollTo(0,0); };
  useEffect(()=>{
    const el=ref.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  const masked = current.reading.includes("{{");
  return <dialog ref={ref} className="mm-preview" aria-label="卡片预览" onCancel={close}
    onClick={e=>{if(e.target===e.currentTarget)close();}}>
    <div className="mm-sheet">
      <div className="mm-tools">
        {stack.length>1 ? <button onClick={()=>change(stack.slice(0,-1))}><ArrowLeft size={16}/>上一张</button> : <span>只读预览</span>}
        <button onClick={()=>locate(chapter)}><LocateFixed size={16}/>定位分支</button>
        <button onClick={close} aria-label="关闭卡片"><X size={20}/></button>
      </div>
      <small>{current.module_title} › {current.chapter}</small>
      <h2>{current.title}</h2>
      <div className="mm-actions">
        <button onClick={()=>setShown(!shown)}>{shown ? <EyeOff size={16}/> : <Eye size={16}/>}{shown ? "重新遮挡" : "揭晓内容"}</button>
        <button onClick={()=>read(current)}><BookOpen size={16}/>打开原卡</button>
      </div>
      {shown || masked ? <Suspense fallback={<p>载入卡片…</p>}>
        <Reader content={current.reading} namespace={current.namespace} images={current.images} revealed={shown}/>
      </Suspense> : <p className="mm-note">先根据标题回想，再揭晓内容。</p>}
      {shown && links.length>0 && <div className="mm-links">
        <h3><GitFork size={17}/>跨章串联 · 共同词</h3>
        {links.map(({card,term})=><button key={card.key} onClick={()=>change([...stack,card.key])}>
          <b>{term}</b><span>{card.title}<small>{card.chapter}</small></span><ChevronRight size={15}/>
        </button>)}
      </div>}
    </div>
  </dialog>;
}

export default memo(function MindMap({items,reviews,namespace,subject,changeSubject,initial,read}:{
  items:Knowledge[];reviews:Review[];namespace:string;subject:Subject;changeSubject:(s:Subject)=>void;
  initial?:string;read:(k:Knowledge)=>void
}) {
  const label=subjects.find(s=>s.id===subject)!.name;
  const tree=useMemo(()=>makeTree(items,reviews,namespace,subject,label),[items,reviews,namespace,subject,label]);
  const {root,index,parent}=tree;
  const [focus,setFocus]=useState(()=>parent.get(initial || "")?.id || "");
  const [picked,pick]=useState("");
  const [pending,setPending]=useState(false);
  const [query,search]=useState("");
  const [hide,mask]=useState(false);
  const [full,expand]=useState(false);
  const [zoom,scale]=useState(1);
  const panel=useRef<HTMLDivElement>(null);
  const board=useRef<HTMLDivElement>(null);
  const pos=useRef(new Map<string,number>());
  const current=index.get(focus) || root;
  const path=ancestors(tree,current);
  const searching=!!query.trim();
  const matches=useMemo(()=>query.trim()?findCards(tree,query,pending):[],[tree,query,pending]);
  const targets=current.children.filter(c=>!pending || !complete(c));
  const selected=index.get(picked);
  const reset=()=>{search(""); expand(false); mask(false); scale(1);};
  const navigate=(n:Branch)=>{
    if(n.leaf){pick(n.id);return;}
    if(!full && !searching)pos.current.set(current.id,panel.current?.scrollTop||0);
    pick(""); reset(); setFocus(n.id);
    if(pending && complete(n)) setPending(false);
    if(panel.current && current===n) panel.current.scrollTo(0,0);
  };
  const layoutKey=JSON.stringify([current.id,full,query,pending]);
  useLayoutEffect(()=>{
    const el=panel.current!;
    el.scrollTop=full || searching || pending?0:pos.current.get(current.id)||0;
    el.scrollLeft=0;
    if(full && board.current)scale(Math.min(1,el.clientWidth/board.current.offsetWidth));
  },[layoutKey]);
  function resize(next:number){
    const el=panel.current!;
    const x=(el.scrollLeft+el.clientWidth/2)/zoom;
    const y=(el.scrollTop+el.clientHeight/2)/zoom;
    scale(next);
    requestAnimationFrame(()=>{
      el.scrollLeft=x*next-el.clientWidth/2;
      el.scrollTop=y*next-el.clientHeight/2;
    });
  }
  const viewAll=()=>{
    const el=panel.current!;
    if(!full)pos.current.set(current.id,el.scrollTop);
    expand(!full);mask(false);scale(1);
  };
  const resetZoom=()=>{
    const el=panel.current!;
    const width=board.current!.getBoundingClientRect().width/zoom;
    scale(Math.min(1,el.clientWidth/width));
    requestAnimationFrame(()=>{el.scrollTop=0;el.scrollLeft=0;});
  };
  const drag=useRef<{x:number;y:number;top:number;left:number;moving:boolean} | null>(null);
  const [cycle,restart]=useState(0);
  return <section className="mm" aria-label="知识导图">
    <div className="mm-head">
      <h1><Network size={23}/>知识导图</h1>
      <select aria-label="导图科目" value={subject} onChange={e=>changeSubject(e.target.value as Subject)}>
        {subjects.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </div>
    <div className="mm-search">
      <Search size={17}/><input type="search" value={query} placeholder="搜卡名、正文或编号" aria-label="搜索本科全部卡片"
        onChange={e=>{search(e.target.value);mask(false);expand(false);scale(1);}}/>
      <button aria-pressed={pending} onClick={()=>{setPending(!pending);scale(1);}}>
        {pending && <Check size={14}/>}只看未过
      </button>
    </div>
    <div className="mm-crumb">
      {searching ? <button onClick={()=>search("")}><ArrowLeft size={16}/>返回导图 · 找到 {matches.length} 张</button> :
      path.map((n,i)=><button key={n.id} onClick={()=>navigate(n)} aria-current={n===current?"location":undefined}>
        {i ? <ChevronRight size={14}/> : <Atlas size={15}/>} {i ? n.name : "总览"}
      </button>)}
    </div>
    <div className="mm-frame">
      <div className="mm-scroll" ref={panel} tabIndex={0} aria-label="二维导图画布"
        onPointerDown={e=>{
          drag.current=null;
          if(!full || e.pointerType!=="mouse" || e.button!==0)return;
          const el=e.currentTarget;
          drag.current={x:e.clientX,y:e.clientY,top:el.scrollTop,left:el.scrollLeft,moving:false};
        }}
        onPointerMove={e=>{
          const d=drag.current;
          if(!d || !e.buttons)return;
          const dx=e.clientX-d.x,dy=e.clientY-d.y;
          if(!d.moving && Math.hypot(dx,dy)<5)return;
          e.currentTarget.setPointerCapture(e.pointerId); d.moving=true;
          e.currentTarget.scrollTo(d.left-dx,d.top-dy);
        }}
        onClickCapture={e=>{if(drag.current?.moving){e.stopPropagation();drag.current=null;}}}>
        {searching ? <div className="mm-hits">
          {matches.map(k=><button key={k.key} onClick={()=>pick(k.key)}>
            {index.get(k.key)?.done ? <CircleCheck className="mm-check" size={18}/> : <BookOpen size={18}/>}
            <span>{k.title}<small>{k.module_title} › {k.chapter}</small></span><ChevronRight size={15}/>
          </button>)}
          {!matches.length && <p className="mm-note">未找到匹配的卡片，请更换关键词或清除筛选。</p>}
        </div> : !targets.length ? <p className="mm-note">{root.cards.length ? "这条分支的卡片都已完成第一遍。" : "本科还没有卡片，请先同步资料。"}</p>
        : full ? <div className="mm-whole" ref={board} style={{zoom} as CSSProperties}>
          <ul><FullBranch n={current} select={navigate} pending={pending}/></ul>
        </div> : <div className="mm-tree" key={layoutKey+hide+cycle}>
          <div className="mm-root">
            <div className="mm-ring" style={{"--arc":(360*current.done/current.cards.length)+"deg"} as CSSProperties}><Network size={18}/></div>
            <div><strong>{current.name}</strong><small>已过 {current.done} / {current.cards.length} 张</small></div>
          </div>
          <div className="mm-stem">
            {Array.from({length:Math.ceil(targets.length/2)},(_,i)=>
              <div className="mm-pair" key={i}>
                {targets.slice(i*2,i*2+2).map((n,j)=>
                  <div className={"mm-arm"+tone(n)+(j?" right":" left")} key={n.id}>
                    <svg aria-hidden="true" viewBox="0 0 40 64" preserveAspectRatio="none">
                      <path d="M0 0 C0 18 15 31 40 31" fill="none" vectorEffect="non-scaling-stroke"/>
                    </svg>
                    <Node n={n} hide={hide} select={navigate}/>
                  </div>)}
              </div>)}
          </div>
        </div>}
      </div>
      <div className="mm-bar">
        {full && targets.length ? <>
          <button onClick={()=>resize(Math.max(.25,zoom-.15))} disabled={zoom<=.25} aria-label="缩小"><Minus size={17}/></button>
          <button onClick={resetZoom} title="适应宽度"><LocateFixed size={16}/>{Math.round(zoom*100)}%</button>
          <button onClick={()=>resize(Math.min(1.75,zoom+.15))} disabled={zoom>=1.75} aria-label="放大"><Plus size={17}/></button>
        </> : <><span className="mm-legend"><CircleCheck size={15}/>已过 {root.done}/{root.cards.length}</span>
          {!searching && !!targets.length && <button aria-pressed={hide} onClick={()=>mask(!hide)}>{hide?<Eye size={16}/>:<EyeOff size={16}/>}{hide?"显示":"遮名"}</button>}
          {hide && <button onClick={()=>restart(cycle+1)} aria-label="重新遮挡"><RotateCcw size={16}/></button>}
        </>}
        {!searching && (full || !!targets.length) && <button onClick={viewAll}><Layers size={16}/>{full?"聚焦":"全展开"}</button>}
      </div>
    </div>
    <p className="mm-help">{full?"拖动浏览 · 点分支聚焦 · 点百分比适应宽度":hide?"先回想分支名称，再逐个点按揭晓。":"点分支深入，点卡片预览。绿色勾表示当前版本至少完成过第一遍。"}</p>
    {selected?.leaf && <Preview tree={tree} node={selected} close={()=>pick("")} locate={navigate} read={read}/>}
  </section>;
});
