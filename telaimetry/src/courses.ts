import {last,measuredLength,sample} from '../../src/core/analysis'
import type {Lap} from '../../src/core/model'
import type {Entry,Metadata,SessionData} from './catalog'
import type {Recording} from './analysis'

type Point={lat:number;lon:number}
export type Course={length?:number;cells?:number[]}
type Route=Course & {points?:Point[]}
const routes=new WeakMap<SessionData,Route>()
const count=192
const degrees=111195
const key=(s?:string)=>(s||'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  .replace(/\b(?:circuit|autodrome|racetrack|raceway|de|du|des|the)\b/g,'').replace(/[^\p{L}\p{N}]/gu,'')
const name=(s?:string)=>/^(?:unknown|na|none|noname|default|track\d*|inconnu|test|unassigned|0+)$/i.test(key(s))?'':key(s)

// Only an unordered set of hashed coarse cells and a rounded length go to
// the library. The final decision always uses the files opened for this pair.
function cell({lat,lon}:Point) {
  const x=Math.floor(lon*1000),y=Math.floor(lat*1000)
  return (Math.imul(x,73856093)^Math.imul(y,19349663))>>>0
}
function path(l:Lap) {
  const lat=l.position?.lat??l.values.lat,lon=l.position?.lon??l.values.lon
  if (!lat||!lon) return
  const points=Array.from({length:count},(_,i)=>{
    const d=i/count*last(l.distance)
    return {lat:sample(l,d,lat),lon:sample(l,d,lon)}
  })
  const ok=points.filter(p=>Number.isFinite(p.lat+p.lon)&&Math.abs(p.lat)<=90&&Math.abs(p.lon)<=180)
  if (ok.length<count*.94) return
  const cos=Math.cos(ok[0].lat*Math.PI/180)
  let length=0
  for (let i=1;i<ok.length;i++)
    length+=degrees*Math.hypot(ok[i].lat-ok[i-1].lat,cos*(ok[i].lon-ok[i-1].lon))
  if (length<measuredLength(l)*.75||length>measuredLength(l)*1.25) return
  return points
}
function route(s:SessionData) {
  const cached=routes.get(s)
  if (cached) return cached
  const laps=s.laps.filter(l=>!l.invalid&&measuredLength(l)>0).sort((a,b)=>measuredLength(a)-measuredLength(b))
  const length=laps.length?measuredLength(laps[laps.length>>1]):undefined
  const result:Route={length:length&&Math.round(length)}
  if (length) {
    laps.sort((a,b)=>Math.abs(measuredLength(a)-length)-Math.abs(measuredLength(b)-length))
    for (const lap of laps.slice(0,6)) {
      const points=path(lap)
      if (!points) continue
      result.points=points
      result.cells=[...new Set(points.filter(p=>Number.isFinite(p.lat+p.lon)).map(cell))].sort((a,b)=>a-b)
      break
    }
  }
  routes.set(s,result)
  return result
}
export function course(s:SessionData):Course {
  const {length,cells}=route(s)
  return {length,cells}
}
const wrongLength=(a:Course,b:Course)=>!!(a.length&&b.length&&Math.abs(a.length-b.length)>Math.max(8,Math.min(a.length,b.length)*.045))
function conflict(a:Metadata,b:Metadata) {
  if (name(a.track)&&name(b.track)&&name(a.track)!==name(b.track)) return 'track'
  if (name(a.layout)&&name(b.layout)&&name(a.layout)!==name(b.layout)) return 'layout'
}
function fields(d:Metadata,e?:Entry) {
  return {...d,track:name(d.track)?d.track:e?.edits?.track||undefined}
}

// Compare each line against the other in both directions, irrespective of
// finish-line location. Reject sustained detours and reversed circulation.
function follows(a:Point[],b:Point[],length:number) {
  const origin=a.find(p=>Number.isFinite(p.lat+p.lon))!
  const cos=Math.cos(origin.lat*Math.PI/180)
  const xy=(p:Point)=>({x:(p.lon-origin.lon)*degrees*cos,y:(p.lat-origin.lat)*degrees})
  const left=a.map(xy),right=b.map(xy)
  const tolerance=Math.max(8,Math.min(18,length*.006))
  let tested=0,far=0,backward=0,run=0,longest=0
  for (let i=0;i<left.length;i++) {
    const p=left[i],q=left[(i+1)%left.length]
    if (!Number.isFinite(p.x+p.y+q.x+q.y)) {run=0;continue}
    let best=Infinity,dot=0
    for (let j=0;j<right.length;j++) {
      const u=right[j],v=right[(j+1)%right.length]
      const x=v.x-u.x,y=v.y-u.y,r=x*x+y*y
      if (!(r>0)) continue
      const t=Math.min(1,Math.max(0,((p.x-u.x)*x+(p.y-u.y)*y)/r))
      const d=(p.x-u.x-t*x)**2+(p.y-u.y-t*y)**2
      if (d<best) {best=d;dot=(q.x-p.x)*x+(q.y-p.y)*y}
    }
    tested++
    if (dot<0) backward++
    if (best>tolerance**2) far++
    run=best>(tolerance*1.5)**2?run+1:0
    longest=Math.max(longest,run)
  }
  return tested>count*.8&&far/tested<.08&&backward/tested<.15&&longest<3
}
export function requireMatch(recordings:Recording[]) {
  if (recordings.length!==2) return
  const [a,b]=recordings.map(r=>fields(r.session.metadata??{},r.entry))
  const [left,right]=recordings.map(r=>route(r.session))
  const mismatch=conflict(a,b)
  if (mismatch) throw Error('Different '+mismatch+' names. Choose a recording from the same circuit and layout.')
  if (wrongLength(left,right)) throw Error('Lap lengths indicate different layouts. Choose the same circuit configuration.')
  if (left.points&&right.points) {
    const length=Math.min(left.length!,right.length!)
    if (!follows(left.points,right.points,length)||!follows(right.points,left.points,length))
      throw Error('GPS paths indicate a different circuit, layout or direction. Choose a matching recording.')
  } else if (!name(a.track)||!name(b.track)||!!name(a.layout)!==!!name(b.layout)||!left.length||!right.length) {
    throw Error('Cannot verify this layout. Set missing track names in Sessions or use recordings with complete GPS.')
  }
}

// Matching accepts a different finish line, but every comparison pairs laps
// by fraction from their own line. Measure how far along the shared path the
// second line sits, signed in metres, so the mismatch is never silent.
export function lineOffset(recordings:Recording[]):number|undefined {
  if (recordings.length!==2) return
  const [a,b]=recordings.map(r=>route(r.session))
  if (!a.points||!b.points||!a.length||!b.length) return
  const origin=a.points.find(p=>Number.isFinite(p.lat+p.lon))!
  const cos=Math.cos(origin.lat*Math.PI/180)
  const xy=(p:Point)=>({x:(p.lon-origin.lon)*degrees*cos,y:(p.lat-origin.lat)*degrees})
  const left=a.points.map(xy),right=b.points.map(xy)
  const shifts:number[]=[]
  for (let i=0;i<count;i++) {
    const p=left[i],q=left[(i+1)%count]
    if (!Number.isFinite(p.x+p.y+q.x+q.y)) continue
    let best=Infinity,at=0
    for (let j=0;j<count;j++) {
      const u=right[j],v=right[(j+1)%count],x=v.x-u.x,y=v.y-u.y,r=x*x+y*y
      // Ignore the opposite carriageway of a hairpin or a crossover.
      if (!(r>0)||(q.x-p.x)*x+(q.y-p.y)*y<=0) continue
      const t=Math.min(1,Math.max(0,((p.x-u.x)*x+(p.y-u.y)*y)/r))
      const d=(p.x-u.x-t*x)**2+(p.y-u.y-t*y)**2
      if (d<best) {best=d;at=j+t}
    }
    if (best<Infinity) shifts.push((i-at)/count)
  }
  if (shifts.length<count*.8) return
  // The offset is circular. Centre on the mean direction before the median.
  const turn=2*Math.PI
  const mean=Math.atan2(shifts.reduce((s,v)=>s+Math.sin(v*turn),0),shifts.reduce((s,v)=>s+Math.cos(v*turn),0))/turn
  const wrap=(v:number)=>v-Math.round(v)
  const spread=shifts.map(v=>wrap(v-mean)).sort((x,y)=>x-y)
  return wrap(mean+spread[spread.length>>1])*(a.length+b.length)/2
}
// Below this, GPS noise and driving line explain the difference.
export const lineTolerance=8

// Rank likely matches ahead of older entries with incomplete metadata. A
// catalogue hint never grants permission to compare without decoding again.
export function relevance(open:Entry,candidate:Entry) {
  if (open.id===candidate.id) return -1
  const a=fields(open.details,open),b=fields(candidate.details,candidate)
  const x=open.details.course??{},y=candidate.details.course??{}
  if (conflict(a,b)||wrongLength(x,y)) return -1
  if (x.cells?.length&&y.cells?.length) {
    const cells=new Set(x.cells)
    const fraction=y.cells.filter(v=>cells.has(v)).length/Math.max(x.cells.length,y.cells.length)
    if (fraction<.35) return -1
    return fraction>=.6?3:1
  }
  if (!name(a.track)||!name(b.track)) return 0
  return name(a.layout)&&name(b.layout)?2:1
}
