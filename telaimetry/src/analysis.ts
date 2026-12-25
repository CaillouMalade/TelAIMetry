import {channel,last,measuredLength,sample,signed,suggestLaps,timeDifference} from '../../src/core/analysis'
import type {Channel,Lap} from '../../src/core/model'
import type {Format} from './reader'
import type {Entry,SessionData} from './catalog'
import {atNative} from './sensors'

export type FileInfo={
  id:string; name:string; format:Format|'mov'|'mp4'|'m4v'; movie:boolean
  probe?:{codec?:string;fps?:number}|null
}
export type Recording={
  file:FileInfo;entry?:Entry;session:SessionData;byNumber:Map<number,Lap>;signals:Map<string,Channel>
}
export type Role=0|1
export type Pick={source:number;lap:number;color:string}
export type Trace=Pick & {data:Lap;label:string;signals:Map<string,Channel>;samples?:SessionData['samples']}
export type Span=[number,number]
export type Group={keys:string[];size:number}
export type Shift={source:number;lap:number;key:string;value:number;unit:'m'|'ms'}
export type View={
  panels:[number|null,number|null];picks:Pick[];baseline:number;groups:Group[];units:Record<string,string>
  shifts:Shift[];axis:'m'|'s';pin:number;span:Span;map:{x:number;y:number;zoom:number;follow?:boolean|null}
  sizes:{sidebar:number;track:number;mine:number;reference:number;video:number}
  folds:[boolean,boolean,boolean];tips:boolean
  video:{source:number;offset:number;fps:number;linked:boolean;open:boolean}
}
export type Update=(changes:Partial<View>,remember?:boolean)=>void
export const palette=['#115fcb','#cc461e','#00816b','#893ca9','#966400','#bd277d']
export const delta='Δ'
export const fit={x:0,y:0,zoom:1,follow:false}
export const follow={x:0,y:0,zoom:4,follow:true}
export const clamp=(n:number,min=0,max=1)=>Math.max(min,Math.min(max,n))
export const roleName=(role:number)=>role===1?'Reference':'My laps'
export const sourceName=(source:number,panels?:View['panels'])=>
  (panels?panels.indexOf(source):source)===1?'Ref':'My'
export const tag=(source:number,lap:number,panels?:View['panels'])=>sourceName(source,panels)+' · L'+lap
export const sessionColor=(entry:Entry)=>entry.color||palette[(entry.id-1)%palette.length]
function nextColor(picks:Pick[],preferred?:string) {
  const free=(c:string)=>picks.every(p=>p.color.toLowerCase()!==c.toLowerCase())
  // A custom session swatch can be only a few shades from a palette colour.
  // Keep additional laps distinguishable without recolouring any existing lap.
  const rgb=(c:string)=>[1,3,5].map(i=>parseInt(c.slice(i,i+2),16))
  const used=picks.map(p=>rgb(p.color))
  const distinct=(c:string)=>{
    const [r,g,b]=rgb(c)
    return used.every(([x,y,z])=>Math.hypot(r-x,g-y,b-z)>=80)
  }
  const options=preferred?[preferred,...palette]:palette
  return options.find(distinct)??options.find(free)??palette[0]
}
export const signalKey=({id,unit}:Channel)=>id+'|'+unit
export const duration=(l:Lap)=>last(l.time)
export const clock=(l:Lap,p:number)=>sample(l,last(l.distance)*p)
export const progress=(l:Lap,seconds:number)=>sample(l,seconds,l.distance,l.time)/last(l.distance)
export const axis=(l:Lap,p:number,unit:View['axis'])=>unit==='s'?clock(l,p):p*measuredLength(l)
export const inverse=(l:Lap,x:number,unit:View['axis'])=>unit==='s'?progress(l,clamp(x,0,duration(l))):clamp(x/measuredLength(l))
export const videoTime=(l:Lap,p:number,offset:number)=>l.start+clock(l,p)+offset
export const videoPin=(l:Lap,t:number,offset:number)=>{
  const elapsed=t-offset-l.start
  return elapsed< -1e-6||elapsed>duration(l)+1e-6?NaN:progress(l,clamp(elapsed,0,duration(l)))
}

