import type {Session} from './model'

// Only the worker-to-workspace handoff uses this representation. All parsing,
// unit conversion, quality checks and boundary interpolation run in Float64.
export type EncodedColumn={id:string,codes:Uint8Array|Uint16Array,table:Float64Array,scale?:number}
const minSamples=16384
const maxDecoded=32*1024*1024
const negativeZero=Symbol()

function encode(session:Session,id:string,count:number){
  // Use the same table for every lap, including their two copies of a
  // shared crossing. Do not allocate a session-sized scratch array for
  // continuously varying data that fails the short initial scan.
  const map=new Map<number|symbol,number>()
  const table:number[]=[]
  // Repeated small sensor codes are common. Reserve zero as “unseen”.
  const small=new Uint16Array(256)
  let codes=new Uint8Array(Math.min(count,1024))
  let index=0
  for(const lap of session.laps){
    const xs=lap.values[id]
    if(!xs||xs.length!==lap.time.length)return
    for(let i=0;i<xs.length;i++){
      const v=xs[i]
      const integer=(v>>>0)===v&&v<256&&!Object.is(v,-0)
      const key=Object.is(v,-0)?negativeZero:v
      let code=integer?small[v]-1:map.get(key)
      if(code===undefined||code<0){
        if(table.length===256)return fixedPoint(session,id,count,table)
        code=table.length
        table.push(v)
        if(integer)small[v]=code+1
        else map.set(key,code)
      }
      if(index===codes.length){
        const all=new Uint8Array(count)
        all.set(codes)
        codes=all
      }
      codes[index++]=code
    }
  }
  return {id,codes,table:Float64Array.from(table)}
}

// A changing signal may still have a fixed decimal resolution. Reserve
// the top 1024 codes for exact exceptions (e.g. fractional line crossings).
// An estimated scale is only a compression hint. Every sample must round
// trip with Object.is or be represented by its original double.
const bias=32256
function fixedPoint(session:Session,id:string,count:number,probe:number[]){
  const scale=[1,10,100,1000,10000,100000,1000000].find(factor=>{
    let good=0
    for(const v of probe){
      const n=Math.round(v*factor)
      if(n>=-bias&&n<bias&&Object.is((n||0)/factor,v))good++
    }
    return good>=probe.length*.9
  })
  if(!scale)return
  // Integer storage always reads a zero code back as positive zero.
  const codes=new Uint16Array(count)
  const exceptions:number[]=[]
  const map=new Map<number|symbol,number>()
  let index=0
  for(const lap of session.laps){
    const xs=lap.values[id]
    if(!xs||xs.length!==lap.time.length)return
    for(let i=0;i<xs.length;i++){
      const v=xs[i],n=Math.round(v*scale)
      if(n>=-bias&&n<bias&&Object.is((n||0)/scale,v)){
        codes[index++]=n+bias
        continue
      }
      const key=Object.is(v,-0)?negativeZero:v
      let code=map.get(key)
      if(code===undefined){
        if(map.size===1024)return
        code=2*bias+exceptions.length
        exceptions.push(v)
        map.set(key,code)
      }
      codes[index++]=code
    }
  }
  return {id,codes,scale,table:Float64Array.from(exceptions)}
}

// Consume only after verification and alignment. A channel with too many
// distinct readings, including fractional beacon values, stays untouched.
export function compactSize(session:Session){
  const count=session.laps.reduce((sum,l)=>sum+l.time.length,0)
  // Bound setup work on the UI thread and avoid repeatedly decoding
  // individual traces that would be too large to keep in the cache.
  if(count<minSamples||count*session.channels.length<1_000_000||
    session.laps.length*session.channels.length>50_000||
    session.laps.some(l=>l.time.byteLength>maxDecoded/8))return 0
  return count
}

export function compactChannel(session:Session,id:string,count:number){
  if(!count||/^(?:speed|lat|lon|gps_.*)$/.test(id))return
  const column=encode(session,id,count)
  if(column)for(const lap of session.laps)delete lap.values[id]
  return column
}

export function compact(session:Session){
  const result:EncodedColumn[]=[]
  const count=compactSize(session)
  if(!count)return result
  for(const {id} of session.channels){
    if(!session.laps[0].values[id])continue // already packed in the CSV worker
    const column=compactChannel(session,id,count)
    if(column)result.push(column)
  }
  return result
}

type Storage={columns:Map<string,EncodedColumn>,cache:Map<number,Float64Array>}
const storage=new WeakMap<Session['laps'],Storage>()
export function compactStorage(s:Session){return storage.get(s.laps)}

// Preserve the read-only lap.values interface. Decode only requested lap
// slices. Limit the cache across all channels, including when users browse
// many laps. Bookmark-only reopens share the same immutable lap objects.
export function expandOnDemand(session:Session,columns:EncodedColumn[]){
  if(!columns.length)return
  const cache=new Map<number,Float64Array>()
  let used=0
  storage.set(session.laps,{columns:new Map(columns.map(c=>[c.id,c])),cache})
  let offset=0
  for(const [i,lap] of session.laps.entries()){
    const start=offset,size=lap.time.length
    offset+=size
    for(const [j,{id,codes,table,scale}] of columns.entries()){
      const key=i*columns.length+j
      Object.defineProperty(lap.values,id,{enumerable:true,get(){
        const hit=cache.get(key)
        if(hit){
          cache.delete(key)
          cache.set(key,hit)
          return hit
        }
        const values=new Float64Array(size)
        if(scale){
          for(let k=0;k<size;k++){
            const code=codes[start+k]
            values[k]=code<2*bias?(code-bias)/scale:table[code-2*bias]
          }
        }else for(let k=0;k<size;k++)values[k]=table[codes[start+k]]
        while(cache.size&&used+values.byteLength>maxDecoded){
          const oldest=cache.keys().next().value!
          used-=cache.get(oldest)!.byteLength
          cache.delete(oldest)
        }
        if(values.byteLength<=maxDecoded){
          cache.set(key,values)
          used+=values.byteLength
        }
        return values
      }})
    }
  }
}
