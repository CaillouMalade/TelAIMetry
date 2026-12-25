import {last,lower,timeDifference} from '../../src/core/analysis'
import {coverageIssue,isPressureTrace} from '../../src/core/evidence'
import type {Channel,Lap} from '../../src/core/model'
import {clamp,duration,progress,rangeDelta,signalKey,type Recording,type Trace} from './analysis'
import {crossingNoise,findCorners,lapPath,sameLine,segments,trackLine,
  type Path,type Segment,type TrackLine} from './corners'
import {atNative,native,type Native} from './sensors'

export type Missing='no-channel'|'several'|'gap'|'no-gps'|'timing-line'|'no-event'|'earlier'|'suspect'|'sensors'
export const reasons:Record<Missing,string>={
  'no-channel':'not recorded',several:'choose a brake channel',gap:'gap in the data','no-gps':'no GPS here',
  'timing-line':'crosses a timing line','no-event':'none found',earlier:'began before this segment',suspect:'reading outside the sensor range',
  sensors:'different sensors'
}
// lo and hi bound what the samples allow. They are not a confidence interval.
export type Reading={ok:true;value:number;lo:number;hi:number;at:number}|{ok:false;reason:Missing}
export const metrics=['time','brake','peak','release','slowing','slowest','throttle','exit'] as const
export type Metric=typeof metrics[number]
export type Cell=Record<Metric,Reading>
export type Row={trace:Trace;path?:Path;cells:Cell[];brake?:Channel;several:boolean;level?:number;exported:boolean}
export type Analysis={segments:Segment[];rows:Row[];line:TrackLine;noise:number[];assumed:boolean[]}
type Signal=Native&{exported:boolean}

const miss=(reason:Missing):Reading=>({ok:false,reason})
const bar:Record<string,number>={bar:1,psi:1/14.5037738,kpa:.01,mpa:10,pa:1e-5,mbar:.001}
export const pressureScale=(unit:string)=>bar[unit.trim().toLowerCase()]??NaN

export function signal(t:Trace,id:string):Signal|undefined {
  const s=t.samples?.[id]
  if (s) return {...s,exported:false}
  const l=t.data,values=l.values[id]
  if (!values) return
  // Slow sensors leave blank cells between readings. Judge gaps by the spacing
  // of the readings themselves, as for a logger's own clocks.
  const keep=[...values.keys()].filter(i=>Number.isFinite(values[i]))
  if (keep.length<2) return
  return {...native(Float64Array.from(keep,i=>l.start+l.time[i]),Float64Array.from(keep,i=>values[i])),exported:true}
}

// Only a pressure can say when the brakes were applied. A switch, a pedal
// position or a temperature with "brake" in its name cannot.
export function brakeChannels(channels:Channel[]) {
  return channels.filter(c=>Number.isFinite(pressureScale(c.unit))&&(isPressureTrace(c)||/frein/i.test(c.name))&&
    !/(?:^|[ _-])(?:switch|temp(?:erature)?|light|bias|balance|wear|status)(?:$|[ _-])/i.test(c.name))
}