// Move by whole frames from the frame on screen. Seek to the middle of the
// target frame, clear of rounding at either edge, but report its own timestamp.
export function frameStep(shown:number,sign:number,fps:number,end:number) {
  const frame=clamp(shown+sign/fps,0,end)
  return {frame,seek:Math.min(frame+.5/fps,end)}
}

export function recording(file:FileInfo,session:SessionData):Recording {
  return {file,session,byNumber:new Map(session.laps.map(l=>[l.number,l])),
    signals:new Map(session.channels.map(c=>[signalKey(c),c]))}
}
export function catalogFor(recordings:Recording[]) {
  const items=new Map<string,Channel>([[delta,{id:delta,name:'Time delta',unit:'s'}]])
  for (const r of recordings) for (const [k,c] of r.signals) {
    if (!items.has(k)) items.set(k,c)
  }
  return items
}
function addPreferred(picks:Pick[],r:Recording,source:number) {
  const lap=suggestLaps(r.session.laps).a.number
  const color=nextColor(picks,r.entry?sessionColor(r.entry):palette[source])
  picks.push({source,lap,color})
}
export function initialView(recordings:Recording[],movie?:FileInfo,role:Role=0):View {
  const panels:View['panels']=[null,null]
  const picks:Pick[]=[]
  recordings.forEach((r,i)=>{
    panels[recordings.length===2?i:role]=i
    addPreferred(picks,r,i)
  })
  const items=[...catalogFor(recordings)]
  const keys=[delta,'speed','throttle','brake','rpm','gear','alt']
    .map(id=>items.find(([,c])=>c.id===id)?.[0]).filter((k):k is string=>!!k).slice(0,5)
  if (keys.length===1) keys.push(...items.slice(1,5).map(([k])=>k))
  return {
    panels,picks,baseline:0,groups:keys.map(k=>({keys:[k],size:1})),
    units:{},shifts:[],axis:'m',pin:0,span:[0,1],map:follow,
    sizes:{sidebar:268,track:176,mine:130,reference:130,video:220},
    folds:[false,false,false],tips:false,
    video:{source:0,offset:0,fps:movie?.probe?.fps||30,linked:false,open:!!movie}
  }
}
export function tracesFor(recordings:Recording[],picks:Pick[],panels?:View['panels']):Trace[] {
  return picks.map(p=>{
    const r=recordings[p.source],data=r?.byNumber.get(p.lap)
    if (!data||data.invalid) throw Error('A selected lap is unavailable. Reopen the recordings.')
    return {...p,data,signals:r.signals,samples:r.session.samples,label:tag(p.source,p.lap,panels)}
  })
}
export function validateView(recordings:Recording[],view:View) {
  const keys=catalogFor(recordings),traces=tracesFor(recordings,view.picks)
  const names=view.groups.flatMap(g=>g.keys)
  if (!traces[view.baseline]||view.panels.filter(i=>i!==null).length!==recordings.length||
      recordings.some((_,i)=>!view.panels.includes(i))||names.some(k=>!keys.has(k))||
      new Set(names).size!==names.length||new Set(traces.map(t=>t.label)).size!==traces.length)
    throw Error('The saved layout no longer matches these recordings.')
  return view
}
export function choose(view:View,panel:number,lap:number,mode:'replace'|'toggle'|'baseline',preferred?:string):Partial<View> {
  const source=view.panels[panel],picks=view.picks.slice()
  if (source===null) throw Error('Open a recording in this lap list first.')
  const found=picks.findIndex(p=>p.lap===lap&&p.source===source)
  let baseline=view.baseline
  if (found>=0) {
    if (mode==='baseline') baseline=found
    if (mode==='toggle'&&picks.length>1) {
      picks.splice(found,1)
      if (baseline===found) baseline=0
      else if (baseline>found) baseline--
    }
  } else {
    const index=mode==='replace'?picks.findIndex(p=>p.source===source):-1
    if (index>=0) picks[index]={source,lap,color:picks[index].color}
    else {
      if (picks.length===palette.length) throw Error('Uncheck a lap first. Up to six can be visible.')
      const color=nextColor(picks,preferred)
      picks.push({source,lap,color})
      if (mode==='baseline') baseline=picks.length-1
    }
  }
  return {picks,baseline}
}

