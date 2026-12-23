import {last,lower} from './analysis'
import type {Lap} from './model'

// Only the original rows can establish when the counter changed. A beacon
// interpolated inside an interval must not become another observation.
export function counterTicks(time:Float64Array,values:Float64Array,limit:number,segments:{start:number,end:number}[]){
  let ticks=0
  for(let i=1;i<values.length;i++){
    if(values[i]===values[i-1])continue
    if(values[i]!==values[i-1]+1)return
    if(time[i]-time[i-1]<=limit)ticks++
  }
  if(ticks<2)return
  // The packer can overwrite the original column. Capture only the
  // status at marker brackets, not one entry per counter increment.
  const observed=new Map<number,number>()
  for(const seg of segments)for(const t of [seg.start,seg.end]){
    const i=lower(time,t)
    if(t===time[0]||i&&time[i]-time[i-1]<=limit&&values[i]!==values[i-1])observed.set(t,values[i])
  }
  return observed
}

type Timed=Lap & {end:number}
const length=(l:Lap)=>last(l.distance)
const near=(d:number,v:number)=>Math.abs(d-v)<=.02*Math.min(d,v)+1e-8

// Look for two disjoint pairs of *consecutive* fragments consistent with
// the same independently observed whole. The split point can move between
// laps. Counting overlapping pairs would turn A+B and B+C into two votes.
function repeatedSplits(full:Timed[],sizes:Float64Array){
  if(full.length<5||sizes[sizes.length-1]<2*sizes[0]/1.02-1e-8)return
  // Each pair votes across a sorted range of possible whole lengths.
  // Three votes guarantee two disjoint pairs. For exactly two, subtract
  // the case where both votes use the same middle fragment.
  const votes=new Int32Array(sizes.length+1),overlaps=new Int32Array(sizes.length+1)
  let previous=0,start=0,end=0
  for(let i=1;i<full.length;i++){
    const a=full[i-1],b=full[i]
    if(a.end!==b.start)continue
    const x=length(a),y=length(b),sum=x+y
    if(near(x,y)||Math.min(x,y)<=.15*sum)continue
    const lo=lower(sizes,sum/1.02-1e-8),hi=lower(sizes,sum*1.02+1e-8)
    votes[lo]++;votes[hi]--
    if(previous===i-1&&Math.max(lo,start)<Math.min(hi,end)){
      overlaps[Math.max(lo,start)]++;overlaps[Math.min(hi,end)]--
    }
    previous=i;start=lo;end=hi
  }
  let best=0,base=0,total=0,shared=0
  for(let i=0;i<sizes.length;i++){
    total+=votes[i]
    shared+=overlaps[i]
    if(total===2&&shared)continue
    if(total>=2&&total>=best){best=total;base=sizes[i]}
  }
  if(best<2)return
  // Retain plausible intervals, including a surviving piece next to a
  // rejected interval. Never join pieces or report their times as laps.
  const uncertain=new Set(full.filter(l=>length(l)<=base*1.15))
  return {keep:new Set<Timed>(),uncertain}
}

// Count independent observations of the same distance before the time
// median can eliminate a minority of real laps. A repeated 2:1 pattern is
// consistent with both missed markers and extra crossings on a longer loop.
export function reviewCrossings(full:Timed[],ticks:ReturnType<typeof counterTicks>,zeros:Set<number>,shortTime:number,weakEdges:Set<number>){
  if(full.length<3)return
  const corroborated=new Set<Timed>()
  if(ticks){
    const boundaries=new Map<number,number>()
    const duplicate=new Set<number>()
    for(const [t,n] of ticks){
      if(boundaries.has(n)&&boundaries.get(n)!==t)duplicate.add(n)
      boundaries.set(n,t)
    }
    for(const l of full){
      const a=ticks.get(l.start),b=ticks.get(l.end)
      if(a!==undefined&&b===a+1&&!duplicate.has(a)&&!duplicate.has(b))corroborated.add(l)
    }
    const trusted=[...corroborated].filter(l=>!l.uneven&&!zeros.has(l.start)&&l.distanceSource!=='Speed with gap estimates')
    const sizes=trusted.map(length).sort((a,b)=>a-b)
    const reference=sizes[sizes.length>>1]
    const agree=trusted.filter(l=>near(length(l),reference))
    // A derived counter can echo every bad marker. If its own transitions
    // support incompatible lengths it cannot break the tie between them.
    const consistent=sizes.every(d=>Math.abs(d/reference-1)<=.15)
    if(consistent&&agree.length>=2&&agree.length>trusted.length/2){
      const keep=new Set(full.filter(l=>corroborated.has(l)&&Math.abs(length(l)/reference-1)<=.15))
      // Do not infer a missed counter tick at an export edge. Unconfirmed
      // intervals close to the reference stay available with a warning.
      const uncertain=new Set(full.filter(l=>!keep.has(l)&&near(length(l),reference)))
      return {keep,uncertain}
    }
  }
  const sizes=Float64Array.from(full,length).sort()
  // A genuinely quick lap can fail the duration screen despite covering
  // the entire circuit. When every measured length agrees, keep it for
  // inspection. Only corroborated crossings justify a recommendation.
  if(near(sizes[0],sizes[sizes.length-1])){
    if(!full.some(l=>l.end-l.start<shortTime))return
    const uncertain=new Set(full.filter(l=>l.end-l.start<shortTime||weakEdges.has(l.start)||weakEdges.has(l.end)))
    return {keep:new Set(full.filter(l=>!uncertain.has(l))),uncertain}
  }
  const count=(d:number)=>lower(sizes,d*1.02+1e-8)-lower(sizes,d/1.02-1e-8)
  const split=repeatedSplits(full,sizes)
  if(split)return split
  let best=0,base=0
  for(const d of sizes){
    const short=count(d),long=count(2*d)
    if(short<2||long<1||(short<3&&short<long)||(short<4&&long<2))continue
    if(short+long>best){base=d;best=short+long}
  }
  if(best>full.length/2){
    // Keep both plausible lengths available without ranking one above
    // the other. Allow ordinary variation around either measured length.
    const uncertain=new Set(full.filter(l=>[base,2*base].some(d=>Math.abs(length(l)/d-1)<=.15)))
    return {keep:new Set<Timed>(),uncertain}
  }
}
