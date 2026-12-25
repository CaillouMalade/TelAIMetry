import type {Details,SessionData} from './catalog'

// An import needs only the summary. Its samples never leave the worker.
export type Decoded={details:Details;session?:SessionData;bytes:number}

// Every outcome of a worker must settle, or the workspace stays busy until a
// restart. An engine that kills the worker without an event still cannot.
export function reply(worker:Pick<Worker,'onmessage'|'onerror'|'onmessageerror'>) {
  return new Promise<Decoded>((resolve,reject)=>{
    worker.onmessage=({data})=>data?.decoded?resolve(data.decoded):
      reject(Error(data?.error||'Could not decode this recording.'))
    worker.onerror=()=>reject(Error('The recording reader stopped. Reopen the file or export fewer laps or channels.'))
    worker.onmessageerror=()=>reject(Error('Could not receive the decoded recording. Reopen the file.'))
  })
}

// Run a few tasks at once. After a failure start nothing new, wait for the
// tasks already running and report the earliest failure in input order.
export async function pooled<T,R>(items:T[],limit:number,task:(item:T,index:number)=>Promise<R>) {
  const results:R[]=[],failures:{index:number;error:unknown}[]=[]
  let next=0
  async function lane() {
    while (next<items.length&&!failures.length) {
      const index=next++
      try {results[index]=await task(items[index],index)}
      catch (error) {failures.push({index,error})}
    }
  }
  await Promise.all(Array.from({length:Math.min(limit,items.length)},lane))
  if (failures.length) throw failures.sort((a,b)=>a.index-b.index)[0].error
  return results
}

// Recently opened recordings, for this window only. The caller's key names
// content the host has just verified, so an entry can never be stale.
// Nothing here is written to disk. Oldest entries leave first.
export class Recent {
  private readonly items=new Map<string,Decoded>()
  private total=0
  constructor(private readonly limit=256*1024**2) {}
  get(key:string) {
    const hit=this.items.get(key)
    if (hit) {
      this.items.delete(key)
      this.items.set(key,hit)
    }
    return hit
  }
  put(key:string,value:Decoded) {
    this.drop(key)
    if (!value.session||value.bytes>this.limit) return
    this.items.set(key,value)
    this.total+=value.bytes
    for (const oldest of this.items.keys()) {
      if (this.total<=this.limit) break
      this.drop(oldest)
    }
  }
  private drop(key:string) {
    this.total-=this.items.get(key)?.bytes??0
    this.items.delete(key)
  }
}
