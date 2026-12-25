import {last,lower,measuredLength,sample} from '../../src/core/analysis'
import type {Lap} from '../../src/core/model'
import type {SessionData} from './catalog'
import {lineTolerance} from './courses'

// Compare laps at places on the track, not at fractions of a lap. Every lap is
// projected onto one GPS line, the baseline's, and positions along it are
// stations in metres. A moved timing line or a wider line then shifts nothing.
// Every threshold here is a starting value, not a measured property of a car.
export type Fixes={time:Float64Array;x:Float64Array;y:Float64Array;along:Float64Array}
export type TrackLine={
  step:number;length:number;closed:boolean
  x:Float64Array;y:Float64Array;station:Float64Array;curvature:Float64Array // 1/m, left positive
  origin:{lat:number;lon:number;cos:number}
}
export type Path={
  time:Float64Array;station:Float64Array // session clock and unwrapped metres, NaN splits a gap
  offset:number // where this lap's own timing line sits on the baseline's line
  start:number;end:number
  at:(time:number)=>number
  when:(station:number)=>{time:number;turn:number}|undefined
}
export type Corner={number:number;direction:'left'|'right';start:number;apex:number;end:number}
export type Segment={id:string;label:string;corners:Corner[];from:number;to:number}

const degrees=111195
const longest=.5 // s, never join fixes further apart
const start=1/250,finish=1/400

function fixes(s:SessionData,l:Lap,origin?:TrackLine['origin'],first=Infinity) {
  const begin=l.start,end=begin+Math.min(first,last(l.time))
  const time:number[]=[],lats:number[]=[],lons:number[]=[]
  const {lat,lon}=s.samples??{}
  if (lat&&lon&&lat.time===lon.time) {
    // One fix either side of the lap carries the line across its timing marks.
    const from=Math.max(0,lower(lat.time,begin)-1),to=Math.min(lat.time.length,lower(lat.time,end)+1)
    for (let i=from;i<to;i++) {time.push(lat.time[i]);lats.push(lat.values[i]);lons.push(lon.values[i])}
  } else {
    const raw={lat:l.values.lat,lon:l.values.lon},best=l.position??raw
    if (!raw.lat||!raw.lon||!best.lat||!best.lon) return
    // Exports repeat a fix on every row until the next one arrives.
    let a=NaN,b=NaN
    for (let i=0;i<l.time.length&&l.time[i]<=end-begin+1e-9;i++) {
      if (!Number.isFinite(raw.lat[i]+raw.lon[i])||raw.lat[i]===a&&raw.lon[i]===b) continue
      a=raw.lat[i];b=raw.lon[i]
      time.push(begin+l.time[i]);lats.push(best.lat[i]);lons.push(best.lon[i])
    }
  }
  const known=lats.findIndex((v,i)=>Number.isFinite(v+lons[i]))
  if (known<0) return
  origin??={lat:lats[known],lon:lons[known],cos:Math.cos(lats[known]*Math.PI/180)}
  const {lat:lat0,lon:lon0,cos}=origin
  const scale=measuredLength(l)/last(l.distance)
  // Carry the two outer fixes on at the speed of the nearest tenth of a second.
  const span=Math.min(.1,(end-begin)/2),d=(t:number)=>sample(l,t,l.distance,l.time)*scale
  const enter=d(span)/span,leave=(d(end-begin)-d(end-begin-span))/span
  const along=Float64Array.from(time,t=>t<begin?(t-begin)*enter:t>end?d(end-begin)+(t-end)*leave:d(t-begin))
  return {origin,time:Float64Array.from(time),along,
    x:Float64Array.from(lons,v=>(v-lon0)*cos*degrees),y:Float64Array.from(lats,v=>(v-lat0)*degrees)}
}

