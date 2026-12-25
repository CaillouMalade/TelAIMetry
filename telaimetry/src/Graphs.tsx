import {useLayoutEffect,useMemo,useRef,type PointerEvent} from 'react'
import {GripVertical,X} from 'lucide-react'
import {last,measuredLength,sample,signed} from '../../src/core/analysis'
import type {Channel} from '../../src/core/model'
import {clamp,clock,curve,delta,deltaRange,format,matches,move,observations,reduce,remove,viewport,windowAt,withShift,
  type Group,type Shift,type Span,type Trace,type Update,type View} from './analysis'
import {drag,paint,useCanvas,useWheel} from './pointer'

export type Hover={p:number;x:number;y:number;group:number}
export type Menu={key:string;x:number;y:number}
export type Editing={index:number;key:string;unit:Shift['unit']}
interface Props {
  view:View;traces:Trace[];base:Trace;catalog:Map<string,Channel>;update:Update
  hover?:Hover;setHover:(h?:Hover)=>void;interval?:Span;setInterval:(s?:Span)=>void
  pan:boolean;pin:(n:number)=>void;reset:()=>void;snapshot:()=>void
  editing?:Editing;edit:(e:Editing)=>void;menu:(m:Menu)=>void;pause:()=>void
}
type Port=ReturnType<typeof viewport>
type Series={key:string;index:number;t:Trace;y:(p:number)=>number}
const xTicks=(w:number)=>Math.max(2,Math.floor(w/110))
function line(g:CanvasRenderingContext2D,x:number,y:number,u:number,v:number,c:string) {
  g.strokeStyle=c
  g.beginPath();g.moveTo(x,y);g.lineTo(u,v);g.stroke()
}