type Crossing={lo:number;hi:number;at:number}
type Run={on?:Crossing;off?:Crossing;peak:number;earlier:boolean}
// Runs of samples at or above a level that last long enough to be deliberate.
// A gap ends a run and hides its edge.
function runs(s:Signal,level:number,quiet:number,from:number,to:number,least:number) {
  const {time,values,limit}=s,found:Run[]=[]
  const joined=(i:number)=>i>0&&time[i]-time[i-1]<=limit&&Number.isFinite(values[i-1])
  const cross=(i:number)=>time[i-1]+(time[i]-time[i-1])*(level-values[i-1])/(values[i]-values[i-1])
  const end=Math.min(time.length,lower(time,to)+1)
  for (let i=lower(time,from);i<end;i++) {
    if (!(values[i]>=level)) continue
    let a=i,b=i,peak=i
    while (joined(a)&&values[a-1]>=level&&time[a-1]>=from) a--
    while (b+1<time.length&&joined(b+1)&&values[b+1]>=level&&time[b+1]<=to+2) {b++;if (values[b]>values[peak]) peak=b}
    i=b
    if (b===a||time[b]-time[a]<least-1e-6) continue
    let on:Crossing|undefined,off:Crossing|undefined
    if (joined(a)&&values[a-1]<level) {
      // Pressure had started to rise somewhere after the last quiet sample.
      let k=a-1
      while (values[k]>quiet&&joined(k)&&time[a]-time[k-1]<.5) k--
      on={lo:time[k],hi:time[a],at:cross(a)}
    }
    if (b+1<time.length&&joined(b+1)&&values[b+1]<level) off={lo:time[b],hi:time[b+1],at:cross(b+1)}
    found.push({on,off,peak,earlier:joined(a)&&values[a-1]>=level})
  }
  return found
}
// Several applications before one corner: the hardest is the one that counts.
const hardest=(found:Run[],values:Float64Array)=>found.reduce((a,b)=>values[b.peak]>values[a.peak]?b:a)
function whole(s:Signal,from:number,to:number) {
  const a=lower(s.time,from),b=lower(s.time,to)
  if (!Number.isFinite(atNative(s,from))||!Number.isFinite(atNative(s,to))) return false
  for (let i=Math.max(1,a);i<=b&&i<s.time.length;i++)
    if (s.time[i]-s.time[i-1]>s.limit||!Number.isFinite(s.values[i])) return false
  return true
}
function lapValues(s:Signal,l:Lap) {
  const from=lower(s.time,l.start),to=lower(s.time,l.start+last(l.time)+1e-8)
  return {from,to}
}
function quantile(v:number[],q:number) {
  if (!v.length) return NaN
  v.sort((a,b)=>a-b)
  return v[Math.min(v.length-1,Math.floor(v.length*q))]
}
function levels(s:Signal,l:Lap,throttle?:Signal) {
  const {from,to}=lapValues(s,l),all:number[]=[],free:number[]=[]
  for (let i=from;i<to;i++) {
    if (!Number.isFinite(s.values[i])) continue
    all.push(s.values[i])
    if (throttle&&atNative(throttle,s.time[i])>=80) free.push(s.values[i])
  }
  const zero=free.length>=10?quantile(free,.5):quantile(all,.1)
  const rise=Math.max(2,.05*(quantile(all,.99)-zero))
  return {level:zero+rise,quiet:zero+rise/4}
}
// Deceleration from a short straight-line fit, sampled at each speed reading.
function slowingSignal(s:Signal,from:number,to:number):Signal {
  const time:number[]=[],values:number[]=[]
  for (let i=lower(s.time,from);i<s.time.length&&s.time[i]<=to;i++) {
    let n=0,t1=0,v1=0,tt=0,tv=0
    const c=s.time[i]
    for (let j=lower(s.time,c-.15-1e-6);j<s.time.length&&s.time[j]<=c+.15+1e-6;j++) {
      const t=s.time[j]-c,v=s.values[j]/3.6
      n++;t1+=t;v1+=v;tt+=t*t;tv+=t*v
    }
    const d=n*tt-t1*t1
    time.push(c);values.push(n>=3&&d>0?-(n*tv-t1*v1)/d/9.81:NaN)
  }
  return {time:Float64Array.from(time),values:Float64Array.from(values),step:false,limit:s.limit,exported:s.exported}
}