// Least squares parabola around zero: value, slope and second derivative.
function parabola(u:number[],v:number[]) {
  let s1=0,s2=0,s3=0,s4=0,a=0,b=0,c=0
  const s0=u.length
  for (let i=0;i<s0;i++) {
    const x=u[i],xx=x*x
    s1+=x;s2+=xx;s3+=xx*x;s4+=xx*xx;a+=v[i];b+=v[i]*x;c+=v[i]*xx
  }
  const m0=s2*s4-s3*s3,m1=s1*s4-s2*s3,m2=s1*s3-s2*s2
  const det=s0*m0-s1*m1+s2*m2
  if (Math.abs(det)<1e-6) return
  return [(a*m0-s1*(b*s4-c*s3)+s2*(b*s3-c*s2))/det,
    (s0*(b*s4-c*s3)-a*m1+s2*(s1*c-s2*b))/det,
    2*(s0*(s2*c-s3*b)-s1*(s1*c-s2*b)+a*m2)/det]
}

export function trackLine(s:SessionData,l:Lap):TrackLine|undefined {
  const f=fixes(s,l)
  if (!f) return
  const good=[...f.time.keys()].filter(i=>Number.isFinite(f.x[i]+f.y[i]+f.along[i]))
  let covered=0
  for (let i=1;i<good.length;i++) {
    const gap=f.time[good[i]]-f.time[good[i-1]]
    if (gap<=longest+1e-8) covered+=gap
  }
  if (good.length<20||covered<last(l.time)*.95) return
  const total=measuredLength(l),step=2,n=Math.floor(total/step)+1
  const first=good[0],end=good[good.length-1]
  const closed=Math.hypot(f.x[first]-f.x[end],f.y[first]-f.y[end])<60
  // Sparse fixes need a wider window before a parabola says anything.
  const window=Math.min(40,Math.max(20,8*total/good.length))
  const x=new Float64Array(n),y=new Float64Array(n),station=new Float64Array(n),curvature=new Float64Array(n)
  let a=0,b=0
  for (let k=0;k<n;k++) {
    const at=k*step
    while (a<good.length&&f.along[good[a]]<at-window) a++
    while (b<good.length&&f.along[good[b]]<=at+window) b++
    const u:number[]=[],xs:number[]=[],ys:number[]=[]
    const add=(i:number,shift:number)=>{u.push(f.along[i]+shift-at);xs.push(f.x[i]);ys.push(f.y[i])}
    for (let j=a;j<b;j++) add(good[j],0)
    // Carry a circuit across its timing line, so a lap has no loose ends.
    if (closed&&at<window) for (let j=good.length-1;j>=0&&f.along[good[j]]>total+at-window;j--)
      if (f.along[good[j]]<total) add(good[j],-total)
    if (closed&&at>total-window) for (let j=0;j<good.length&&f.along[good[j]]<at+window-total;j++)
      if (f.along[good[j]]>0) add(good[j],total)
    const px=parabola(u,xs),py=parabola(u,ys)
    if (px&&py) {
      x[k]=px[0];y[k]=py[0]
      curvature[k]=(px[1]*py[2]-py[1]*px[2])/Math.max(1e-6,Math.hypot(px[1],py[1])**3)
    } else return
    if (k) station[k]=station[k-1]+Math.hypot(x[k]-x[k-1],y[k]-y[k-1])
  }
  const tail=closed?Math.hypot(x[0]-x[n-1],y[0]-y[n-1]):total-(n-1)*step
  return {step,length:station[n-1]+tail,closed,x,y,station,curvature,origin:f.origin}
}