function Pane(props:Props & {group:Group;index:number;port:Port}) {
  const {view,group,index,port,base,traces,catalog,update,hover,interval,pan,editing}=props
  const {ref,box}=useCanvas(),{w,h}=box
  const lines=useRef<Series[]>([])
  const values=useMemo(()=>group.keys.map(key=>traces.map(t=>curve(t,base,key,
    {units:view.units,shifts:view.shifts}))),[group.keys,traces,base,view.units,view.shifts])
  const observed=useMemo(()=>group.keys.map(k=>traces.map(t=>observations(t,k,view))),
    [group.keys,traces,view.units,view.shifts])
  const displayed=hover?.p??view.pin
  const x=port.fraction(displayed)*w,pinX=port.fraction(view.pin)*w
  const deltaBox=group.keys.includes(delta)&&traces.length>1
  const tickCount=xTicks(w)
  useLayoutEffect(()=>{
    if (!w||!h) return
    const g=paint(ref.current!,box)
    const style=getComputedStyle(ref.current!)
    const grid=style.getPropertyValue('--grid'),horizontal=style.getPropertyValue('--rule')
    lines.current=[]
    for (let i=1;i<tickCount;i++) line(g,Math.round(w*i/tickCount)+.5,0,Math.round(w*i/tickCount)+.5,h,grid)
    for (let i=1;i<4;i++) line(g,0,Math.round(h*i/4)+.5,w,Math.round(h*i/4)+.5,horizontal)
    const n=w*2
    const points=Float64Array.from({length:n+1},(_,i)=>port.point(i/n))
    const columns=Math.max(1,Math.round(w*box.scale))
    const edges=Float64Array.from({length:columns+1},(_,i)=>port.point(i/columns))
    const ends=Float64Array.of(edges[0],edges[columns])
    group.keys.forEach((key,j)=>{
      const c=catalog.get(key)!
      let min=Infinity,max=-Infinity
      const visible=observed[j].map(stream=>stream&&reduce(stream.points,edges))
      // Recorded samples are drawn directly. Only their value at either edge
      // of the viewport is needed to scale a line that crosses it.
      // Once zoomed, scale to the compared laps instead of the gap back to zero.
      const local=key===delta&&traces.length>1&&view.span[1]-view.span[0]<.999
      const all=values[j].map((fn,i)=>(visible[i]?ends:points).map(p=>{
        const v=fn(p)
        if (Number.isFinite(v)&&!(local&&traces[i]===base)) {min=Math.min(min,v);max=Math.max(max,v)}
        return v
      }))
      for (const stream of visible) if (stream) for (const {p,v} of stream) {
        const x=port.fraction(p)
        if (x>=0&&x<=1) {min=Math.min(min,v);max=Math.max(max,v)}
      }
      if (!Number.isFinite(min)) return
      if (key===delta) [min,max]=deltaRange(min,max,local)
      if (max===min) {min-=.5;max+=.5}
      const y=(v:number)=>h-14-(h-28)*(v-min)/(max-min)
      if (min<=0&&max>=0) line(g,0,y(0),w,y(0),style.getPropertyValue('--zero'))
      all.forEach((arr,i)=>{
        const t=traces[i],ys=arr.map(y),fn=values[j][i]
        if (key!==delta) lines.current.push({key,index:i,t,y:p=>y(fn(p))})
        const zero=key===delta&&t===base
        g.lineWidth=zero?1.2:1.8
        g.setLineDash(j%2?[5,3]:zero?[4,4]:[])
        g.beginPath()
        let start=true
        const stream=observed[j][i],shown=visible[i]
        if (stream&&shown) {
          let lastY=0
          g.fillStyle=t.color
          for (const [index,{p,v,join}] of shown.entries()) {
            const px=port.fraction(p)*w,py=y(v)
            if (!Number.isFinite(px+py)) {start=true;continue}
            if (!join||start) {
              g.moveTo(px,py)
              if (!shown[index+1]?.join) g.fillRect(px-1.5,py-1.5,3,3)
            } else {
              if (stream.step) g.lineTo(px,lastY)
              g.lineTo(px,py)
            }
            lastY=py
            start=false
          }
        } else for (let k=0;k<=n;k++) {
          if (!Number.isFinite(ys[k])) {start=true;continue}
          if (start) g.moveTo(k/2,ys[k])
          else {
            if (c.id===t.data.gearId||c.id===t.data.counterId) g.lineTo(k/2,ys[k-1])
            g.lineTo(k/2,ys[k])
          }
          start=false
        }
        g.strokeStyle=t.color;g.stroke()
        g.setLineDash([]);g.lineWidth=1
      })
      g.textAlign='right';g.fillStyle=style.getPropertyValue('--muted')
      const right=w-7-j*74
      g.fillText(format(max,c),right,11)
      g.fillText(format(min,c),right,h-3)
    })
  },[box,catalog,group.keys,port,traces,values,observed,base,w,h,ref,tickCount,view.span])
  function near(clientX:number,clientY:number) {
    const r=ref.current!.getBoundingClientRect()
    const i=Math.round((clientX-r.left)*2),y=clientY-r.top
    let distance=7,hit:Series|undefined
    for (const row of lines.current) for (let j=-8;j<=8;j++) if (i+j>=0&&i+j<=2*w) {
      const d=Math.hypot(j/2,row.y(port.point((i+j)/(2*w)))-y)
      if (d<distance) {distance=d;hit=row}
    }
    return hit
  }
  useWheel(ref,(e,first)=>update({span:port.change(Math.exp(clamp(e.deltaY*(e.deltaMode?.08:.003),-1,1)),clamp(e.offsetX/w))},first))
  function down(e:PointerEvent<HTMLCanvasElement>) {
    if (e.button!==0) return
    props.pause()
    props.setHover()
    const rect=e.currentTarget.getBoundingClientRect()
    const at=(px:number)=>port.point((px-rect.left)/w)
    const start=at(e.clientX)
    const hit=editing&&!e.shiftKey?near(e.clientX,e.clientY):undefined
    const key=hit&&editing?.index===hit.index&&editing.key==='*'?'*':hit?.key
    const prior=hit&&key?view.shifts.find(s=>matches(s,hit.t,key)):undefined
    const unit=editing?.index===hit?.index&&editing?.key===key?editing?.unit:prior?.unit
    let moved=false
    drag(e,(m,end)=>{
      const diff=m.clientX-e.clientX
      if (!moved&&Math.abs(diff)<4) {
        if (end&&Number.isFinite(start)) props.pin(start)
        return
      }
      if (!moved) {
        moved=true
        if (pan) props.snapshot()
        if (hit&&key) props.edit({index:hit.index,key,unit:unit??'m'})
      }
      const p=at(m.clientX)
      if (hit&&key) {
        const {data,source,lap}=hit.t
        const inc=unit==='ms'?(clock(data,p)-clock(data,start))*1000:(p-start)*measuredLength(data)
        const value=Number(((prior?.value??0)+inc).toFixed(unit==='ms'?0:1))
        if (Number.isFinite(value)) update({shifts:withShift(view.shifts,{source,lap,key,value,unit:unit??'m'})},false)
      } else if (pan) update({span:port.change(1,0,-diff/w)},false)
      else if (Number.isFinite(start+p)) props.setInterval([Math.min(start,p),Math.max(start,p)])
    })
  }
  const reorder=(to:number)=>{
    const groups=move(view.groups,index,to)
    if (groups!==view.groups) update({groups})
  }
  function grip(e:PointerEvent<HTMLButtonElement>) {
    const panes=[...e.currentTarget.closest('.stack')!.querySelectorAll<HTMLElement>('.pane')]
    const clear=()=>panes.forEach(el=>el.classList.remove('before','after','moving'))
    drag(e,(m,end)=>{
      clear()
      if (Math.abs(e.clientY-m.clientY)<4) return
      const to=panes.findIndex(p=>m.clientY<p.getBoundingClientRect().bottom)
      const target=to<0?panes.length-1:to
      if (end) reorder(target)
      else {
        panes[index].classList.add('moving')
        if (target!==index) panes[target].classList.add(target<index?'before':'after')
      }
    },clear)
  }
  function openMenu(e:React.MouseEvent,key:string) {
    e.preventDefault()
    props.menu({key,x:e.clientX,y:e.clientY})
  }
  return <div className="pane" style={{flexGrow:group.size}} data-pane={index}>
    <div className="legend">
      <button className="grip" aria-label={'Move '+catalog.get(group.keys[0])!.name} title="Drag to reorder · Alt + ↑ or ↓"
        onPointerDown={grip} onKeyDown={e=>{
          if (e.altKey&&['ArrowUp','ArrowDown'].includes(e.key)) {
            e.preventDefault();reorder(index+(e.key==='ArrowUp'?-1:1))
          }
        }}><GripVertical/></button>
      <div className="readings">
        {group.keys.map((key,j)=>{
          const c=catalog.get(key)!
          return <div key={key}>
            <div className="signal">
              <button className="signal-name" title={c.name+' · Units and alignment'} onContextMenu={e=>openMenu(e,key)}
                onClick={e=>openMenu(e,key)}>{j%2===1?'┄ ':''}{c.name}</button>
              <small>{view.units[key]??c.unit}</small>
              <button className="hide-channel" title={'Hide '+c.name} onClick={()=>update({groups:remove(view.groups,key)})}><X/></button>
            </div>
            {traces.map((t,i)=>{
              const shift=view.shifts.filter(s=>matches(s,t,key)||matches(s,t,'*'))
              const fn=values[j][i],v=fn(displayed)
              const align=()=>key!==delta&&t.signals.has(key)&&props.edit({index:i,key,unit:shift.find(s=>s.key===key)?.unit??'m'})
              return <button key={t.label} className="reading" style={{color:t.color}}
                disabled={key===delta||!t.signals.has(key)}
                onClick={e=>{if (editing||shift.length||!e.detail) align()}}
                onContextMenu={e=>{e.preventDefault();align()}} title={key===delta?'Negative is faster':shift.length?
                  shift.map(s=>s.value+' '+s.unit).join(' + '):'Right-click to align this trace'}>
                <span>{shift.length&&key!==delta?'↔ ':''}{t.label}</span>
                <strong>{format(v,c)}</strong>
                {interval&&<small>{signed(fn(interval[1])-fn(interval[0]),key===delta?3:1)}</small>}
              </button>
            })}
          </div>
        })}
      </div>
    </div>
    <div className="plot">
      <canvas aria-label={catalog.get(group.keys[0])!.name+' graph'} ref={ref}
        className={pan?'pan':''} onPointerDown={down} onDoubleClick={props.reset}
        onContextMenu={e=>openMenu(e,group.keys[0])}
        onPointerLeave={()=>props.setHover()} onPointerMove={e=>{
          if (e.buttons) return
          e.currentTarget.style.cursor=editing&&near(e.clientX,e.clientY)?'ew-resize':''
          props.setHover({p:port.point((e.clientX-e.currentTarget.getBoundingClientRect().left)/w),x:e.clientX,y:e.clientY,group:index})
        }}/>
      {interval&&<div className="measurement" style={{left:port.fraction(interval[0])*w,
        width:(port.fraction(interval[1])-port.fraction(interval[0]))*w}}/>}
      <i className="cursor pin" style={{left:pinX}}/>
      {hover&&<i className="cursor hover" style={{left:x}}/>}
      {deltaBox&&x>=0&&x<=w&&<div className="delta-box" style={{left:clamp(x+(x>w-165?-150:10),4,w-146)}}>
        {traces.filter(t=>t!==base).map(t=><div key={t.label} style={{color:t.color}}>
          {t.label}<b>{signed(clock(t.data,displayed)-clock(base.data,displayed))} s</b></div>)}
      </div>}
      {view.tips&&hover?.group===index&&!deltaBox&&<div className="tooltip" style={{
        left:clamp(hover.x+13,6,innerWidth-198),top:clamp(hover.y+13,6,innerHeight-40-traces.length*group.keys.length*21)}}>
        {group.keys.map((k,j)=><div key={k}><b>{catalog.get(k)!.name} · {view.units[k]??catalog.get(k)!.unit}</b>
          {traces.map((t,i)=><div className="tip-row" key={t.label} style={{color:t.color}}>{t.label}
            <b>{format(values[j][i](hover.p),catalog.get(k)!)}</b></div>)}</div>)}
      </div>}
    </div>
  </div>
}

