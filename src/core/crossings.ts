import {lower} from './analysis'
import type {Segment} from './aim'

// CSV columns own spare capacity. Insert off-grid crossings once per column
// from right to left. The original time array remains intact for checking
// gaps, counting observed samples and clipping the independent drawing path.
// This is destructive to the input series. Only use after sample validation.
export function insertCrossings<T>(time:Float64Array,segs:Segment[],series:Map<T,Float64Array>,maxGap:number,stepCounter?:T){
  if(!segs.length||segs[0].start!==time[0]||segs.at(-1)!.end!==time.at(-1))return
  const cuts=[0],insertions:{at:number,f:number}[]=[]
  for(const [i,seg] of segs.entries()){
    if(i&&seg.start!==segs[i-1].end)return
    const at=lower(time,seg.end)
    if(!at||at===time.length)return
    cuts.push(at+insertions.length)
    if(time[at]!==seg.end){
      const span=time[at]-time[at-1]
      insertions.push({at,f:span>maxGap?NaN:(seg.end-time[at-1])/span})
    }
  }
  const n=insertions.length
  if(!n)return
  const size=time.length+n
  for(const xs of series.values()){
    if(xs.byteOffset||xs.length!==time.length||xs.buffer.byteLength<size*8)return
  }
  // Compute boundary values before shifting. Two markers may fall in
  // the same sample interval, and neither can stand in for the other.
  const values=new Float64Array(n)
  for(const [key,xs] of series){
    const target=new Float64Array(xs.buffer,0,size)
    for(let k=0;k<n;k++){
      const {at,f}=insertions[k]
      values[k]=key===stepCounter&&Number.isFinite(f)?xs[at-1]:xs[at-1]+f*(xs[at]-xs[at-1])
    }
    let stop=time.length
    for(let k=n-1;k>=0;k--){
      const {at}=insertions[k]
      target.copyWithin(at+k+1,at,stop)
      target[at+k]=values[k]
      stop=at
    }
    series.set(key,target)
  }
  return cuts
}
