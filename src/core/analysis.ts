import type {Lap,Session} from './model'
export const last=(xs:Float64Array)=>xs[xs.length-1]
export const clamp=(x:number,max:number,min=0)=>Math.min(max,Math.max(min,x))

export function lower(xs:Float64Array, x:number){
  let l=0,h=xs.length
  while(l<h){const i=(l+h)>>>1; if(xs[i]<x)l=i+1;else h=i}
  return l
}

export function gapFor(lap:Lap,key?:string){
  const limit=lap.gapLimit??lap.gap??1
  return key&&lap.pressureLimit?.ids.includes(key)?Math.min(limit,lap.pressureLimit.seconds):limit
}
export function integratesSpeed(lap:Lap){
  return lap.distanceSource==='Integrated speed'||lap.distanceSource==='Speed with gap estimates'
}
// The importer integrates linearly varying speed over time. Invert the
// same integral for a distance cursor, or evaluate it forward for video.
// Using fractions cancels distance normalisation and avoids division by
// acceleration near a constant speed.
export function between(lap:Lap,i:number,f:number,ys:Float64Array,xs=lap.distance){
  if(integratesSpeed(lap)){
    const v=lap.values.speed,a=v[i-1],b=v[i]
    if(a!==b&&a>=0&&b>=0&&a+b>0){
      if(xs===lap.distance)f=f*(a+b)/(a+Math.sqrt((1-f)*a*a+f*b*b))
      else if(xs===lap.time&&ys===lap.distance)f=f*(2*a+f*(b-a))/(a+b)
    }
  }
  return ys[i-1]+f*(ys[i]-ys[i-1])
}
// Equal positions in an integrated lap can differ from an independently
// calculated sector boundary by a few floating-point bits. Snap only to a
// repeated distance, never to an ordinary nearby sensor sample.
export function stopIndex(xs:Float64Array,d:number,i=lower(xs,d)){
  if(i<xs.length-1&&xs[i]===xs[i+1]&&Math.abs(xs[i]-d)<=1e-8)return i
  if(i>=2&&xs[i-1]===xs[i-2]&&Math.abs(xs[i-1]-d)<=1e-8)return lower(xs,xs[i-1])
  return -1
}
function arrival(xs:Float64Array,d:number){
  const i=lower(xs,d)
  if(xs[i]===d)return i
  const stop=stopIndex(xs,d,i)
  return stop<0?i:stop
}
// A distance alone cannot select a frame within a stop. Keep the extra
// coordinate only while the clock belongs to this exact stationary run.
export function stopClock(lap:Lap,d:number,elapsed:number){
  if(!Number.isFinite(elapsed))return
  const i=stopIndex(lap.distance,d)
  if(i<0||elapsed<lap.time[i]||elapsed>last(lap.time))return
  const j=lower(lap.time,elapsed)
  if(lap.distance[j]===lap.distance[i]&&Number.isFinite(sample(lap,elapsed,lap.distance,lap.time)))return elapsed
}
// Use first arrival within a lap. The finish beacon includes any terminal dwell.
export const samePosition=(a:number,b:number)=>Math.abs(a-b)<=1e-9
export function sample(lap:Lap, d:number, ys=lap.time, xs=lap.distance,limit=gapFor(lap),stepped=false){
  if(!ys || !Number.isFinite(d) || d<xs[0] || d>last(xs))return NaN
  if(d===last(xs)&&d>xs[0])return last(ys)
  const i=xs===lap.distance?arrival(xs,d):lower(xs,d)
  if(xs[i]===d||xs===lap.distance&&xs[i]===xs[i+1]&&Math.abs(xs[i]-d)<=1e-8)return ys[i]
  // Integration roundoff at a typed sensor position can put the cursor
  // one bit either side of a solitary reading surrounded by blanks.
  // Keep time interpolation and stop selection independent of this test.
  if(xs===lap.distance&&ys!==lap.time){
    if(samePosition(xs[i],d))return ys[i]
    if(samePosition(xs[i-1],d))return ys[i-1]
  }
  if(i===0 || lap.time[i]-lap.time[i-1]>limit)return NaN
  if(stepped)return ys[i-1]
  const a=(d-xs[i-1])/(xs[i]-xs[i-1])
  return between(lap,i,a,ys,xs)
}
export function traceValues(l:Lap,key:string){
  return l.pressure?.id===key?l.pressure.values:l.values[key]
}
export function isStepped(lap:Lap,key:string){return key===lap.counterId||key===lap.gearId}
export function channel(l:Lap,d:number,key:string,elapsed?:number){
  const values=traceValues(l,key)
  if(!values)return NaN
  return elapsed===undefined?sample(l,d,values,l.distance,gapFor(l,key),isStepped(l,key)):
    sample(l,elapsed,values,l.time,gapFor(l,key),isStepped(l,key))
}
// Subtracting the session origin can leave rounding noise in identical laps.
// A tenth of a nanosecond is below the importer's timestamp resolution.
export function timeDifference(a:number,b:number){
  const diff=a-b
  return Math.abs(diff)<1e-10?0:diff
}
export function delta(a:Lap,b:Lap,d:number){return timeDifference(sample(a,d),sample(b,d))}
export function section(l:Lap, start:number, end:number){
  const value=sample(l,end)-sample(l,start)
  if(!Number.isFinite(value) || value<=0)return NaN
  const j=end===last(l.distance)?l.distance.length-1:arrival(l.distance,end)
  for(let i=arrival(l.distance,start)+1;i<=j;i++){
    if(l.time[i]-l.time[i-1]>(l.gapLimit??l.gap??1))return NaN
  }
  return value
}
export function sections(a:Lap,b:Lap,count:number){
  const length=Math.min(last(a.distance),last(b.distance))
  return splitAt(a,b,Array.from({length:count-1},(_,i)=>length*((i+1)/count)))
}
export function splitAt(a:Lap,b:Lap,cuts:number[]){
  const bounds=[0,...cuts,Math.min(last(a.distance),last(b.distance))]
  return bounds.slice(1).map((end,i)=>{
    const start=bounds[i]
    if(!Number.isFinite(end)||end<=start)throw Error('Sector boundaries must be increasing and inside the lap.')
    const primary=section(a,start,end),ref=section(b,start,end)
    return {start,end,primary,ref,change:timeDifference(primary,ref)}
  })
}
export function findings(a:Lap,b:Lap){
  return sections(a,b,12).filter(s=>Number.isFinite(s.change))
    .sort((s,t)=>Math.abs(t.change)-Math.abs(s.change))
}

