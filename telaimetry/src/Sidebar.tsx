import {memo,useEffect,useRef,useState,type PointerEvent} from 'react'
import {Check,ChevronDown,ChevronRight,FolderOpen,GripVertical,Info,Library,MoreHorizontal,Search} from 'lucide-react'
import {stamp} from '../../src/core/analysis'
import type {Channel} from '../../src/core/model'
import {choose,clamp,delta,duration,merge,palette,remove,roleName,sessionColor,tag,
  type Recording,type Role,type Update,type View} from './analysis'
import type {Menu} from './Graphs'
import {traceInk} from './theme'
import {drag} from './pointer'
import {displayName,sessionInfo,stem} from './catalog'

export function Split({resize,vertical=false}:{resize:(e:PointerEvent<HTMLDivElement>)=>void;vertical?:boolean}) {
  return <div className={vertical?'split vertical':'split'} role="separator"
    aria-orientation={vertical?'vertical':'horizontal'} onPointerDown={resize}/>
}
export function resizer(view:View,update:Update,snapshot:()=>void) {
  return (key:keyof View['sizes'])=>(e:PointerEvent<HTMLDivElement>)=>{
    const horizontal=key==='sidebar'
    const max=horizontal?innerWidth*.45:key==='video'?innerHeight*.6:innerHeight*.45
    const min=horizontal?254:key==='video'?160:64
    const start=(horizontal?e.currentTarget.previousElementSibling?.clientWidth:e.currentTarget.previousElementSibling?.clientHeight)||view.sizes[key]
    snapshot()
    drag(e,m=>{
      const size=clamp(start+(horizontal?m.clientX-e.clientX:m.clientY-e.clientY),min,max)
      update({sizes:{...view.sizes,[key]:size}},false)
    })
  }
}

interface Common {
  view:View;update:Update;error:(text:string)=>void;fold:(index:number)=>void
}
function Fold({title,open,onClick}:{title:string;open:boolean;onClick:()=>void}) {
  return <button className="fold" aria-label={'Toggle '+title} aria-expanded={open} onClick={onClick}>
    {open?<ChevronDown/>:<ChevronRight/>}<b>{title}</b>
  </button>
}

interface LapsProps extends Common {
  dark:boolean;panel:Role;recordings:Recording[];open:(i:Role)=>void;library:(i:Role)=>void;before:()=>void
  focus?:{role:Role}
}
export const Laps=memo(function Laps({view,dark,panel,recordings,open,library,before,fold,update,error,focus}:LapsProps) {
  const title=roleName(panel),expanded=!view.folds[panel]
  const source=view.panels[panel],r=source===null?undefined:recordings[source]
  const list=useRef<HTMLDivElement>(null)
  const bar=useRef<HTMLDivElement>(null)
  const laps=r?.session.laps.filter(l=>!l.invalid)??[]
  const accent=r?.entry?sessionColor(r.entry):palette[panel]
  const name=r?.entry?displayName(r.entry):r?stem(r.file.name):''
  const info=r?.entry?sessionInfo(r.entry):''
  const openLabel=panel?'Open reference file':'Open my file'
  const libraryLabel='Choose '+title+' from library'
  useEffect(()=>{
    const el=list.current
    const first=el?.querySelector<HTMLElement>('.selected')
    if (el&&first) {
      const row=first.offsetHeight||1
      el.scrollTop=Math.max(0,first.offsetTop-Math.ceil(el.clientHeight/row/3)*row)
    }
  },[source,r?.file.id,expanded,focus])
  useEffect(()=>{
    if (focus?.role===panel) bar.current?.scrollIntoView({block:'nearest'})
  },[focus,panel])
  function select(lap:number,mode:'replace'|'toggle'|'baseline') {
    try {const next=choose(view,panel,lap,mode,accent);before();update(next)}
    catch (e) {error((e as Error).message)}
  }
  const height=panel?view.sizes.reference:view.sizes.mine
  return <>
    <div ref={bar} data-role={panel} className={'bar laps-bar'+(info?' with-info':'')}>
      <Fold title={title} open={expanded} onClick={()=>fold(panel)}/>
      {info&&<small className="source-info">{info}</small>}
      {r?<button className="source-name" aria-label={libraryLabel} title={[name,info,r.file.name,libraryLabel].filter(Boolean).join('\n')}
        onClick={()=>library(panel)}><i style={{background:accent}}/><span>{name}</span></button>:<span className="grow"/>}
      {(r||!expanded)&&<button title={openLabel} aria-label={openLabel} onClick={()=>open(panel)}><FolderOpen/></button>}
    </div>
    {expanded&&(r&&source!==null?<div className="lap-list" data-role={panel} ref={list} aria-label={title} style={{height}}>
      {laps.map(l=>{
        const i=view.picks.findIndex(p=>p.source===source&&p.lap===l.number)
        const active=i>=0,base=i===view.baseline,color=view.picks[i]?.color??accent
        const label=tag(source,l.number,view.panels)
        return <div className={'lap-row'+(active?' selected':'')} key={l.number}>
          <input type="checkbox" aria-label={'Overlay '+label} checked={active} style={{accentColor:color}}
            onChange={()=>select(l.number,'toggle')}/>
          <input className="swatch" type="color" aria-label={'Colour of '+label} value={color} disabled={!active}
            onChange={e=>update({picks:view.picks.map((p,j)=>i===j?{...p,color:e.target.value}:p)})}/>
          <button className="lap-time" title={'Compare '+label} style={{color:active?traceInk(color,dark):undefined}}
            onClick={()=>select(l.number,'replace')}><b>L{l.number}</b> {stamp(duration(l))}</button>
          <button className={'baseline'+(base?' active':'')} onClick={()=>select(l.number,'baseline')}
            aria-pressed={base} aria-label={'Set '+label+' as baseline'}>{base?'Baseline':'Set baseline'}</button>
        </div>
      })}
    </div>:<div className="empty-role" data-role={panel} aria-label={title} style={{height}}>
      <button onClick={()=>open(panel)}><FolderOpen/>{openLabel}</button>
      <button aria-label={libraryLabel} onClick={()=>library(panel)}><Library/>Choose from library</button>
    </div>)}
  </>
})

