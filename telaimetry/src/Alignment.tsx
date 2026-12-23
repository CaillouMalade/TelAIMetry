import {useEffect,useRef,useState,type PointerEvent} from 'react'
import {Check,GripHorizontal,LockOpen,Minus,Plus,RotateCcw} from 'lucide-react'
import {clamp,conversion,delta,matches,withShift,type Trace,type Update,type View} from './analysis'
import type {Channel} from '../../src/core/model'
import type {Editing,Menu} from './Graphs'
import {drag} from './pointer'

interface Common {
  traces:Trace[];catalog:Map<string,Channel>;view:View;update:Update;edit:(e:Editing)=>void
}
export function ChannelMenu({menu,close,view,catalog,traces,edit,update}:Common&{menu:Menu;close:()=>void}) {
  const root=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    function dismiss(e:globalThis.PointerEvent) {if (!root.current?.contains(e.target as Node)) close()}
    window.addEventListener('pointerdown',dismiss)
    return ()=>window.removeEventListener('pointerdown',dismiss)
  },[close])
  const {key}=menu,c=catalog.get(key)!
  const pair=conversion(c.unit)
  const index=traces.findIndex((t,i)=>i!==view.baseline&&t.signals.has(key))
  const target=index>=0?index:view.baseline
  return <div className="float menu" ref={root} style={{left:clamp(menu.x,6,innerWidth-207),top:clamp(menu.y,6,innerHeight-166)}}>
    <b>{c.name}</b>
    {pair?[pair[0],pair[1]].map(unit=><button key={unit} onClick={()=>{
      update({units:{...view.units,[key]:unit}});close()
    }}>{unit}{unit===(view.units[key]??c.unit)&&<Check/>}</button>):<small>{c.unit||'No unit conversion'}</small>}
    {key!==delta&&traces[target].signals.has(key)&&
      <button onClick={()=>{close();edit({key,index:target,unit:view.shifts.find(s=>matches(s,traces[target],key))?.unit??'m'})}}>
        <LockOpen/> Align trace…</button>}
  </div>
}

export function Alignment({view,traces,edit,update,editing,finish}:Common&{editing:Editing;finish:(accept:boolean)=>void}) {
  const {index,key,unit}=editing,t=traces[index]
  const step=unit==='m'?.1:1
  const value=view.shifts.find(s=>matches(s,t,key))?.value??0
  const [draft,setDraft]=useState(String(value))
  const [position,setPosition]=useState({left:innerWidth-355,top:Math.max(75,innerHeight-289)})
  useEffect(()=>setDraft(String(value)),[index,key,value,unit])
  function apply(next:number,u:Editing['unit']=unit) {
    if (!Number.isFinite(next)||Math.abs(next)>1e7) return
    const n=Number(next.toFixed(4))
    const shifts=withShift(view.shifts,{source:t.source,lap:t.lap,key,unit:u,value:n})
    update({shifts},false)
  }
  function select(index:number,key:string) {
    const trace=traces[index]
    if (key!=='*'&&!trace.signals.has(key)) key='*'
    const unit=view.shifts.find(s=>matches(s,trace,key))?.unit??'m'
    edit({index,key,unit})
  }
  function move(e:PointerEvent<HTMLDivElement>) {
    const box=e.currentTarget.parentElement!.getBoundingClientRect()
    drag(e,m=>setPosition({left:clamp(box.left+m.clientX-e.clientX,6,innerWidth-box.width-6),
      top:clamp(box.top+m.clientY-e.clientY,6,innerHeight-box.height-6)}))
  }
  return <div className="float alignment" role="dialog" aria-label="Align traces" style={position}>
    <div className="align-head" onPointerDown={move}><GripHorizontal/><b>Align traces</b><small>Unlocked</small></div>
    <div className="field-row">
      <select aria-label="Lap to align" value={index} onChange={e=>select(Number(e.target.value),key)}>
        {traces.map((t,i)=><option key={t.label} value={i}>{t.label}</option>)}
      </select>
      <select aria-label="Trace to align" className="grow" value={key} onChange={e=>select(index,e.target.value)}>
        {[...t.signals].map(([k,c])=><option key={k} value={k}>{c.name}</option>)}
        <option value="*">All channels on lap</option>
      </select>
    </div>
    <div className="field-row">
      <button title="Decrease offset" onClick={()=>apply(value-step)}><Minus/></button>
      <input type="number" step={step} value={draft} aria-label="Trace offset" onChange={e=>{
        setDraft(e.target.value);apply(e.target.valueAsNumber)
      }} onBlur={()=>setDraft(String(value))}/>
      <button title="Increase offset" onClick={()=>apply(value+step)}><Plus/></button>
      <select aria-label="Trace offset unit" value={unit} onChange={e=>{
        const u=e.target.value as Editing['unit']
        edit({index,key,unit:u});apply(value,u)
      }}><option value="m">metres</option><option value="ms">ms</option></select>
      <button title="Reset trace offset" onClick={()=>apply(0)}><RotateCcw/></button>
    </div>
    <small>Drag a trace or nudge by {step} {unit}. Positive moves right. Timing and video stay fixed.</small>
    <div className="field-row">
      <button onClick={()=>update({shifts:[]},false)}>Reset all</button>
      <span className="grow"/><button onClick={()=>finish(false)}>Cancel</button>
      <button className="primary" onClick={()=>finish(true)}>Done</button>
    </div>
  </div>
}