type Sensors={speed?:Signal;throttle?:Signal;brake?:Signal;several:boolean;limits?:{level:number;quiet:number}}
function measure(line:TrackLine,seg:Segment,index:number,count:number,searchFrom:number,path:Path|undefined,l:Lap,s:Sensors):Cell {
  const fail=(reason:Missing):Cell=>Object.fromEntries(metrics.map(m=>[m,miss(reason)])) as Cell
  if (!path) return fail('no-gps')
  // Laps from one timing line begin and end on it, whatever GPS says. That also
  // makes the segments add up to the recorded lap time.
  const own=sameLine(path)
  let from=!index&&own?{time:path.start,turn:0}:path.when(seg.from)
  let to=index===count-1&&own?{time:path.end,turn:0}:path.when(seg.to)
  if (!from||!to) return fail(own?'no-gps':'timing-line')
  // This lap's own timing line cuts the segment, so it has no time here. The
  // events on the corner's side of the cut can still be placed.
  const cut=to.time<=from.time
  if (cut) {
    const corner=path.when(seg.corners[0].start)
    if (corner?.turn===to.turn) from={time:path.start,turn:to.turn}
    else if (corner?.turn===from.turn) to={time:path.end,turn:from.turn}
    else return fail('timing-line')
  }
  // A gap inside the segment leaves the crossings, and so the time, intact.
  const cell=fail('no-event'),turn=to.turn*line.length
  const place=(t:number)=>path.at(t)-turn
  const reading=(c:Crossing):Reading=>{
    const value=place(c.at),lo=place(c.lo),hi=place(c.hi)
    return Number.isFinite(value+lo+hi)?{ok:true,value,lo,hi,at:c.at}:miss('no-gps')
  }
  const elapsed=to.time-from.time
  cell.time=cut?miss('timing-line'):{ok:true,value:elapsed,lo:elapsed,hi:elapsed,at:from.time}
  const {speed,throttle,brake,limits}=s
  const enter=path.when(seg.corners[0].start)?.time,leave=path.when(seg.corners[seg.corners.length-1].end)?.time
  let slow:number|undefined
  if (!speed) cell.slowest=cell.slowing=cell.exit=miss('no-channel')
  else {
    const v=atNative(speed,to.time)
    cell.exit=cut?miss('timing-line'):Number.isFinite(v)?{ok:true,value:v,lo:v,hi:v,at:to.time}:miss('gap')
    const a=Math.max(from.time,enter??from.time),b=Math.min(to.time,leave??to.time)
    if (!(b>a)||!whole(speed,a,b)) cell.slowest=cell.slowing=miss('gap')
    else {
      let k=-1
      for (let i=lower(speed.time,a);i<speed.time.length&&speed.time[i]<=b;i++) if (k<0||speed.values[i]<speed.values[k]) k=i
      if (k<0) cell.slowest=miss('gap')
      else {
        const near=Math.min(...[k-1,k+1].map(i=>speed.values[i]).filter(Number.isFinite))
        slow=speed.time[k]
        cell.slowest={ok:true,value:speed.values[k],lo:speed.values[k]-Math.max(0,near-speed.values[k])/2,hi:speed.values[k],at:slow}
      }
    }
  }
  const search=Math.max(path.start,Math.min(from.time,path.when(searchFrom)?.time??from.time))
  // A gap could hide the event itself, so none may lie before the slowest point.
  const until=slow??Math.min(to.time,path.when(seg.corners[seg.corners.length-1].apex)?.time??to.time)
  if (speed&&slow!==undefined) {
    if (!whole(speed,from.time,slow)) cell.slowing=miss('gap')
    else {
      const g=slowingSignal(speed,search,Math.min(slow+.3,path.end)),hit=runs(g,.3,.3,search,slow,.2)
      if (hit.length) {
        // The fit looks this far either way, so the onset is no sharper.
        const {on,earlier}=hardest(hit,g.values),blur=.15
        cell.slowing=on?reading({at:on.at,lo:Math.max(path.start,on.lo-blur),hi:on.hi+blur}):miss(earlier?'earlier':'gap')
      }
    }
  }
  if (!brake||!limits) cell.brake=cell.peak=cell.release=miss(s.several?'several':'no-channel')
  else {
    const a=lower(brake.time,search),b=lower(brake.time,until)
    let odd=false
    for (let i=a;i<b;i++) if (brake.values[i]<-5||brake.values[i]>400) odd=true
    if (odd) cell.brake=cell.peak=cell.release=miss('suspect')
    else if (!whole(brake,from.time,until)) cell.brake=cell.peak=cell.release=miss('gap')
    else {
      const hit=runs(brake,limits.level,limits.quiet,search,until,.1)
      if (hit.length) {
        const main=hardest(hit,brake.values)
        const k=main.peak,near=Math.max(...[k-1,k+1].map(i=>brake.values[i]).filter(Number.isFinite))
        const top=brake.values[k]
        cell.brake=main.on?reading(main.on):miss(main.earlier?'earlier':'gap')
        cell.release=main.off?reading(main.off):miss('gap')
        cell.peak={ok:true,value:top,lo:top,hi:top+Math.max(0,top-near)/2,at:brake.time[k]}
      }
    }
  }
  if (!throttle) cell.throttle=miss('no-channel')
  else if (slow!==undefined) {
    if (!whole(throttle,slow,to.time)) cell.throttle=miss('gap')
    else {
      const on=runs(throttle,20,20,search,to.time,.1).find(r=>!r.off||r.off.at>slow!)
      if (on?.on) cell.throttle=reading(on.on)
    }
  }
  return cell
}

