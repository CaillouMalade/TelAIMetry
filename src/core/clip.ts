// Insert a shared sample on both sides of a beacon. The two adjoining laps
// need exactly the same crossing, even when it falls between logger samples.
import {lower} from './analysis'
export function clip(time:Float64Array,start:number,end:number,maxGap:number,share=false){
  const first=lower(time,start),after=lower(time,end)
  const inner=first+Number(time[first]===start)
  const size=after-inner+2
  const elapsed=new Float64Array(size)
  for(let j=inner;j<after;j++)elapsed[1+j-inner]=time[j]-start
  elapsed[size-1]=end-start
  const outside=(i:number,t:number)=>time[i]!==t&&(i===0||i===time.length||time[i]-time[i-1]>maxGap)
  const incomplete=outside(first,start)||outside(after,end)
  let gap=0
  for(let j=1;j<size;j++)gap=Math.max(gap,elapsed[j]-elapsed[j-1])
  // Cutting an interval in two at a beacon does not improve its resolution.
  const span=(i:number,t:number)=>time[i]===t||i===0||i===time.length?0:time[i]-time[i-1]
  gap=Math.max(gap,span(first,start),span(after,end))
  function boundary(xs:Float64Array,i:number,t:number,stepped:boolean){
    if(outside(i,t))return NaN
    if(time[i]===t)return xs[i]
    if(stepped)return xs[i-1]
    const frac=(t-time[i-1])/(time[i]-time[i-1])
    return xs[i-1]+frac*(xs[i]-xs[i-1])
  }
  function cut(xs:Float64Array,reuse?:Float64Array,stepped=false){
    if(!reuse&&share&&time[first]===start&&time[after]===end)return xs.subarray(first,after+1)
    const result=reuse??new Float64Array(size)
    result[0]=boundary(xs,first,start,stepped)
    result.set(xs.subarray(inner,after),1)
    result[size-1]=boundary(xs,after,end,stepped)
    return result
  }
  return {elapsed,cut,gap,incomplete,observed:after-first+Number(time[after]===end)}
}
