import { useEffect, useRef, useState } from "react";
import { setting, putSetting } from "./db";
import { PROGRESS_DIRTY, PROGRESS_REPO, progressRetryAt, syncReviewProgress } from "./progressSync";

type Target = {owner: string; token: string; remember: boolean};
const blank: Target = {owner:"",token:"",remember:false};
const destinationKey = "review-progress-target";
const lastKey = (owner: string, ns: string) => "review-progress-at:" + JSON.stringify([owner.toLowerCase(), ns]);

export function useReviewProgress(ns: string, refresh: () => Promise<void>) {
  const [target, setTarget] = useState<Target>();
  const [status, setStatus] = useState("未启用");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [last, setLast] = useState<string>();
  const [settingsReady, setSettingsReady] = useState(false);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const run = useRef<() => void>(() => {});
  useEffect(() => {
    let live = true;
    void setting<Target | undefined>(destinationKey,undefined).then(value=>{
      if (live) setTarget(value);
    }).catch(()=>{ if(live) setStatus("无法读取同步设置"); }).finally(()=>{if(live) setSettingsReady(true);});
    return ()=>{live=false;};
  },[]);
  useEffect(() => {
    if (!target || ns === "demo" || !ns) {
      setLast(undefined); setBusy(false); setPending(false);
      if(settingsReady) setStatus(target ? "请先切换到私人资料空间" : "未启用");
      return;
    }
    if(!target.token) {
      setLast(undefined); setBusy(false); setPending(false); setStatus("请重新输入本次会话的进度令牌");
      return;
    }
    let live = true, working = false, dirty = true, retryAt = 0, failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let batchStart = 0;
    const controller = new AbortController();
    const atKey = lastKey(target.owner,ns);
    setLast(undefined);
    void setting<string | undefined>(atKey,undefined).then(value=>{
      if(live) setLast(old=>old??value);
    }).catch(()=>{});
    const eligible = ()=>document.visibilityState==="visible" && navigator.onLine;
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (live && eligible()) timer = setTimeout(()=>{
        void tick();
      }, Math.max(delay, retryAt-Date.now(), 0));
    };
    async function tick() {
      if(!live || working || !eligible()) {
        if (live && !navigator.onLine) setStatus("离线，复习先保存在本机");
        return;
      }
      if (Date.now()<retryAt) { schedule(0); return; }
      clearTimeout(timer);
      working=true; dirty=false; batchStart=0; setBusy(true); setStatus("正在同步进度…");
      try {
        let merged = false;
        try { await syncReviewProgress(ns, target!.owner, target!.token, controller.signal, ()=>{merged=true;}); }
        finally { if(live && merged) await refreshRef.current(); }
        if (!live) return;
        const at = new Date().toISOString();
        setLast(at);
        void putSetting(atKey,at).catch(()=>{});
        failures=0; retryAt=0;
        setPending(dirty);
        setStatus(dirty ? "新复习已存本机，等待下次同步" : "进度已同步");
      } catch (error) {
        if(!live) return;
        dirty=true;
        setPending(true);
        retryAt=Math.max(progressRetryAt(error),Date.now()+Math.min(120_000,5_000 * 2 ** Math.min(++failures,5)));
        setStatus((error instanceof Error && error.message && error.name!=="AbortError"
          && !["TypeError","SyntaxError","InvalidCharacterError"].includes(error.name)
          ? error.message : "连接失败或同步超时") + "；已有进度仍在本机");
      } finally {
        working=false;
        if(live) {
          setBusy(false);
          schedule(dirty ? 0 : 60_000);
        }
      }
    }
    function changed() {
      if(!live) return;
      dirty=true;
      setPending(true);
      if(!navigator.onLine) {setStatus("离线，复习先保存在本机"); return;}
      if(working) return;
      setStatus("复习已存本机，等待同步");
      if(!batchStart) batchStart=Date.now();
      schedule(Math.min(12_000,25_000-(Date.now()-batchStart)));
    }
    const foreground = ()=>{ if(eligible()) schedule(0); else clearTimeout(timer); };
    const offline = ()=>{ clearTimeout(timer); if(live) setStatus("离线，复习先保存在本机"); };
    const online = ()=>{ if(!failures) retryAt=0; foreground(); };
    run.current=()=>{schedule(0); if(!eligible()&&!navigator.onLine) offline();};
    window.addEventListener(PROGRESS_DIRTY,changed);
    window.addEventListener("online",online);
    window.addEventListener("offline",offline);
    document.addEventListener("visibilitychange",foreground);
    if(!navigator.onLine) offline();
    schedule(0);
    return ()=>{
      live=false;
      controller.abort();
      clearTimeout(timer);
      run.current=()=>{};
      window.removeEventListener(PROGRESS_DIRTY,changed);
      window.removeEventListener("online",online);
      window.removeEventListener("offline",offline);
      document.removeEventListener("visibilitychange",foreground);
    };
  },[target,ns,settingsReady]);
  async function enable(value: Target) {
    await putSetting(destinationKey,{...value,token:value.remember ? value.token : ""});
    setTarget(value);
  }
  async function disable() {
    await putSetting(destinationKey,undefined);
    setTarget(undefined);
  }
  return { target, settingsReady, status, busy, pending, last, enable, disable, syncNow:()=>run.current() };
}

