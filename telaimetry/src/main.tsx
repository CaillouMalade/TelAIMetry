import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {traceInk} from './theme'
import {UpdateButton} from './UpdateButton'
import {createRoot} from 'react-dom/client'
import {invoke} from '@tauri-apps/api/core'
import {ArrowLeft,ArrowRight,ChartNoAxesCombined,FolderOpen,Hand,Info,Library,Lock,LockOpen,
  Minus,Moon,Sun,PanelLeft,Plus,RotateCcw,Ruler,Save,Scan,Undo2,Video,X,ZoomIn} from 'lucide-react'
import {measuredLength,signed,stamp} from '../../src/core/analysis'
import {clamp,clock,delta,duration,catalogFor,rangeDelta,roleName,tracesFor,viewport,windowAt,
  type Span,type View} from './analysis'
import {useWorkspace,type Controller,type Workspace} from './workspace'
import {displayName} from './catalog'
import {lineOffset,lineTolerance} from './courses'
import {analyse,fraction,lapSpan,onset,type Choices} from './braking'
import {Corners,CornerStrip} from './CornerPanel'
import {Alignment,ChannelMenu} from './Alignment'
import {Track} from './Track'
import {RangeReadout} from './RangeReadout'
import {Laps,Signals,Split,resizer} from './Sidebar'
import {Graphs,type Editing,type Hover,type Menu} from './Graphs'
import {Onboard} from './Onboard'
import {Notice,SaveComparison,Sessions} from './Sessions'
import mark from '../mark.svg'
import credits from '../../.cache/THIRD-PARTY-NOTICES.txt?raw'
import './workspace.css'
import './sessions.css'