function Overview({base,view,port,update,snapshot,hover,setHover,reset,pause}:Props&{port:Port}) {
  const {ref,box}=useCanvas(),{w,h}=box,[lo,hi]=view.span
  const lap=base.data
  useLayoutEffect(()=>{
    if (!w||!h) return
    const g=paint(ref.current!,box)
    const value=curve(base,base,'speed|km/h',{units:{},shifts:[]})
    const speed=Float64Array.from({length:w+1},(_,i)=>value(i/w))
    let max=1
    for (const v of speed) if (Number.isFinite(v)) max=Math.max(max,v)
    g.beginPath()
    let start=true
    speed.forEach((v,x)=>{
      if (!Number.isFinite(v)) {start=true;return}
      const y=h-5-v/max*(h-12)
      if (start) g.moveTo(x,y)
      else g.lineTo(x,y)
      start=false
    })
    g.strokeStyle=getComputedStyle(ref.current!).getPropertyValue('--overview');g.lineWidth=1.6;g.stroke()
  },[w,h,box,ref,base])
  useWheel(ref,(e,first)=>update({span:windowAt(clamp(e.offsetX/w),(hi-lo)*Math.exp(clamp(e.deltaY*.003,-1,1)))},first))
  const grip=(x:number)=>Math.abs(x-w*lo)<9&&Math.abs(x-w*lo)<=Math.abs(x-w*hi)?-1:Math.abs(x-w*hi)<9?1:0
  function down(e:PointerEvent<HTMLCanvasElement>) {
    const r=e.currentTarget.getBoundingClientRect(),at=(e.clientX-r.left)/w
    const edge=grip(at*w)
    snapshot()
    drag(e,m=>{
      const p=(m.clientX-r.left)/w
      const span:Span=edge===-1?[clamp(p,0,hi-.001),hi]:edge===1?[lo,clamp(p,lo+.001)]:
        windowAt(at>=lo&&at<=hi?lo+p-at+(hi-lo)/2:p,hi-lo)
      update({span},false)
    })
  }
  function scrub(e:PointerEvent<HTMLDivElement>) {
    if (e.button!==0) return
    const r=e.currentTarget.getBoundingClientRect()
    const to=(x:number)=>{
      const p=port.point((x-r.left)/r.width)
      if (Number.isFinite(p)) update({pin:p},false)
    }
    pause();setHover();snapshot()
    to(e.clientX)
    drag(e,m=>to(m.clientX))
  }
  const n=xTicks(w),pinned=port.fraction(view.pin)
  return <>
    <div className="axis"><span>{view.axis==='s'?'Baseline time':'Distance'}</span>
      <div title="Drag to scrub the pin, map and linked video" onPointerDown={scrub}>
        {pinned>=0&&pinned<=1&&<i className="cursor pin" style={{left:pinned*100+'%'}}/>}
        {Array.from({length:n+1},(_,i)=><span key={i} style={{left:i/n*100+'%',
        transform:'translateX('+(i===0?0:i===n?-100:-50)+'%)'}}>
        {(port.a+(port.b-port.a)*i/n).toFixed(view.axis==='s'||port.b-port.a<20?2:0)} {view.axis}</span>)}</div>
    </div>
    <div className="overview">
      <div><b>Full lap</b><small>{Math.round(lo*measuredLength(lap))} – {Math.round(hi*measuredLength(lap))} m</small></div>
      <div className="strip">
        <canvas ref={ref} aria-label="Lap overview" onPointerDown={down} onDoubleClick={reset}
          title="Drag to move · Pull either edge to zoom" onPointerMove={e=>{
            if (!e.buttons) e.currentTarget.style.cursor=grip(e.nativeEvent.offsetX)?'ew-resize':'grab'
          }}/>
        <div className="window" style={{left:lo*w,width:(hi-lo)*w}}/>
        <i className="cursor pin" style={{left:view.pin*w}}/>
        {hover&&<i className="cursor hover" style={{left:hover.p*w}}/>}
      </div>
    </div>
  </>
}

export function Graphs(props:Props) {
  const {view,base,update,snapshot}=props
  const port=useMemo(()=>viewport(base.data,view.span,view.axis),[base,view.span,view.axis])
  function resize(e:PointerEvent<HTMLDivElement>,i:number) {
    const panes=[...e.currentTarget.closest('.stack')!.querySelectorAll<HTMLElement>('.pane')]
    const sizes=panes.map(p=>p.offsetHeight)
    const total=sizes[i-1]+sizes[i]
    snapshot()
    drag(e,m=>{
      const above=clamp(sizes[i-1]+m.clientY-e.clientY,88,total-88)
      update({groups:view.groups.map((g,k)=>({...g,size:k===i-1?above:k===i?total-above:sizes[k]}))},false)
    })
  }
  return <>
    <div className="stack">
      {view.groups.flatMap((g,i)=>[
        i>0&&<div className="split" role="separator" key={'split'+i} onPointerDown={e=>resize(e,i)}/>,
        <Pane {...props} key={g.keys[0]} group={g} index={i} port={port}/>
      ])}
      {!view.groups.length&&<div className="no-graphs">Choose a channel in the sidebar to show its graph.</div>}
    </div>
    <Overview {...props} port={port}/>
  </>
}