export type ComparisonState={recordings:Recording[];view:View;movie?:FileInfo}
const same=(a:Recording,b:Recording)=>a.entry&&b.entry?a.entry.id===b.entry.id:a.file.id===b.file.id

// Array positions are compact references in a saved comparison. Always map
// them by recording identity when replacing a slot, never by lap number.
export function assign(before:ComparisonState,incoming:Recording[],role?:Role,video?:FileInfo):ComparisonState {
  const {recordings:prior,view:old}=before
  if (!incoming.length) {
    if (!video||!prior.length) throw Error('Open telemetry before adding an onboard video.')
    return {...before,movie:video,view:{...old,video:{...initialView([],video).video,source:old.picks[old.baseline].source}}}
  }
  if (incoming.length>2||incoming.length===2&&same(incoming[0],incoming[1]))
    throw Error('Choose two different recordings. For laps from the same file, tick both laps in one list.')
  if (!prior.length) return {recordings:incoming,movie:video,view:initialView(incoming,video,role)}
  const panels:View['panels']=[...old.panels]
  const recordings=prior.slice()
  if (incoming.length===2) {
    panels[0]=0;panels[1]=1
    incoming.forEach((r,i)=>{recordings[i]=prior.find(p=>same(p,r))??r})
  } else {
    const existing=prior.findIndex(r=>same(r,incoming[0]))
    const dest=role??(panels[0]===null?0:1)
    if (existing>=0) {
      if (role!==undefined&&panels[role]!==existing)
        throw Error('This session is already open in '+roleName(panels.indexOf(existing))+'. Tick another lap there or choose a different recording.')
      return video?assign(before,[],undefined,video):before
    }
    const slot=panels[dest]??prior.length
    recordings[slot]=incoming[0]
    panels[dest]=slot
  }
  const remap=prior.map(r=>recordings.findIndex(next=>same(r,next)))
  if (!remap.some(i=>i>=0)) return {recordings,movie:video,view:initialView(recordings,video,role??(panels[0]===null?1:0))}
  const picks=old.picks.filter(p=>remap[p.source]>=0).map(p=>({...p,source:remap[p.source]}))
  for (const [i,r] of recordings.entries()) if (!remap.includes(i)) {
    // A full overlay must not evict one of the user's selected laps.
    if (picks.length<palette.length) addPreferred(picks,r,i)
  }
  const was=old.picks[old.baseline],mapped=remap[was.source]
  const replacement=panels[old.panels.indexOf(was.source)]
  const baseline=Math.max(0,picks.findIndex(p=>mapped>=0?p.source===mapped&&p.lap===was.lap:p.source===replacement))
  const signals=catalogFor(recordings)
  const groups=old.groups.map(g=>({...g,keys:g.keys.filter(k=>signals.has(k))})).filter(g=>g.keys.length)
  const shifts=old.shifts.filter(s=>remap[s.source]>=0).map(s=>({...s,source:remap[s.source]}))
  const folds=[...old.folds] as View['folds']
  panels.forEach((i,p)=>{if (i!==null&&!remap.includes(i)) folds[p]=false})
  const movie=video??before.movie
  const videoSource=remap[old.video.source]
  const sync=!video&&videoSource>=0?{...old.video,source:videoSource}:
    {...initialView([],movie).video,source:picks[baseline].source}
  return {recordings,movie,view:{...old,panels,picks,baseline,groups,shifts,folds,video:sync}}
}