export const measuredLength=(l:Lap)=>l.measuredLength??last(l.distance)
export function differentLengths(x:number,y:number){
  return Math.abs(x-y)>Math.min(x,y)*.02+1e-8
}

// Find the quickest lap with a compatible partner, then the quickest
// partner. Only the nearest shorter/longer neighbours of each lap need
// testing to decide eligibility. No quadratic search through long sessions.
export function suggestLaps(laps:Lap[]){
  const byTime=laps.filter(l=>!l.invalid).sort((x,y)=>time(x)-time(y))
  function time(l:Lap){return last(l.time)}
  const sources=new Map<string,Lap[]>()
  for(const l of byTime){
    const key=l.distanceSource??''
    if(key==='Speed with gap estimates'||l.unverifiedGpsZero||l.uncertainCrossings)continue
    if(!sources.has(key))sources.set(key,[])
    sources.get(key)!.push(l)
  }
  function matching(regularOnly:boolean){
    const matched=new Set<Lap>()
    for(const group of sources.values()){
      let previous:Lap|undefined
      for(const lap of group){
        if(regularOnly&&lap.uneven)continue
        if(previous&&!differentLengths(measuredLength(previous),measuredLength(lap))){
          matched.add(previous);matched.add(lap)
        }
        previous=lap
      }
    }
    return matched
  }
  for(const group of sources.values())group.sort((x,y)=>measuredLength(x)-measuredLength(y))
  const regular=matching(true)
  const matched=regular.size?regular:matching(false)
  if(!matched.size&&byTime.some(l=>l.uncertainCrossings)){
    // A short interval could be half a lap. Prefer corroborated intervals,
    // then the first similarly sized pair in file order, never rank by speed.
    const ordered=laps.filter(l=>!l.invalid)
    const confirmed=ordered.filter(l=>!l.uncertainCrossings)
    const pool=confirmed.length>=2?confirmed:ordered
    const a=pool[0],b=pool.find(l=>l!==a&&!differentLengths(measuredLength(a),measuredLength(l)))??pool[1]
    return {a,b,fastest:byTime[0],usable:byTime.length,matched}
  }
  const a=byTime.find(l=>matched.has(l))??byTime[0]
  const b=matched.size?byTime.find(l=>l!==a&&matched.has(l)&&l.distanceSource===a.distanceSource&&!differentLengths(measuredLength(a),measuredLength(l)))!:byTime[1]
  return {a,b,fastest:byTime[0],usable:byTime.length,matched}
}