export type Choices=Record<number,string|undefined>
export function analyse(recordings:Recording[],traces:Trace[],baseline:number,choices:Choices={}):Analysis|{reason:string} {
  const base=traces[baseline],home=recordings[base.source].session
  const line=trackLine(home,base.data)
  if (!line) return {reason:'Corners need GPS on at least 95% of the baseline lap. Measure a range on the graph instead.'}
  const corners=findCorners(line)
  if (!corners.length) return {reason:'No corners found on the baseline lap.'}
  const paths=traces.map(t=>lapPath(line,recordings[t.source].session,t.data))
  const baseSpeed=signal(base,'speed'),basePath=paths[baseline]
  if (!basePath) return {reason:'The baseline lap could not be placed on its own GPS line.'}
  const segs=segments(line,corners,s=>{
    const t=basePath.when(s)?.time
    return baseSpeed&&t!==undefined?atNative(baseSpeed,t):NaN
  })
  const noises=new Map<number,number>()
  const rows=traces.map((trace,r):Row=>{
    const {source,data}=trace,channels=brakeChannels(recordings[source].session.channels)
    if (!noises.has(source)) noises.set(source,crossingNoise(line,recordings[source].session))
    const chosen=channels.length===1?channels[0]:channels.find(c=>signalKey(c)===choices[source])
    const throttle=signal(trace,'throttle')
    let brake=chosen&&signal(trace,chosen.id)
    if (brake&&chosen) {
      const k=pressureScale(chosen.unit)
      if (k!==1) brake={...brake,values:brake.values.map(v=>v*k)}
    }
    const sensors:Sensors={speed:signal(trace,'speed'),throttle,brake,several:channels.length>1&&!chosen,
      limits:brake&&levels(brake,data,throttle)}
    return {trace,path:paths[r],brake:chosen,several:sensors.several,level:sensors.limits?.level,exported:!trace.samples,
      cells:segs.map((s,i)=>measure(line,s,i,segs.length,i?segs[i-1].corners.at(-1)!.end:0,paths[r],data,sensors))}
  })
  return {segments:segs,rows,line,noise:rows.map(r=>noises.get(r.trace.source)!),
    assumed:rows.map(r=>recordings[r.trace.source].session.laps.filter(l=>!l.invalid).length<4)}
}

export type Difference={ok:true;value:number;lo:number;hi:number;clear:boolean}|{ok:false;reason:Missing;mine:boolean}
// Yours minus the baseline's. "Clear" means every value the samples and the
// GPS noise allow falls on the same side of zero.
export function difference(a:Analysis,row:number,base:number,seg:number,metric:Metric):Difference {
  const yours=a.rows[row],theirs=a.rows[base],x=yours.cells[seg][metric],y=theirs.cells[seg][metric]
  if (!x.ok) return {ok:false,reason:x.reason,mine:true}
  if (!y.ok) return {ok:false,reason:y.reason,mine:false}
  const apart=yours.trace.source!==theirs.trace.source
  if (metric==='peak'&&apart) return {ok:false,reason:'sensors',mine:true}
  const value=timeDifference(x.value,y.value)
  let spare=0
  if (metric==='time') spare=resolution(a,row,base,seg)
  else if (metric==='slowest'||metric==='exit') spare=apart?1:.5 // km/h
  else if (metric==='peak') spare=.5 // bar
  else spare=2*Math.hypot(a.noise[row],a.noise[base])+(apart?3:0) // m
  const lo=x.lo-y.hi-spare,hi=x.hi-y.lo+spare
  return {ok:true,value,lo,hi,clear:lo>0||hi<0}
}
// Smallest segment time GPS can tell apart: two standard deviations of the
// crossing noise at each end, at the speed the baseline crosses it.
export function resolution(a:Analysis,row:number,base:number,seg:number) {
  const {segments:s,rows}=a,path=rows[base].path!,ends:number[]=[]
  const pace=(station:number)=>{
    const w=.2,t=path.when(station)?.time
    if (t===undefined) return NaN
    const lo=Math.max(path.start,t-w),hi=Math.min(path.end,t+w)
    return (hi-lo)/(path.at(hi)-path.at(lo))
  }
  const same=rows[row].path&&sameLine(rows[row].path!)
  if (seg||!same) ends.push(pace(s[seg].from))
  if (seg<s.length-1||!same) ends.push(pace(s[seg].to))
  const sum=ends.reduce((n,p)=>n+(Number.isFinite(p)?p*p:0),0)
  const apart=rows[row].trace.source!==rows[base].trace.source
  return Math.max(.001,2*Math.sqrt((a.noise[row]**2+a.noise[base]**2)*sum)+
    // A constant GPS offset between receivers cancels except where speed differs.
    (apart&&ends.length===2&&Number.isFinite(ends[0]+ends[1])?3*Math.abs(ends[0]-ends[1]):0))
}
// The same corner by lap percentage, as the delta graph shows it.
export function graphDelta(a:Analysis,row:number,base:number,seg:number) {
  const span=lapSpan(a,base,seg)
  return span?rangeDelta(a.rows[row].trace.data,a.rows[base].trace.data,span):NaN
}
export function lapSpan(a:Analysis,base:number,seg:number):[number,number]|undefined {
  const s=a.segments[seg],{path,trace}=a.rows[base]
  if (!path) return
  const from=seg?path.when(s.from)?.time:path.start,to=seg<a.segments.length-1?path.when(s.to)?.time:path.end
  if (from===undefined||to===undefined||to<=from) return
  return [fraction(trace.data,from),fraction(trace.data,to)]
}
export const fraction=(l:Lap,time:number)=>progress(l,clamp(time-l.start,0,duration(l)))