export function windowAt(p:number,size:number,fraction=.5):Span {
  size=clamp(size,.001,1)
  const start=clamp(p-size*fraction,0,1-size)
  return [start,start+size]
}
export function viewport(l:Lap,span:Span,unit:View['axis']) {
  const [a,b]=span.map(p=>axis(l,p,unit))
  const full=axis(l,1,unit)
  const point=(fraction:number)=>inverse(l,a+clamp(fraction)*(b-a),unit)
  const fraction=(p:number)=>(axis(l,p,unit)-a)/(b-a)
  function change(factor:number,anchor:number,pan=0):Span {
    const size=clamp((b-a)*factor,full*.001,full)
    const start=clamp(a+(b-a-size)*anchor+pan*(b-a),0,full-size)
    const lo=inverse(l,start,unit),hi=inverse(l,start+size,unit)
    return hi>lo && Number.isFinite(lo+hi)?[lo,hi]:span
  }
  return {point,fraction,change,a,b}
}

export const conversions:[string,string,number,number][]=[
  ['km/h','mph',1/1.609344,0],['bar','psi',14.5037738,0],['m','ft',3.2808399,0],
  ['°C','°F',1.8,32],['kPa','psi',.14503774,0],['mm','in',1/25.4,0],['m/s','ft/s',3.2808399,0]
]
export function conversion(unit:string) {
  return conversions.find(([a,b])=>unit===a||unit===b)
}
export function display(v:number,from:string,to?:string) {
  if (!to || from===to) return v
  const pair=conversions.find(([a,b])=>a===from&&b===to||b===from&&a===to)
  if (!pair) return NaN
  const [a,,factor,bias]=pair
  return from===a?v*factor+bias:(v-bias)/factor
}
export function format(v:number,c:Channel) {
  if (!Number.isFinite(v)) return '—'
  if (c.id===delta) return signed(v)
  return v.toFixed(['gear','rpm','gps_sat','gps_fix','gps_week'].includes(c.id)||c.unit==='ms'?0:
    ['lat','lon'].includes(c.id)?6:['V','g'].includes(c.unit)?3:['bar','deg/s','m/s'].includes(c.unit)||c.id==='brake'?2:1)
}

export const matches=(s:Shift,p:Pick|Shift,k:string)=>s.source===p.source&&s.lap===p.lap&&s.key===k
export function withShift(shifts:Shift[],next:Shift) {
  const result=shifts.filter(s=>!matches(s,next,next.key))
  if (Number.isFinite(next.value)&&next.value) result.push(next)
  return result
}

// The full lap always shows the gap to zero. A zoomed view follows the compared
// laps, but never magnifies less than a twentieth of a second into a trend.
export function deltaRange(min:number,max:number,local:boolean):Span {
  if (!local) return [Math.min(min,0),Math.max(max,0)]
  if (max-min>=.05) return [min,max]
  const middle=(min+max)/2
  return [middle-.025,middle+.025]
}
// Time gained (negative) or lost by a trace inside a range, against the baseline.
export const rangeDelta=(t:Lap,base:Lap,[a,b]:Span)=>
  timeDifference(clock(t,b)-clock(t,a),clock(base,b)-clock(base,a))