// Choose a stable distance basis once. Swapping or changing the pair must not
// move a cursor to a different fraction of the lap.
export function alignSession(s:Session){
  const valid=s.laps.filter(l=>!l.invalid)
  if(valid.length<2)return s
  const {a:anchor,fastest}=suggestLaps(valid)
  const length=last(anchor.distance)
  const previous=last(fastest.distance)
  if(previous!==length)s.previousBasis=previous
  if(!(length>0&&Number.isFinite(length)))throw Error('No usable lap length.')
  for(const lap of valid){
    const measured=last(lap.distance)
    if(!(measured>0&&Number.isFinite(measured)))throw Error('No usable lap length.')
    lap.measuredLength=measured
    for(let i=0;i<lap.distance.length;i++)lap.distance[i]=lap.distance[i]/measured*length
    lap.distance[lap.distance.length-1]=length
  }
  return s
}

export type Calibration={offset:number, rate:number}
export function videoAt(seconds:number,c:Calibration){return c.offset+seconds*c.rate}
export function sessionAt(seconds:number,c:Calibration){return (seconds-c.offset)/c.rate}
// A single event observes the offset. It cannot establish a new rate.
export function matchOffset(clock:number,video:number,prior?:Calibration):Calibration{
  const rate=prior?.rate??1
  if(!Number.isFinite(clock)||!Number.isFinite(video)||video<0)throw Error('Select a valid event on both clocks.')
  return {offset:video-clock*rate,rate}
}
export function calibrate(t1:number,v1:number,t2:number,v2:number):Calibration {
  if(![t1,v1,t2,v2].every(Number.isFinite)||Math.abs(t2-t1)<1||Math.min(v1,v2)<0)
    throw Error('Choose two distinct events at least one second apart.')
  const rate=(v2-v1)/(t2-t1)
  if(rate<.9||rate>1.1)throw Error('Clock difference exceeds 10%. Check both events.')
  return {offset:v1-t1*rate,rate}
}

export function signed(x:number,n=3){
  if(!Number.isFinite(x))return '—'
  const magnitude=Math.abs(x).toFixed(n)
  return (+magnitude===0?'':x>0?'+':'−')+magnitude
}
export function stamp(seconds:number){
  if(!Number.isFinite(seconds))return '—'
  const ms=Math.round(seconds*1000)
  return Math.floor(ms/60000)+':'+(Math.floor(ms/1000)%60).toString().padStart(2,'0')+'.'+String(ms%1000).padStart(3,'0')
}
export function metres(d:number){return Number.isFinite(d)?Math.round(d).toLocaleString('en-US')+' m':'—'}