interface SignalsProps extends Common {
  catalog:Map<string,Channel>;menu:(m:Menu)=>void;explain?:()=>void
}
const commonIds=new Set([delta,'speed','vehicle','throttle','brake','rpm','gear','alt','gps_lateral','gps_inline'])
export const Signals=memo(function Signals({view,catalog,fold,update,menu,error,explain}:SignalsProps) {
  const [query,setQuery]=useState(''),[advanced,setAdvanced]=useState(false)
  const search=query.trim().toLowerCase()
  const matches=[...catalog].filter(([,c])=>(c.name+' '+c.unit).toLowerCase().includes(search))
  const common=matches.filter(([,c])=>commonIds.has(c.id))
  const extra=matches.filter(([,c])=>!commonIds.has(c.id))
  const show=advanced||!!search
  const visible=view.groups.flatMap(g=>g.keys)
  function toggle(key:string) {
    if (visible.includes(key)) update({groups:remove(view.groups,key)})
    else {
      if (view.groups.length>=64) return error('Hide a graph before adding another.')
      const size=view.groups.length?view.groups.reduce((n,g)=>n+g.size,0)/view.groups.length:1
      update({groups:[...view.groups,{size,keys:[key]}]})
      requestAnimationFrame(()=>document.querySelector('.pane:last-child')?.scrollIntoView({block:'nearest'}))
    }
  }
  function overlay(e:PointerEvent<HTMLButtonElement>,key:string) {
    let target:HTMLElement|null=null,moved=false
    const clear=()=>target?.classList.remove('drop')
    drag(e,(m,end)=>{
      clear()
      if (Math.hypot(m.clientX-e.clientX,m.clientY-e.clientY)>4) moved=true
      if (!moved) {if (end) toggle(key);return}
      target=document.elementFromPoint(m.clientX,m.clientY)?.closest<HTMLElement>('.pane')??null
      if (end&&target) {
        try {update({groups:merge(view.groups,key,Number(target.dataset.pane))})}
        catch(e) {error((e as Error).message)}
      } else target?.classList.add('drop')
    },clear)
  }
  const expanded=!view.folds[2]
  const rows=(items:typeof matches)=>items.map(([key,c])=>{
    const enabled=visible.includes(key)
    return <div className={'channel-row'+(enabled?' enabled':'')} key={key}
      onContextMenu={e=>{e.preventDefault();menu({key,x:e.clientX,y:e.clientY})}}>
      <button className="channel-toggle" onPointerDown={e=>overlay(e,key)}
        onClick={e=>{if(e.detail===0)toggle(key)}} aria-pressed={enabled} title={c.name+' · Drag onto a graph to overlay'}>
        <GripVertical/><i>{enabled&&<Check/>}</i><span>{c.name}</span></button>
      <button className="unit" title={'Units and alignment for '+c.name} onClick={e=>menu({key,x:e.clientX,y:e.clientY})}>
        {view.units[key]??c.unit}<MoreHorizontal/></button>
    </div>
  })
  return <>
    <div className="bar"><Fold title="Channels" open={expanded} onClick={()=>fold(2)}/>
      <small className="grow right">{catalog.size-1} available</small>
      {explain&&<button title="Channel counts and unavailable signals" onClick={explain}><Info/></button>}
    </div>
    {expanded&&<>
      <label className="search"><Search/><input type="search" placeholder="Search channels" aria-label="Search channels"
        value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <div className="channels">
        {rows(common)}
        {!!extra.length&&<>
          <button className="advanced" aria-expanded={show} disabled={!!search} onClick={()=>setAdvanced(!advanced)}>
            {show?<ChevronDown/>:<ChevronRight/>} Advanced <small>{extra.length}</small>
          </button>
          {show&&rows(extra)}
        </>}
        {!matches.length&&<small className="no-match">No matching channels</small>}
      </div>
    </>}
  </>
})
