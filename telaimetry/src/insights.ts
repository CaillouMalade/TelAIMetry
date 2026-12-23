import {gapFor,lower,sample} from '../../src/core/analysis'
import {clock,display,type Span,type Trace} from './analysis'
import {atNative} from './sensors'

type Mark={speed:number;gear?:number}
type Result={trace:Trace;max:Mark;min:Mark}
type Problem={reason:string;trace:Trace}
const epsilon=1e-8

function gearAt(t:Trace,sec:number) {
  const l=t.data,key=l.gearId
  if (!key) return
  const sensor=t.samples?.[key]
  const gear=sensor?atNative(sensor,l.start+sec):
    l.values[key]?sample(l,sec,l.values[key],l.time,gapFor(l,key),true):NaN
  if (Number.isInteger(gear)&&gear>=0&&gear<=12) return gear
}

function range(t:Trace,span:Span,unit:string):Result|Problem {
  const l=t.data,s=t.samples?.speed,values=s?.values??l.values.speed,time=s?.time??l.time
  const missing=(reason:string)=>({reason,trace:t})
  if (!values||!t.signals.has('speed|km/h')) return missing('No comparable speed channel')
  const offset=s?l.start:0
  const start=clock(l,Math.min(...span))+offset,end=clock(l,Math.max(...span))+offset
  const gap=s?.limit??gapFor(l,'speed')
  const supported=(v:number)=>Number.isFinite(s?atNative(s,v):sample(l,v,values,l.time,gap))
  if (!supported(start)||!supported(end)) return missing('Speed gap in range')
  // Scan speed observations on this lap's clock. Do not use distance-only
  // fallback speed, sub-pixel resampling, or visual trace offsets.
  let max=-1,min=-1
  const first=lower(time,start-epsilon)
  for (let i=first;i<time.length&&time[i]<=end+epsilon;i++) {
    if (!Number.isFinite(values[i])||(i>first&&time[i]-time[i-1]>gap+epsilon))
      return missing('Speed gap in range')
    if (max<0||values[i]>values[max]) max=i
    if (min<0||values[i]<values[min]) min=i
  }
  if (max<0) return missing('Widen range to include speed samples')
  const mark=(i:number)=>({speed:Math.round(display(values[i],'km/h',unit)*10)/10,gear:gearAt(t,time[i]-offset)})
  return {trace:t,max:mark(max),min:mark(min)}
}

function leaders(results:Result[],key:'max'|'min') {
  const sorted=results.map(r=>({...r[key],trace:r.trace})).sort((a,b)=>b.speed-a.speed)
  const fastest=sorted.filter(r=>r.speed===sorted[0].speed)
  const margin=sorted.length>1&&fastest.length===1?Math.round((sorted[0].speed-sorted[1].speed)*10)/10:undefined
  return {fastest,margin}
}
export function insights(traces:Trace[],span:Span,units:Record<string,string>) {
  const unit=units['speed|km/h']==='mph'?'mph':'km/h'
  const results:Result[]=[]
  for (const trace of traces) {
    const result=range(trace,span,unit)
    if ('reason' in result) return result
    results.push(result)
  }
  if (!results.length) return
  return {unit,max:leaders(results,'max'),min:leaders(results,'min')}
}