// Pass a number of seconds to place only the opening of the lap.
export function lapPath(line:TrackLine,s:SessionData,l:Lap,seconds?:number):Path|undefined {
  const f=fixes(s,l,line.origin,seconds)
  if (!f) return
  const {x,y,station,length,closed}=line,n=x.length,count=closed?n:n-1
  const scale=length/measuredLength(l)
  const nearest=(i:number,from:number,to:number,dx:number,dy:number)=>{
    let best=25**2,at=NaN
    for (let j=from;j<=to;j++) {
      const k=((j%n)+n)%n,m=(k+1)%n
      if (!closed&&(j<0||j>=count)) continue
      const ux=x[m]-x[k],uy=y[m]-y[k],r=ux*ux+uy*uy
      // Ignore the opposite carriageway of a hairpin or a crossover.
      if (!(r>0)||ux*dx+uy*dy<0) continue
      const t=Math.min(1,Math.max(0,((f.x[i]-x[k])*ux+(f.y[i]-y[k])*uy)/r))
      const d=(f.x[i]-x[k]-t*ux)**2+(f.y[i]-y[k]-t*uy)**2
      if (d<best) {best=d;at=Math.floor(j/n)*length+station[k]+t*Math.sqrt(r)}
    }
    return at
  }
  const raw=new Float64Array(f.time.length).fill(NaN)
  let prior=-1
  for (let i=0;i<raw.length;i++) {
    if (!Number.isFinite(f.x[i]+f.y[i]+f.along[i])) continue
    // Head towards the next fix far enough away to have a direction.
    let j=i+1
    while (j<raw.length&&!(Math.hypot(f.x[j]-f.x[i],f.y[j]-f.y[i])>4)) j++
    let q=i
    if (j>=raw.length) {j=i;q=i-1;while (q>=0&&!(Math.hypot(f.x[j]-f.x[q],f.y[j]-f.y[q])>4)) q--}
    if (q<0) continue
    const dx=f.x[j]-f.x[q],dy=f.y[j]-f.y[q]
    if (prior<0) raw[i]=nearest(i,0,n-1,dx,dy)
    else {
      const travel=(f.along[i]-f.along[prior])*scale,at=(raw[prior]+travel)/length*n
      const reach=Math.ceil((15+travel*.1)/line.step)
      raw[i]=nearest(i,Math.floor(at)-reach,Math.ceil(at)+reach,dx,dy)
    }
    if (Number.isFinite(raw[i])) prior=i
  }
  if (prior<0) return
  // Projection noise is independent from fix to fix, but the gap between
  // station and travelled distance drifts slowly. Average that gap, so the
  // stations inherit the smoothness of the speed signal.
  const smooth=new Float64Array(raw.length).fill(NaN)
  let top=-Infinity
  for (let i=0;i<raw.length;i++) {
    if (!Number.isFinite(raw[i])) continue
    const base=f.along[i]*scale
    let sum=0,weight=0
    for (const way of [-1,1]) for (let j=way<0?i:i+1,p=i;j>=0&&j<raw.length;j+=way) {
      if (Math.abs(f.time[j]-f.time[i])>.5) break
      if (!Number.isFinite(raw[j])) continue
      if (Math.abs(f.time[j]-f.time[p])>longest+1e-8) break
      const w=1-Math.abs(f.time[j]-f.time[i])/.55
      sum+=w*(raw[j]-f.along[j]*scale);weight+=w;p=j
    }
    top=smooth[i]=Math.max(top,base+sum/weight)
  }
  const keep=[...smooth.keys()].filter(i=>Number.isFinite(smooth[i]))
  const time=Float64Array.from(keep,i=>f.time[i]),stations=Float64Array.from(keep,i=>smooth[i])
  const begin=l.start,end=l.start+last(l.time)
  const joined=(i:number)=>i>0&&i<time.length&&time[i]-time[i-1]<=longest+1e-8
  function at(t:number) {
    const i=lower(time,t)
    if (time[i]===t) return stations[i]
    if (!joined(i)) return NaN
    return stations[i-1]+(stations[i]-stations[i-1])*(t-time[i-1])/(time[i]-time[i-1])
  }
  // A CSV lap may open a few rows before its first new fix.
  const k=scale*(sample(l,Math.max(0,time[0]-begin),l.distance,l.time)*measuredLength(l)/last(l.distance))
  let offset=Number.isFinite(at(begin))?at(begin):time[0]-begin<=longest?stations[0]-k:NaN
  if (!Number.isFinite(offset)) offset=stations[0]-k
  let whole=0
  if (closed) whole=Math.round(offset/length)*length
  for (let i=0;i<stations.length;i++) stations[i]-=whole
  offset-=whole
  function when(s:number) {
    for (const turn of closed?[0,1,-1]:[0]) {
      const target=s+turn*length,i=lower(stations,target)
      if (i>=stations.length||i===0&&stations[0]!==target||i>0&&!joined(i)) continue
      const rise=i?stations[i]-stations[i-1]:0
      const t=rise>0?time[i-1]+(time[i]-time[i-1])*(target-stations[i-1])/rise:time[i]
      if (t>=begin-1e-9&&t<=end+1e-9) return {time:t,turn}
    }
  }
  return {time,station:stations,offset,start:begin,end,at,when}
}

