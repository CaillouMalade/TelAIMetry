import {useLayoutEffect,useMemo,useRef,useState} from 'react'
import {ChevronLeft,ChevronRight,X} from 'lucide-react'
import {signed} from '../../src/core/analysis'
import {display,roleName,signalKey,type Recording,type Trace,type View,type viewport} from './analysis'
import {apexFor,brakeChannels,difference,evidence,fraction,lapSpan,onset,reasons,
  type Analysis,type Choices,type Difference,type Metric,type Reading} from './braking'

const speedKey='speed|km/h'
const sign=(v:number,digits:number)=>(+v.toFixed(digits)===0?'':v<0?'−':'+')+Math.abs(v).toFixed(digits)
// A difference the evidence cannot separate from zero is marked, not hidden.
const shown=(d:Difference,digits:number,scale=1)=>d.ok?(d.clear?'':'≈')+sign(d.value*scale,digits):'—'
const why=(d:Difference,unit:string,digits:number,scale=1)=>!d.ok?(d.mine?'This lap: ':'Baseline: ')+reasons[d.reason]:
  sign(d.lo*scale,digits)+' to '+sign(d.hi*scale,digits)+' '+unit+(d.clear?'':' · too close to call')

interface StripProps {
  analysis:Analysis;base:number;row:number;port:ReturnType<typeof viewport>
  active?:string;select:(index:number)=>void
}
export function CornerStrip({analysis,base,row,port,active,select}:StripProps) {
  const ref=useRef<HTMLDivElement>(null),[width,setWidth]=useState(0)
  useLayoutEffect(()=>{
    const el=ref.current!,measure=()=>setWidth(el.clientWidth),watch=new ResizeObserver(measure)
    watch.observe(el);measure()
    return ()=>watch.disconnect()
  },[])
  const spans=useMemo(()=>analysis.segments.map((_,i)=>lapSpan(analysis,base,i)),[analysis,base])
  return <div className="corner-strip"><span title="Found from the baseline lap's GPS line">Corners</span>
    <div ref={ref}>{analysis.segments.map((s,i)=>{
      const span=spans[i]
      if (!span||!width) return
      const a=Math.max(0,port.fraction(span[0])*width),b=Math.min(width,port.fraction(span[1])*width),w=b-a
      if (!(w>=3)) return
      const d=row===base?undefined:difference(analysis,row,base,i,'time')
      const loss=d?.ok?shown(d,2):undefined
      return <button key={s.id} style={{left:a,width:w}} aria-pressed={active===s.id} onClick={()=>select(i)}
        aria-label={'Corner '+s.label+(loss?', '+loss+' s':'')}
        title={s.label+(d?' · '+(d.ok?signed(d.value)+' s · ':'')+why(d,'s',3):'')+' · Click to focus, again to return'}>
        {w>=s.label.length*7&&<b>{s.label}</b>}
        {loss&&w>=s.label.length*7+44&&<span className={d?.ok&&d.clear?'':'unclear'} style={{color:d?.ok&&d.clear?analysis.rows[row].trace.color:undefined}}>{loss}</span>}
      </button>
    })}</div>
  </div>
}

interface PanelProps {
  analysis:Analysis|{reason:string};recordings:Recording[];view:View;traces:Trace[];base:number;row:number
  compare:(label:string)=>void;active?:string;select:(index:number)=>void;close:()=>void
  choices:Choices;choose:(source:number,key?:string)=>void;pin:(p:number)=>void
}
export function Corners({analysis,recordings,view,traces,base,row,compare,active,select,close,choices,choose,pin}:PanelProps) {
  const others=traces.filter((_,i)=>i!==base),alone=!others.length
  const picks=[...new Set(traces.map(t=>t.source))].map(source=>({source,channels:brakeChannels(recordings[source].session.channels)}))
    .filter(p=>p.channels.length>1)
  const head=<>
    <div className="corner-head">
      <span>{alone?'Tick another lap to compare.':<>
        {others.length>1?<select aria-label="Compared lap" value={traces[row].label} onChange={e=>compare(e.target.value)}>
          {others.map(t=><option key={t.label}>{t.label}</option>)}</select>:<b style={{color:traces[row].color}}>{traces[row].label}</b>}
        {' '}against <b style={{color:traces[base].color}}>{traces[base].label}</b></>}</span>
      <small title="Corner and brake positions have not been checked against a reference tool">Beta</small>
    </div>
    {picks.map(({source,channels})=><label className="corner-head" key={source}>
      <span>{roleName(view.panels.indexOf(source))} brake</span>
      <select aria-label={'Brake channel for '+roleName(view.panels.indexOf(source))} value={choices[source]??''}
        onChange={e=>choose(source,e.target.value||undefined)}>
        <option value="">Choose a channel</option>
        {channels.map(c=><option key={signalKey(c)} value={signalKey(c)}>{c.name}</option>)}</select>
    </label>)}
  </>
  if ('reason' in analysis) return <div className="corners">{head}<p>{analysis.reason}</p></div>
  const start=onset(analysis,row,base),mph=view.units[speedKey]==='mph'
  const rate=mph?display(1,'km/h','mph'):1,unit=mph?'mph':'km/h'
  const index=analysis.segments.findIndex(s=>s.id===active),segment=analysis.segments[index]
  const columns:[Metric,number,string,number][]=[['time',2,'s',1],[start,0,'m',1],['slowest',1,unit,rate],['throttle',0,'m',1]]
  return <div className="corners">{head}
    <table>
      <thead><tr><th>Corner</th><th title="Time lost (+) or gained (−) in this segment">Time s</th>
        <th title={(start==='brake'?'Brakes':'Starts slowing')+' earlier (−) or later (+)'}>{start==='brake'?'Brakes':'Slows'} m</th>
        <th title={'Slowest speed in the corner, '+unit}>Vmin</th><th title="Back on throttle earlier (−) or later (+)">Thr. m</th></tr></thead>
      <tbody>{analysis.segments.map((s,i)=><tr key={s.id} className={i===index?'selected':''} onClick={()=>select(i)}>
        <th><button aria-pressed={i===index} onClick={e=>{e.stopPropagation();select(i)}}>{s.label}</button></th>
        {columns.map(([m,digits,u,scale])=>{
          if (alone) {
            const c=analysis.rows[base].cells[i][m]
            const v=!c.ok?'—':m==='slowest'?(c.value*scale).toFixed(1):m==='time'?c.value.toFixed(2):sign(c.value-apexFor(analysis,base,i,m),0)
            return <td key={m} title={c.ok?m==='time'||m==='slowest'?u:'Metres from the apex':reasons[c.reason]}>{v}</td>
          }
          const d=difference(analysis,row,base,i,m)
          return <td key={m} className={d.ok&&d.clear?'clear':''} title={why(d,u,m==='time'?3:digits,scale)}>{shown(d,digits,scale)}</td>
        })}
      </tr>)}</tbody>
    </table>
    {segment?<Detail {...{analysis,row,base,index,start,rate,unit,pin,select,close,alone}}/>:
      <p>Click a corner to focus it. Page Up and Page Down step through them.{!alone&&' ≈ marks a difference too close to call.'}</p>}
  </div>
}