// Resolve offsets once per curve. Alignment is visual only. It never
// changes the baseline clock, GPS, delta, pin, or video calibration.
function offsets(t:Trace,k:string,view:PickView) {
  let metres=0,ms=0
  for (const s of view.shifts) if (matches(s,t,k)||matches(s,t,'*')) {
    if (s.unit==='m') metres+=s.value
    else ms+=s.value
  }
  return {shift:metres/measuredLength(t.data),ms,unit:view.units[k]}
}
export function curve(t:Trace,base:Trace,k:string,view:PickView) {
  const c=t.signals.get(k),l=t.data
  if (k===delta) return (p:number)=>timeDifference(clock(l,p),clock(base.data,p))
  if (!c) return ()=>NaN
  const {shift,ms,unit}=offsets(t,k,view)
  const native=t.samples?.[c.id]
  return (p:number)=>{
    const d=(p-shift)*last(l.distance)
    if (d<0||d>last(l.distance)) return NaN
    const elapsed=ms?sample(l,d)-ms/1000:undefined
    if (native) {
      const time=elapsed??sample(l,d)
      return time<0||time>duration(l)?NaN:display(atNative(native,l.start+time),c.unit,unit)
    }
    return display(channel(l,d,c.id,elapsed),c.unit,unit)
  }
}
// Draw observed knots, including single samples and peaks narrower than a
// pixel. A long interval breaks the path even when zoomed out to a full lap.
export function observations(t:Trace,k:string,view:PickView) {
  const c=t.signals.get(k),l=t.data
  const s=c&&t.samples?.[c.id]
  if (!s||!c) return
  const {shift,ms,unit}=offsets(t,k,view)
  const points:Observation[]=[]
  const start=l.start,end=start+duration(l)
  let i=0,b=s.time.length
  while (i<b) {
    const m=(i+b)>>>1
    if (s.time[m]<start-1e-8) i=m+1
    else b=m
  }
  let previous=-Infinity
  for (;i<s.time.length&&s.time[i]<=end+1e-8;i++) {
    const sec=s.time[i]-start+ms/1000
    if (sec< -1e-8||sec>duration(l)+1e-8) continue
    const p=progress(l,clamp(sec,0,duration(l)))+shift
    const v=display(s.values[i],c.unit,unit)
    if (!Number.isFinite(p+v)||p<0||p>1) {previous=-Infinity;continue}
    points.push({p,v,join:s.time[i]-previous<=s.limit})
    previous=s.time[i]
  }
  return {points,step:s.step}
}
// Keep the first, lowest, highest and last observation of each pixel column.
// Edges are ascending lap positions. Gaps, single samples and narrow peaks
// survive, and one neighbour either side carries the line past the viewport.
export type Observation={p:number;v:number;join:boolean}
export function reduce(points:Observation[],edges:Float64Array):Observation[] {
  const end=edges.length-1
  const seek=(x:number,after:boolean)=>{
    let i=0,b=points.length
    while (i<b) {
      const m=(i+b)>>>1
      if (points[m].p<x||after&&points[m].p===x) i=m+1
      else b=m
    }
    return i
  }
  const from=Math.max(0,seek(edges[0],false)-1),to=Math.min(points.length,seek(edges[end],true)+1)
  if (to-from<=4*end) return points.slice(from,to)
  const out:Observation[]=[]
  let col=0
  for (let i=from,j=i;i<to;i=j) {
    const {p}=points[i]
    while (col<end&&p>=edges[col+1]) col++
    const limit=p<edges[0]?edges[0]:col<end?edges[col+1]:p
    let min=i,max=i
    for (j=i+1;j<to&&points[j].join&&points[j].p<limit;j++) {
      if (points[j].v<points[min].v) min=j
      if (points[j].v>points[max].v) max=j
    }
    const a=Math.min(min,max),b=Math.max(min,max)
    out.push(points[i])
    if (a>i) out.push(points[a])
    if (b>a) out.push(points[b])
    if (j-1>b) out.push(points[j-1])
  }
  return out
}
type PickView={units:View['units'];shifts:Shift[]}

export function remove(groups:Group[],key:string) {
  return groups.map(g=>g.keys.includes(key)?{...g,keys:g.keys.filter(k=>k!==key)}:g).filter(g=>g.keys.length)
}
export function merge(groups:Group[],key:string,to:number) {
  if (!groups[to]||groups[to].keys.includes(key)) return groups
  if (groups[to].keys.length>=8) throw Error('This graph already has eight channels.')
  const target=groups[to]
  return remove(groups,key).map(g=>g===target?{...g,keys:[...g.keys,key]}:g)
}
export function move(groups:Group[],from:number,to:number) {
  if (from===to||!groups[from]||!groups[to]) return groups
  const next=groups.slice()
  next.splice(to,0,...next.splice(from,1))
  return next
}