export function findCorners(line:TrackLine):Corner[] {
  const {curvature:c,station}=line,n=c.length
  const found:{sign:number;from:number;to:number}[]=[]
  for (let i=0;i<n;i++) {
    if (Math.abs(c[i])<start) continue
    const sign=Math.sign(c[i]),floor=found.length?found[found.length-1].to+1:0
    let a=i,b=i
    while (a>floor&&c[a-1]*sign>=finish) a--
    while (b<n-1&&c[b+1]*sign>=finish) b++
    const prior=found[found.length-1]
    if (prior&&prior.sign===sign&&station[a]-station[prior.to]<20) prior.to=b
    else found.push({sign,from:a,to:b})
    i=b
  }
  return found.flatMap(({sign,from,to})=>{
    let turn=0
    const angle=(i:number)=>c[i]*(station[i]-station[i-1])
    for (let i=from+1;i<=to;i++) turn+=angle(i)
    if (turn*sign<15*Math.PI/180||station[to]-station[from]<10) return []
    // Half the heading change is steadier than the single tightest point.
    let half=0,k=from
    while (k<to&&half*sign<turn*sign/2) half+=angle(++k)
    return [{sign,from:station[from],apex:station[k],to:station[to]}]
  }).map(({sign,from,apex,to},i)=>({number:i+1,direction:sign>0?'left':'right',start:from,apex,end:to}))
}

// Split a lap into one segment per corner, or per group whose exits set up the
// next entry. Segments touch, so their times add up to the whole lap.
export function segments(line:TrackLine,corners:Corner[],speed:(station:number)=>number):Segment[] {
  const groups:Corner[][]=[]
  for (const corner of corners) {
    const group=groups[groups.length-1]
    if (group&&corner.start-group[group.length-1].end<40) group.push(corner)
    else groups.push([corner])
  }
  const cuts=groups.slice(1).map((next,i)=>{
    const exit=groups[i][groups[i].length-1].end,entry=next[0].start
    let top=(exit+entry)/2,fastest=-Infinity
    for (let s=exit;s<=entry;s+=line.step) {
      const v=speed(s)
      if (v>fastest) {fastest=v;top=s}
    }
    // Leave room before the fastest point: some laps brake earlier.
    return top-Math.min(50,(top-exit)/2)
  })
  return groups.map((g,i)=>{
    const label='T'+g[0].number+(g.length>1?'–'+g[g.length-1].number:'')
    return {id:label,label,corners:g,from:i?cuts[i-1]:0,to:i<cuts.length?cuts[i]:line.length}
  })
}

// How repeatably GPS places a crossing of the timing line, in metres. When a
// logger takes its lap marks from the same GPS this reads too low, hence the
// floor. Fewer than four laps say too little, so assume a metre.
export function crossingNoise(line:TrackLine,s:SessionData) {
  const offsets:number[]=[]
  for (const l of s.laps) {
    if (l.invalid||offsets.length>=40) continue
    const p=lapPath(line,s,l,2)
    if (p&&Number.isFinite(p.offset)) offsets.push(p.offset)
  }
  if (offsets.length<4) return 1
  const middle=(v:number[])=>v.sort((a,b)=>a-b)[v.length>>1]
  const centre=middle(offsets.slice())
  return Math.max(.3,1.4826*middle(offsets.map(v=>Math.abs(v-centre))))
}
export const sameLine=(p:Path)=>Math.abs(p.offset)<=lineTolerance