function Detail({analysis,row,base,index,start,rate,unit,pin,select,close,alone}:{
  analysis:Analysis;row:number;base:number;index:number;start:Metric;rate:number;unit:string
  pin:(p:number)=>void;select:(i:number)=>void;close:()=>void;alone:boolean
}) {
  const s=analysis.segments[index],laps=alone?[base]:[base,row],braked=start==='brake'
  const rows:[Metric,string,string,number,number][]=[
    ['time','Segment time','s',3,1],[start,braked?'Brakes on':'Slowing starts','m',0,1],
    ...(braked?[['peak','Peak pressure','bar',1,1],['release','Brakes off','m',0,1]] as [Metric,string,string,number,number][]:[]),
    ['slowest','Slowest',unit,1,rate],['throttle','Throttle 20%','m',0,1],['exit','Segment exit',unit,1,rate]]
  const text=(m:Metric,c:Reading,digits:number,u:string,scale:number)=>!c.ok?'—':
    u==='m'?sign(c.value-apexFor(analysis,base,index,m),digits):(c.value*scale).toFixed(digits)
  return <section className="corner-detail" aria-label={'Corner '+s.label}>
    <div className="corner-head">
      <b>{s.label}</b><span>{s.corners.map(c=>c.direction).join(', ')} · {Math.round(s.to-s.from)} m</span>
      <button title="Previous corner (Page Up)" disabled={!index} onClick={()=>select(index-1)}><ChevronLeft/></button>
      <button title="Next corner (Page Down)" disabled={index===analysis.segments.length-1} onClick={()=>select(index+1)}><ChevronRight/></button>
      <button title="Return to the previous zoom (Escape)" onClick={close}><X/></button>
    </div>
    <table>
      <thead><tr><th>m from apex</th>{laps.map(i=><th key={i} style={{color:analysis.rows[i].trace.color}}>{analysis.rows[i].trace.label}</th>)}
        {!alone&&<th>Difference</th>}</tr></thead>
      <tbody>{rows.map(([m,label,u,digits,scale])=>{
        const d=difference(analysis,row,base,index,m)
        return <tr key={m}><th>{label}{u!=='m'&&<small> {u}</small>}</th>
          {laps.map(i=>{
            const c=analysis.rows[i].cells[index][m]
            return <td key={i}>{c.ok?<button title={'Move the pin here'+(c.hi-c.lo>.05?' · '+(u==='m'?'between '+
              [c.lo,c.hi].map(v=>sign(v-apexFor(analysis,base,index,m),1)).join(' and ')+' m':
              [c.lo,c.hi].map(v=>(v*scale).toFixed(1)).join(' to ')+' '+u):'')}
              onClick={()=>pin(fraction(analysis.rows[i].trace.data,c.at))}>{text(m,c,digits,u,scale)}</button>:
              <span title={reasons[c.reason]}>—</span>}</td>
          })}
          {!alone&&<td className={d.ok?d.clear?'clear':'':'none'}>{shown(d,digits,scale)}
            <small>{d.ok?[d.lo,d.hi].map(v=>sign(v*scale,Math.min(2,digits))||'0').join(' to '):reasons[d.reason]}</small></td>}
        </tr>
      })}</tbody>
    </table>
    <details open><summary>Evidence and limits</summary>
      <ul>{evidence(analysis,row,base,index).map(t=><li key={t}>{t}</li>)}</ul></details>
  </section>
}