// Every place in a corner is read as metres from an apex, the next one after
// the baseline's event, so two laps always share the same reference.
export function apexFor(a:Analysis,base:number,seg:number,metric:Metric) {
  const {corners}=a.segments[seg],r=a.rows[base].cells[seg][metric]
  return (corners.find(c=>r.ok&&c.apex>=r.value)??corners[metric==='throttle'?corners.length-1:0]).apex
}
// The place metric both laps support. Without two brake pressures it is where
// the speed starts to fall, which is not a brake point and is never called one.
export const onset=(a:Analysis,row:number,base:number):Metric=>
  [row,base].every(i=>a.rows[i].brake||a.rows[i].several)?'brake':'slowing'

// Say a shared fact once. Name the lap only when the two differ.
const together=(facts:string[][])=>[...new Set(facts.filter(([,text])=>text).map(([label,text])=>
  facts.every(f=>f[1]===text)?text:label+': '+text))]
// What limits a comparison of one corner, in the order it matters.
export function evidence(a:Analysis,row:number,base:number,seg:number):string[] {
  const x=a.rows[row],y=a.rows[base],apart=x.trace.source!==y.trace.source,out:string[]=[]
  const time=difference(a,row,base,seg,'time'),start=onset(a,row,base)
  if (row!==base&&time.ok) {
    const least=resolution(a,row,base,seg),graph=graphDelta(a,row,base,seg)
    out.push('Time differences under '+least.toFixed(3)+' s are within GPS noise here.')
    if (Math.abs(graph-time.value)>least) out.push('The delta graph shows '+(graph<0?'−':'+')+Math.abs(graph).toFixed(3)+
      ' s here because it matches laps by distance %. This table matches places on the track.')
  }
  // Paired with itself, a lap still reports its own coverage.
  const issue=coverageIssue(x.trace.data,y.trace.data)
  if (issue) out.push(issue)
  if (x.path&&!sameLine(x.path)) out.push('The timing lines are '+Math.round(Math.abs(x.path.offset))+' m apart. A segment they cut has no time.')
  const names=[start,'slowest','throttle','peak','release'] as const
  const what:Partial<Record<Metric,string>>={brake:'brake point',slowing:'start of slowing',slowest:'slowest point',throttle:'throttle',peak:'peak pressure',release:'brake release'}
  for (const r of row===base?[y]:[x,y]) for (const m of names) {
    const c=r.cells[seg][m]
    if (c.ok||start==='slowing'&&(m==='peak'||m==='release')||c.reason==='no-event'&&m!==start) continue
    out.push(r.trace.label+' '+what[m]+': '+reasons[c.reason]+'.')
  }
  if (start==='slowing') out.push('Slowing starts where the speed falls by 0.3 g or more. Lifting off can do that too.')
  else out.push(...together([y,x].map(r=>[r.trace.label,r.brake&&r.level!==undefined?
    r.brake.name+' counts as applied above '+r.level.toFixed(1)+' bar.':''])))
  out.push(...together([base,row].map(i=>[a.rows[i].trace.label,'GPS places a crossing within about '+a.noise[i].toFixed(1)+' m'+
    (a.assumed[i]?', assumed because there are fewer than four laps.':'.')])))
  if (apart) out.push('Two recordings: 3 m is allowed for different GPS receivers, and peak pressure is not compared.')
  if (x.exported||y.exported) out.push('CSV rows can repeat or smooth a slower sensor, so its true limits may be wider.')
  out.push('Any delay between GPS and the sensors is not corrected. Tyres, fuel, traffic and weather are not recorded.')
  return out
}