// Explicit native installer smoke only. All inputs are supplied from
// outside the bundle. The host uses a fresh, isolated profile for this run.
async function checkInstall(w:Workspace) {
  const {recordings,view}=w
  if (recordings.length!==2||view.picks.length<2) return false
  const [a,b]=tracesFor(recordings,view.picks)
  if (!Number.isFinite(clock(a.data,.5)-clock(b.data,.5))) return false
  const drawn=(c:HTMLCanvasElement|null)=>{
    if (!c||!c.width||!c.height) return false
    const pixels=c.getContext('2d')!.getImageData(0,0,c.width,c.height).data
    for (let i=0;i<pixels.length;i+=4) if (pixels[i+3]>80&&Math.abs(pixels[i]-pixels[i+2])>50) return true
    return false
  }
  const deadline=performance.now()+10_000
  while (!drawn(document.querySelector('.plot canvas'))||!drawn(document.querySelector('.track canvas'))) {
    if (performance.now()>=deadline) return false
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  const ids=recordings.map(r=>r.file.id)
  if (w.movie) ids.push(w.movie.id)
  const id=await invoke<number>('save_session',{id:null,name:'Install check',ids,view})
  const result=await invoke<{files:unknown[];view:View}>('restore_session',{id})
  return result.files.length===ids.length&&result.view.picks[1].lap===b.lap
}

function Comparison({controller,dark,toolbar}:{controller:Controller;dark:boolean;toolbar:HTMLDivElement|null}) {
  const {state:{view,recordings,movie},update,chooseFiles,undo,snapshot,setError,hidden,setHidden,library,focus}=controller
  const traces=useMemo(()=>tracesFor(recordings,view.picks,view.panels)
    .map(t=>({...t,color:traceInk(t.color,dark)})),[recordings,view.picks,view.panels,dark])
  const catalog=useMemo(()=>catalogFor(recordings),[recordings])
  const base=traces[view.baseline],lap=base.data
  const [hover,commitHover]=useState<Hover>(),[interval,setInterval]=useState<Span>()
  // High-rate mice can deliver several samples per display frame.
  const pending=useRef<Hover|undefined>(undefined),frame=useRef(0)
  function clearFrame() {
    cancelAnimationFrame(frame.current)
    frame.current=0
    pending.current=undefined
  }
  useEffect(()=>clearFrame,[])
  function setHover(next?:Hover) {
    if (!next) {clearFrame();commitHover(undefined);return}
    pending.current=next
    if (!frame.current) frame.current=requestAnimationFrame(()=>{
      frame.current=0
      commitHover(pending.current)
    })
  }
  const [pan,setPan]=useState(false),[notes,setNotes]=useState(false)
  const [editing,setEditing]=useState<Editing>(),[menu,setMenu]=useState<Menu>()
  const [tab,setTab]=useState<'laps'|'corners'>('laps'),[choices,setChoices]=useState<Choices>({})
  const [corner,setCorner]=useState<string>(),[compared,setCompared]=useState<string>()
  // The zoom to return to, and the measurement that focusing a corner made.
  const held=useRef<{span:Span;interval:Span}|undefined>(undefined)
  const opened=recordings.map(r=>r.file.id).join()
  useEffect(()=>{
    setCorner(undefined);setCompared(undefined);setChoices({});held.current=undefined
    setEditing(undefined);setMenu(undefined);setHover(undefined);setInterval(undefined);setNotes(false)
  },[opened])
  const savedAlignment=useRef<View['shifts']>([])
  const videoRef=useRef<HTMLVideoElement>(null)
  const pause=()=>videoRef.current?.pause()
  const port=viewport(lap,view.span,view.axis)
  const p=hover?.p??view.pin,length=measuredLength(lap)
  const resize=resizer(view,update,snapshot)
  const analysis=useMemo(()=>{
    // An unusual recording must cost the corner table, never the comparison.
    try {return analyse(recordings,traces,view.baseline,choices)}
    catch {return {reason:'These laps could not be split into corners.'}}
  },[recordings,traces,view.baseline,choices])
  const found='reason' in analysis?undefined:analysis
  const against=traces.findIndex((t,i)=>i!==view.baseline&&t.label===compared)
  const row=against>=0?against:Math.max(0,traces.findIndex((_,i)=>i!==view.baseline)),other=traces.length>1?row:view.baseline
  const focused=found?.segments.find(s=>s.id===corner)?.id
  function release(restore:boolean) {
    const back=held.current
    held.current=undefined
    setCorner(undefined)
    if (!back) return
    if (interval===back.interval) setInterval(undefined)
    if (restore) update({span:back.span})
  }
  function select(index:number) {
    const segment=found?.segments[index],span=found&&lapSpan(found,view.baseline,index)
    if (!found||!segment||!span) return
    pause();finish(true);setMenu(undefined);setHover(undefined);setPan(false)
    if (segment.id===focused) return release(true)
    const pad=(span[1]-span[0])*.06,window:Span=[Math.max(0,span[0]-pad),Math.min(1,span[1]+pad)]
    const at=found.rows[view.baseline].cells[index][onset(found,other,view.baseline)]
    held.current={span:focused&&held.current?held.current.span:view.span,interval:span}
    setCorner(segment.id);setInterval(span)
    // The pin takes the map and a linked video to the brake point.
    update({span:window,pin:at.ok?fraction(lap,at.at):span[0]})
  }
  function step(way:number) {
    if (!found) return
    const now=found.segments.findIndex(s=>s.id===focused)
    if (now>=0) {if (found.segments[now+way]) select(now+way);return}
    const near=found.segments.findIndex((_,i)=>(lapSpan(found,view.baseline,i)?.[1]??0)>=view.pin)
    select(near<0?found.segments.length-1:near)
  }
  const labels=useMemo(()=>found?.segments.flatMap(s=>s.corners.flatMap(c=>{
    const t=found.rows[view.baseline].path?.when(c.apex)?.time
    return t===undefined?[]:[{text:'T'+c.number,at:fraction(lap,t),left:c.direction==='left',active:s.id===focused}]
  }))??[],[found,view.baseline,lap,focused])
  function pin(point:number) {
    pause();setHover(undefined);setInterval(undefined)
    const [a,b]=view.span
    update({pin:point,span:point<a||point>b?windowAt(point,b-a):view.span})
  }
  function reset() {
    release(false);setInterval(undefined);setHover(undefined);setPan(false)
    update({span:[0,1]})
  }
  function zoom(factor:number,remember=true) {
    const f=port.fraction(view.pin)
    update({span:port.change(factor,f>=0&&f<=1?f:.5)},remember)
  }
  function edit(e:Editing) {
    if (!editing) {savedAlignment.current=view.shifts;snapshot()}
    setEditing(e);setPan(false);setMenu(undefined)
  }
  function finish(accept:boolean) {
    if (!accept&&editing) update({shifts:savedAlignment.current},false)
    setEditing(undefined)
  }
  function before() {
    pause();finish(true);setMenu(undefined);setHover(undefined);setInterval(undefined)
  }
  function revert() {
    pause();setMenu(undefined);setHover(undefined)
    if (editing) finish(false)
    else {release(false);setInterval(undefined);undo()}
  }
  function align() {
    if (editing) {finish(true);return}
    const key=view.groups.flatMap(g=>g.keys).find(k=>k!==delta&&traces.some(t=>t.signals.has(k)))
    if (!key) return setError('Show a channel such as speed to align its traces.')
    const other=traces.findIndex((t,i)=>i!==view.baseline&&t.signals.has(key))
    const index=other<0?view.baseline:other
    const prior=view.shifts.find(s=>s.source===traces[index].source&&s.lap===traces[index].lap&&s.key===key)
    edit({index,key,unit:prior?.unit??'m'})
  }
  function nudge(metres:number) {
    pause();setHover(undefined)
    const point=clamp(view.pin+metres/length),[a,b]=view.span
    update({pin:point,span:point<a||point>b?windowAt(point,b-a):view.span},false)
  }
  useEffect(()=>{
    function keys(e:KeyboardEvent) {
      if (controller.page!=='analysis'||document.querySelector('.save-comparison,dialog[open]')) return
      if (e.key==='Escape') {
        if (menu) setMenu(undefined)
        else if (editing) finish(false)
        else if (interval&&interval!==held.current?.interval) setInterval(undefined)
        else release(true)
        return
      }
      const target=e.target as Element
      if (target.matches('input:not([type=checkbox]),select,textarea')) return
      if ((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z') {e.preventDefault();revert()}
      if (e.key==='Home') reset()
      // Leave the native player its own keys while it has focus.
      if (controller.busy||editing||menu||e.ctrlKey||e.metaKey||e.altKey||target.matches('video')) return
      const key=e.key.toLowerCase()
      if (key==='arrowleft'||key==='arrowright') {
        e.preventDefault()
        nudge((key==='arrowleft'?-1:1)*(e.shiftKey?10:1))
      } else if (key==='pageup'||key==='pagedown') {
        if (found) {e.preventDefault();step(key==='pageup'?-1:1)}
      } else if (key==='+'||key==='=') zoom(.5,!e.repeat)
      else if (key==='-') zoom(2,!e.repeat)
      else if (e.repeat) return
      else if (key==='b'&&traces.length>1) {
        before()
        update({baseline:(view.baseline+1)%traces.length})
      } else if (key==='k'&&movie&&view.video.open) {
        const v=videoRef.current
        if (v?.paused) void v.play().catch(()=>{})
        else v?.pause()
      }
    }
    window.addEventListener('keydown',keys)
    return ()=>window.removeEventListener('keydown',keys)
  })
  // The sidebar never reads the cursor, pin, span or map. Hold its props still
  // while those move so its rows are not rendered again for every frame.
  // Add a field here before reading it in Laps or Signals.
  const {panels,picks,baseline,groups,units,sizes,folds}=view
  const side=useMemo(()=>view,[panels,picks,baseline,groups,units,sizes,folds])
  const fold=useCallback((index:number)=>{
    const next=[...folds] as View['folds']
    next[index]=!next[index]
    update({folds:next})
  },[folds,update])
  const open=useCallback((role:0|1)=>void chooseFiles(false,role),[chooseFiles])
  const latest=useRef(before)
  latest.current=before
  const leave=useCallback(()=>latest.current(),[])
  const explain=useCallback(()=>setNotes(v=>!v),[])
  const shared={view:side,update,fold,error:setError}
  const mismatch=traces.some(t=>Math.abs(measuredLength(t.data)/length-1)>.02)
  const lines=useMemo(()=>lineOffset(recordings),[recordings])
  const shifted=new Set(traces.map(t=>t.source)).size>1&&lines!==undefined&&Math.abs(lines)>lineTolerance
  const warnings=recordings.some(r=>r.session.warnings.length||r.session.unsupported?.length||r.session.laps.some(l=>l.invalid))
  return <>
    {toolbar&&controller.page==='analysis'&&createPortal(<div className="title-actions">
      <div className="segmented">
        <button aria-pressed={view.axis==='m'} onClick={()=>update({axis:'m'})}>Distance</button>
        <button aria-pressed={view.axis==='s'} title="Seconds on the baseline lap" onClick={()=>update({axis:'s'})}>Elapsed time</button>
      </div>
      <button onClick={reset}><Scan/> Full lap</button>
      {movie&&<button className={view.video.open?'active':''} onClick={()=>update({video:{...view.video,open:!view.video.open}})}><Video/> Video</button>}
    </div>,toolbar)}
    <main>
      {!hidden&&<>
        <aside style={{width:view.sizes.sidebar}}>
          <Track key={opened} view={view} traces={traces} update={update} cursor={p} pin={pin} snapshot={snapshot} corners={labels}/>
          <Split resize={resize('track')}/>
          <div className="bar tabs"><div className="segmented">
            <button aria-pressed={tab==='laps'} onClick={()=>setTab('laps')}>Laps &amp; channels</button>
            <button aria-pressed={tab==='corners'} onClick={()=>setTab('corners')}>Corners</button>
          </div></div>
          {tab==='corners'?<Corners {...{analysis,recordings,view,traces,pin,select,choices}} base={view.baseline} row={other}
            compare={setCompared} active={focused} close={()=>release(true)}
            choose={(source,key)=>setChoices(c=>({...c,[source]:key}))}/>:<>
          {([0,1] as const).map(i=><div key={i} className="panel">
            <Laps dark={dark} {...shared} panel={i} recordings={recordings} focus={focus} open={open} library={library} before={leave}/>
            {!view.folds[i]&&<Split resize={resize(i?'reference':'mine')}/>}
          </div>)}
          <Signals {...shared} catalog={catalog} menu={setMenu}
            explain={warnings?explain:undefined}/></>}
        </aside>
        <Split resize={resize('sidebar')} vertical/>
      </>}
      <section className="analysis">
        {movie&&<>
          <Onboard movie={movie} view={view} base={base} update={update} videoRef={videoRef} key={movie.id}/>
          {view.video.open&&<Split resize={resize('video')}/>}
        </>}
        <div className="comparison">
          <div className="pair">{traces.map((t,i)=>
            <button key={t.label} style={{color:t.color}} title="Show in lap list" onClick={()=>{
              setHidden(false);setTab('laps')
              const folds=[...view.folds] as View['folds']
              folds[view.panels.indexOf(t.source)]=false
              update({folds})
              requestAnimationFrame(()=>document.querySelector('[aria-label="Overlay '+t.label+'"]')?.scrollIntoView({block:'nearest'}))
            }}>
              <i style={{background:t.color}}/>{i===view.baseline&&<strong>Baseline</strong>}{t.label}
              <b>{stamp(duration(t.data))}</b>
              {t!==base&&<b>{signed(duration(t.data)-duration(lap))} s</b>}
            </button>)}</div>
          <label className="tips"><input type="checkbox" checked={view.tips} onChange={e=>update({tips:e.target.checked})}/> Tooltip</label>
        </div>
        <div className="explain">
          {/* A measurement is where a mismatch misleads most, so keep the warning beside it. */}
          {mismatch?<b title="Check the layout and timing line">Lap lengths differ by over 2%.{!interval&&' Check the layout and timing line.'} </b>:
            shifted&&<b title="Corners in the sidebar are matched by GPS instead">Timing lines are about {Math.round(Math.abs(lines!))} m apart.{!interval&&
              ' Time delta and lap positions between these recordings do not line up.'} </b>}
          {interval?<RangeReadout traces={traces} span={interval} units={view.units}/>:!mismatch&&!shifted&&<>Matched by lap distance % · Negative delta is faster than {base.label}. </>}
          {warnings&&<button aria-expanded={notes} onClick={()=>setNotes(!notes)}><Info/> Import notes</button>}
        </div>
        {notes&&<div className="notes">
          <button title="Close notes" onClick={()=>setNotes(false)}><X/></button>
          {recordings.map((r,i)=>{
            const excluded=r.session.laps.filter(l=>l.invalid)
            return <section key={r.file.id}>
              <b title={r.file.name}>{roleName(view.panels.indexOf(i))} · {r.entry?displayName(r.entry):r.file.name}</b>
              <small> {r.session.laps.length-excluded.length} valid laps of {r.session.laps.length} records</small>
              <small> · {r.session.channels.length} channels</small>
              {!!r.session.unsupported?.length&&<details><summary>{r.session.unsupported.length} unavailable channels</summary>
                {r.session.unsupported.map(({name,reason},j)=><p key={j}>{name} · {reason}</p>)}</details>}
              {r.session.warnings.map((w,j)=><p key={j}>{w}</p>)}
              {!!excluded.length&&<details><summary>{excluded.length} excluded</summary>
                {excluded.map(l=><p key={l.number}>L{l.number} · {l.invalid}</p>)}</details>}
            </section>
          })}
        </div>}
        <div className="tools">
          <div className="tool-set">
            <button title="Zoom out (−)" onClick={()=>zoom(2)}><Minus/></button>
            <button title="Zoom in at pin (+)" onClick={()=>zoom(.5)}><Plus/></button>
            <button title="Move earlier" onClick={()=>update({span:port.change(1,0,-.3)})}><ArrowLeft/></button>
            <button title="Move later" onClick={()=>update({span:port.change(1,0,.3)})}><ArrowRight/></button>
          </div>
          <button className={!pan&&!editing?'active':''} onClick={()=>{finish(true);setPan(false)}}><Ruler/> Measure</button>
          <button className={pan?'active':''} onClick={()=>{
            finish(true);setPan(true)
            if (view.span[1]-view.span[0]>.999) zoom(.5)
          }}><Hand/> Pan</button>
          <button className={editing?'active':''} onClick={align} title="Unlock horizontal adjustments">
            {editing?<><LockOpen/> Lock traces</>:<><Lock/> Align traces</>}</button>
          <button title="Undo" disabled={!editing&&!controller.canUndo} onClick={revert}><Undo2/></button>
          <button title="Reset all trace offsets" disabled={!view.shifts.length} onClick={()=>update({shifts:[]})}><RotateCcw/></button>
          <span className="grow"/>
          <span className="position">{hover?'Cursor':'Pin'} <b>{(p*length).toFixed(1)} m</b> / <b>{stamp(clock(lap,p))}</b></span>
        </div>
        {interval&&<div className="interval">{focused&&interval===held.current?.interval?<strong>{focused}</strong>:'Measurement'}
          <b>{((interval[1]-interval[0])*length).toFixed(1)} m</b>
          <b>{(clock(lap,interval[1])-clock(lap,interval[0])).toFixed(3)} s</b>
          {traces.filter(t=>t!==base).map(t=><span key={t.label} style={{color:t.color}}
            title="Time gained (−) or lost (+) against the baseline inside this range">{t.label} <b>
              {signed(rangeDelta(t.data,lap,interval))} s</b></span>)}
          <span className="grow"/><button className="primary" onClick={()=>{if(interval[1]>interval[0])update({span:interval})}}><ZoomIn/> Zoom interval</button>
          <button title="Clear measurement" onClick={()=>setInterval(undefined)}><X/></button>
        </div>}
        {found&&<CornerStrip {...{port,select}} analysis={found} base={view.baseline} row={other} active={focused}/>}
        <Graphs {...{view,traces,base,catalog,update,hover,setHover,interval,setInterval,pan,pin,reset,snapshot,editing,edit,menu:setMenu,pause}}/>
      </section>
    </main>
    <footer>
      <span>{editing?'Drag a line to shift it · Escape cancels':'Click to pin · Drag to '+(pan?'pan':'measure')+' · Wheel to zoom · Double-click for full lap'}</span>
      <span title="Shift + ←/→ moves 10 m · Page Up/Down steps through corners · + and − zoom · Home shows the full lap · Ctrl/⌘ + Z undoes">
        ←/→ 1 m · B baseline{movie?' · K play':''}</span>
      <span className="grow"/>
      {view.shifts.length>0&&<b>{view.shifts.length} adjusted</b>}
      <span>{editing?'Alignment unlocked':'Alignment locked'}</span><span className="offline">Local files</span>
    </footer>
    {menu&&catalog.has(menu.key)&&<ChannelMenu {...{traces,catalog,view,update,edit,menu}} close={()=>setMenu(undefined)}/>}
    {editing&&traces[editing.index]&&<Alignment {...{traces,catalog,view,update,edit,editing,finish}}/>}
  </>
}

function App() {
  const [toolbar,setToolbar]=useState<HTMLDivElement|null>(null)
  const controller=useWorkspace()
  // The host marks the root before first paint when dark mode was saved.
  const [dark,setDark]=useState(()=>document.documentElement.dataset.theme==='dark')
  const {setError}=controller
  useEffect(()=>{
    // WebView storage is intentionally private to the window. Keep the one
    // appearance preference with the local library instead.
    void invoke<boolean>('appearance',{dark:null}).then(applyTheme).catch(()=>setError('Could not read appearance.'))
  },[setError])
  function applyTheme(value:boolean) {
    document.documentElement.dataset.theme=value?'dark':'light'
    setDark(value)
  }
  function toggleTheme() {
    void invoke<boolean>('appearance',{dark:!dark}).then(applyTheme).catch(()=>setError('Could not save appearance.'))
  }
  const {state:w,chooseFiles,busy,error,page,hidden,setHidden,library,analysis}=controller
  const [saving,setSaving]=useState(false)
  const loaded=w.recordings.length>0,active=page==='analysis'&&loaded
  const opened=w.recordings.map(r=>r.file.id).join()
  useEffect(()=>setSaving(false),[page,opened])
  function save() {
    document.querySelector('video')?.pause()
    controller.dismiss()
    setSaving(true)
  }
  useEffect(()=>{
    if (!w.check) return
    const timeout=window.setTimeout(()=>{
      void checkInstall(w).catch(()=>false).then(passed=>invoke('smoke_complete',{passed}))
    },100)
    return ()=>clearTimeout(timeout)
  },[w])
  useEffect(()=>{
    const handle=(e:KeyboardEvent)=>{
      if (!(e.ctrlKey||e.metaKey)||busy||document.querySelector('dialog[open]')) return
      if (e.key.toLowerCase()==='o') {e.preventDefault();void chooseFiles(false,controller.target)}
      if (e.key.toLowerCase()==='s'&&active) {e.preventDefault();save()}
    }
    window.addEventListener('keydown',handle)
    return ()=>window.removeEventListener('keydown',handle)
  })
  return <>
    <header className="top">
      {active&&<button title="Toggle analysis sidebar" aria-label="Toggle analysis sidebar" aria-expanded={!hidden}
        className="sidebar-toggle" onClick={()=>setHidden(!hidden)}><PanelLeft/></button>}
      <button className="brand" title="Third-party notices" onClick={()=>document.querySelector<HTMLDialogElement>('#credits')?.showModal()}>
        <img alt="" src={mark}/> Telaimetry</button>
      <dialog id="credits" style={{width:'80vw',maxHeight:'80vh'}}>
        <form method="dialog"><button>Close</button></form>
        <h2>Third-party notices</h2>
        <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:'55vh',overflow:'auto'}}>{credits}</pre>
      </dialog>
      <nav className="workspace-links" aria-label="Workspace">
        <button aria-current={!active?'page':undefined} onClick={()=>library()}><Library/>Sessions</button>
        <button disabled={!loaded} aria-current={active?'page':undefined} onClick={()=>analysis()}>
          <ChartNoAxesCombined/>Analysis</button>
      </nav>
      {active&&<>
        <button className="primary header-file" title="Open telemetry" disabled={!!busy} onClick={()=>void chooseFiles()}>
          <FolderOpen/>Open<span>telemetry</span></button>
        <button className="header-file" title="Open onboard" disabled={!!busy} onClick={()=>void chooseFiles(true)}>
          <Video/>Onboard</button>
        <button className="save-button" title="Save comparison" aria-label="Save comparison" onClick={save}>
          <Save/><span>Save</span></button>
        <span className="session-name" title={w.saved?.name}>{w.saved?.name}</span>
      </>}
      <div className="workspace-tools" ref={setToolbar}/>
      {!w.check&&<UpdateButton disabled={!!busy||saving}/>}
      <button className="appearance" title={dark?'Use light mode':'Use dark mode'} aria-label={dark?'Use light mode':'Use dark mode'}
        onClick={toggleTheme}>{dark?<Sun/>:<Moon/>}</button>
    </header>
    {error&&<Notice controller={controller}/>}
    {active&&saving&&<SaveComparison controller={controller} close={()=>{setSaving(false);controller.dismiss()}}/>}
    <Sessions toolbar={toolbar} controller={controller}/>
    {loaded&&<div className="comparison-page" hidden={!active}><Comparison dark={dark} toolbar={toolbar} controller={controller}/></div>}
    {busy&&<div className="busy" role="status"><span>{busy}</span></div>}
  </>
}

// The default menu offers Reload on both platforms, which would discard the
// comparison. Keep the native menu for text fields.
window.addEventListener('contextmenu',e=>{
  if (!(e.target as Element).closest('input,textarea')) e.preventDefault()
})

createRoot(document.getElementById('root')!).render(<App/>)