export function ReviewProgressPanel({progress, namespace, ownerDefault}: {
  progress: ReturnType<typeof useReviewProgress>; namespace: string; ownerDefault: string;
}) {
  const [owner,setOwner]=useState("");
  const [token,setToken]=useState("");
  const [remember,setRemember]=useState(false);
  const [error,setError]=useState("");
  const [saving,setSaving]=useState(false);
  async function act(task:()=>Promise<void>) {
    setError(""); setSaving(true);
    try { await task(); setToken(""); }
    catch {setError("本机未能保存进度同步设置，请重试");}
    finally {setSaving(false);}
  }
  const effectiveOwner = owner || progress.target?.owner || ownerDefault;
  return <section className="panel settings-panel" aria-label="复习进度同步">
    <h2>复习进度同步</h2>
    <p>两台设备连到同一个独立 GitHub 私有仓库后，才会共享「记得／不记得」、复习排程和同科遍数。不会上传正文、音频、收听时长或总控模型。</p>
    <p className="help" role="status" aria-live="polite">{progress.status}
      {progress.last && " · 上次成功 " + new Date(progress.last).toLocaleString("zh-CN")}
      {progress.pending && " · 有待同步记录"}</p>
    {namespace === "demo" ? <p className="help">请先同步并切换到两台设备共有的私人资料空间。</p> : <>
      {progress.target?.token && <p className="help">当前连接：{progress.target.owner}/{PROGRESS_REPO}</p>}
      <label>GitHub 用户名<input autoCapitalize="none" autoCorrect="off" value={owner}
        placeholder={progress.target?.owner || ownerDefault} onChange={e=>setOwner(e.target.value)} /></label>
      <label>进度仓库专用令牌<input type="password" autoComplete="off" value={token}
        onChange={e=>setToken(e.target.value)} placeholder="仅限进度仓库的 Contents 读写权限" /></label>
      <label><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)} />
        在本设备记住令牌（仅适用于你自己的设备）</label>
      <p className="help">仓库必须命名为 {PROGRESS_REPO}、保持私有并有初始提交。不要使用资料仓库的写权限，也不要把令牌发给别人。</p>
      <div className="button-row">
        <button className="primary" disabled={!progress.settingsReady || saving ||
          !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(effectiveOwner.trim()) || !token.trim()}
          onClick={()=>void act(()=>progress.enable({owner:effectiveOwner.trim(),token:token.trim(),remember}))}>启用并同步</button>
        {progress.target?.token && <button className="secondary" disabled={progress.busy} onClick={progress.syncNow}>立即同步进度</button>}
        {progress.target && <button className="secondary" disabled={saving} onClick={()=>void act(progress.disable)}>断开同步</button>}
      </div>
      {error && <p role="alert">{error}</p>}
    </>}
  </section>;
}
