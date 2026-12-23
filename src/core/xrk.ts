// Narrow native reader. Layout reference: libxrk v0.14.1, see docs/xrk.md.
// No resynchronisation, inferred laps or partial success on unknown records.
import {buildTimedLaps,type Segment} from './aim'
import {checkGpsSpeed,gpsRecords,projectGps} from './xrk-gps'
import type {Channel,Session} from './model'

const maxBytes=96*1024*1024
const maxRows=2_000_000
const maxLaps=4096
function reject(reason:string):never{
  throw Error('Native XRK/XRZ: '+reason+'. Check the original recording or export an AiM CSV from Race Studio.')
}

// Bound each transform write as well as total output. Feeding a single large
// compressed buffer could allocate the entire expansion before the first read.
type Source=ArrayBuffer|Uint8Array<ArrayBuffer>
export async function inflateXrz(input:Uint8Array<ArrayBuffer>){
  let offset=0,total=0
  const reader=new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller){
      if(offset===input.length){controller.close();return}
      const part=input.subarray(offset,offset+8192)
      controller.enqueue(part)
      offset+=part.length
    }
  }).pipeThrough(new DecompressionStream('deflate')).getReader()
  const chunks:Uint8Array[]=[]
  for(;;){
    const item=await reader.read().catch(()=>reject('damaged or incomplete zlib stream'))
    if(item.done)break
    total+=item.value.length
    if(total>maxBytes){
      await reader.cancel().catch(()=>{})
      reject('expanded recording exceeds 96 MiB')
    }
    chunks.push(item.value)
  }
  const result=new Uint8Array(total)
  let i=0
  for(const chunk of chunks){result.set(chunk,i);i+=chunk.length}
  return result
}

type Auxiliary=Channel & {scale?:number,gear?:boolean,hidden?:boolean}
type Definition=Auxiliary & {limit:number,min:number,periodMs:number}
// The desktop can expose auxiliary float channels. All container, clock,
// calibration, speed selection and distance checks still apply.
type ExtraChannels={
  identify:(name:string,unit:number)=>Auxiliary
  observed:(column:Definition,values:Float32Array)=>void
  receiver:(data:DataView,offsets:number[],gps:ReturnType<typeof gpsRecords>)=>void
}
function identify(name:string,unit:number,display:number,periodMs:number):Definition|undefined{
  const base={name,periodMs,min:0}
  // Only accept observed name/unit/display combinations. In particular a wheel
  // speed or a speed limit must never select the distance channel by unit alone.
  if((display===0&&/^(?:(?:gps|vehicle)[ _])?speed$/i.test(name)&&(unit===16||unit===20))||
     (display===128&&unit===16&&/^(?:(?:ref|gps|ground|vehicle)[ _])?speed$/i.test(name)))
    return {...base,id:'speed',unit:'km/h',limit:500}
  if(/^(?:(?:ref|engine|motor)[ _])?rpm$/i.test(name)&&unit===15&&display===0)
    return {...base,id:'rpm',unit:'rpm',limit:40000}
  if((unit===1&&display===0&&/^(throttle(?: position)?|tps)$/i.test(name))||
     (unit===129&&display===14&&/(?:^|[ _])throttle$/i.test(name)))
    return {...base,id:'throttle',unit:'%',limit:100}
  if(unit===14&&((display===0&&/^brake(?: pressure)?$/i.test(name))||
     (display===130&&/(?:^|[ _])brake pressure$/i.test(name))))
    return {...base,id:'brake',unit:'bar',limit:400}
  if(unit===145&&display===16&&/(?:^|[ _])water temp(?:erature)?$/i.test(name))
    return {...base,id:'water_temp',unit:'°C',min:-80,limit:250}
}

export async function decodeXrk(source:Source,format:'xrk'|'xrz',extra?:ExtraChannels){
  const maxChannels=extra?128:5
  if(source.byteLength>maxBytes)reject('recording exceeds 96 MiB')
  // Archive payloads are views into the verified envelope. Neither the
  // settings before the view nor the SHA footer after it are native records.
  const input=source instanceof Uint8Array?source:new Uint8Array(source)
  const bytes=format==='xrz'?await inflateXrz(input):input
  const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const u16=(i:number)=>data.getUint16(i,true)
  const u32=(i:number)=>data.getUint32(i,true)
  const zero=(a:number,b:number)=>bytes.subarray(a,b).every(n=>!n)
  function frame(i:number,token:string,bound:number){
    if(i+20>bound||bytes[i]!==60||bytes[i+1]!==104||bytes[i+10]!==1||bytes[i+11]!==62)
      reject('incomplete or unknown record version')
    const start=i+12,end=start+u32(i+6)
    if(end+8>bound||bytes[end]!==60||bytes[end+7]!==62)reject('incomplete record')
    for(let k=0;k<4;k++){
      if(bytes[i+2+k]!==token.charCodeAt(k)||bytes[end+1+k]!==bytes[i+2+k])
        reject('unknown or mismatched record type')
    }
    let sum=0
    for(let j=start;j<end;j++)sum+=bytes[j]
    if((sum&65535)!==u16(end+5))reject('record checksum failed')
    return {start,end,next:end+8}
  }

  const cfg=frame(0,'CNF ',bytes.length)
  const columns:Definition[]=[]
  const groups=new Map<number,number[]>()
  const grouped=new Set<number>()
  for(let p=cfg.start;p<cfg.end;){
    if(bytes[p+2]===71){
      const {start:s,end,next}=frame(p,'GRP ',cfg.end)
      const id=u16(s),count=u16(s+2)
      if(groups.has(id)||count<1||count>maxChannels||end-s!==4+2*count)
        reject('invalid sample group definition')
      const members=Array.from({length:count},(_,j)=>u16(s+4+j*2))
      for(const member of members){
        if(grouped.has(member))reject('duplicate sample group member')
        grouped.add(member)
      }
      groups.set(id,members)
      p=next
      continue
    }
    const {start:s,end,next}=frame(p,'CHS ',cfg.end)
    if(end-s!==112||columns.length>=maxChannels||u16(s)!==columns.length||
      u32(s+16)!==1||u32(s+20)!==6||u32(s+72)!==4||
      !zero(s+2,s+12)||!zero(s+14,s+16)||!zero(s+56,s+64)||!zero(s+68,s+72)||!zero(s+76,s+96))
      reject('unsupported channel configuration')
    const period=u32(s+64)/1000
    if(!Number.isInteger(period)||period<1||period>1000)reject('unsupported sampling period')
    const cal=[96,100,104,108].map(at=>data.getFloat32(s+at,true))
    if(!cal.every(Number.isFinite)||cal[0]!==0||!(cal[1]===1||(cal[1]===0&&!(bytes[s+12]&128)))||cal[2]>cal[3])
      reject('unsupported channel calibration')
    const label=bytes.subarray(s+32,s+56)
    const nul=label.indexOf(0)
    if(nul<1||!zero(s+32+nul,s+56))reject('invalid channel label')
    const name=String.fromCharCode(...label.subarray(0,nul))
    if(!/^[a-z0-9 _-]+$/i.test(name))reject('unsupported channel label')
    const col:Definition=identify(name,bytes[s+12],bytes[s+13],period)??(extra?
      {...extra.identify(name,bytes[s+12]),periodMs:period,min:-Infinity,limit:Infinity}:
      reject('unsupported channel name or unit'))
    if(col.id==='speed'&&/wheel|^whl/i.test(String.fromCharCode(...bytes.subarray(s+24,s+32))))
      reject('ambiguous wheel speed channel')
    if((!extra||col.id==='speed')&&columns.some(c=>c.id===col.id))reject('ambiguous duplicate channel')
    columns.push(col)
    p=next
  }
  if(extra){
    const counts=new Map<string,number>()
    for(const c of columns)counts.set(c.id,(counts.get(c.id)??0)+1)
    const used=new Map<string,number>()
    for(const c of columns)if((counts.get(c.id)??0)>1){
      const base='xrk:'+c.name.toLowerCase()
      const n=(used.get(base)??0)+1
      used.set(base,n)
      c.id=base+(n===1?'':':'+n)
    }
  }
  const speed=columns.find(c=>c.id==='speed')
  if(!speed)reject('a verified speed channel is required')

  if(speed.periodMs>500)reject('speed samples too far apart')
  for(const members of groups.values()){
    if(members.some(i=>!columns[i]||columns[i].periodMs!==columns[members[0]].periodMs))
      reject('unknown sample group member or inconsistent group cadence')
  }

  // Validate packet envelopes and independent per-channel clocks before
  // allocating sample storage. Groups share a clock, M blocks can overlap
  // other channels in time. Never silently prefer one encoding over another.
  const counts=columns.map(()=>0),encodings=columns.map(()=>0)
  const segments:Segment[]=[]
  const gpsOffsets:number[]=[]
  let gpsToken=''
  let origin=-1,lastMs=-1,endMs=0,firstNumber=0,lapSize=0,shortest=Infinity
  function scan(store?:Float32Array[]){
    function samples(index:number,op:number,clock:number,offset:number,n:number){
      const col=columns[index]
      if(!col||grouped.has(index)!==(op===71)||(encodings[index]&&encodings[index]!==op))
        reject('unknown or conflicting sample channel')
      encodings[index]=op
      if(origin<0)origin=clock
      const ms=clock-origin
      if(clock<0||ms!==counts[index]*col.periodMs||clock+(n-1)*col.periodMs>0x7fffffff)
        reject('missing, repeated or misaligned sample time')
      if(counts[index]+n>maxRows)reject('oversized sample set')
      for(let j=0;j<n;j++){
        const value=data.getFloat32(offset+4*j,true)
        const invalid=!Number.isFinite(value)||value<col.min||value>col.limit
        if(invalid&&(!extra||col.id==='speed'))reject('sample outside the supported range')
        const badGear=col.gear&&(!Number.isInteger(value)||value<0||value>12)
        if(store)store[index][counts[index]+j]=invalid||badGear?NaN:value
      }
      counts[index]+=n
      lastMs=Math.max(lastMs,ms+(n-1)*col.periodMs)
    }
    for(let p=cfg.next;p<bytes.length;){
      if(bytes[p]===40){
        if(p+11>bytes.length)reject('incomplete sample')
        const op=bytes[p+1],clock=data.getInt32(p+2,true),id=u16(p+6)
        if(op===71){
          const members=groups.get(id)
          if(!members)reject('undefined sample group')
          const stop=p+8+4*members.length
          if(bytes[stop]!==41)reject('incomplete sample group')
          for(let k=0;k<members.length;k++)samples(members[k],op,clock,p+8+k*4,1)
          p=stop+1
        }else if(op===83||op===77){
          const n=op===77?u16(p+8):1,offset=p+(op===77?10:8)
          if(!n||bytes[offset+4*n]!==41)reject('incomplete sample block')
          samples(id,op,clock,offset,n)
          p=offset+4*n+1
        }else reject('unknown sample type')
        continue
      }
      if(store){p+=20+u32(p+6);continue} // all frames verified in the first pass
      if(bytes[p+2]===71){
        const token=bytes[p+5]===49?'GPS1':'GPS '
        const {start,end,next}=frame(p,token,bytes.length)
        if(gpsToken&&gpsToken!==token)reject('ambiguous GPS sources')
        gpsToken=token
        if(start===end||(end-start)%56||gpsOffsets.length+(end-start)/56>500000)
          reject('invalid or oversized GPS payload')
        for(let i=start;i<end;i+=56)gpsOffsets.push(i)
        p=next
        continue
      }
      const {start:s,end,next}=frame(p,'LAP ',bytes.length)
      // Both supported layouts use the same outer frame version. Validate
      // length before reading fields and never guess between two clocks.
      const size=end-s
      if((size!==20&&size!==32)||(lapSize&&size!==lapSize))reject('unsupported or mixed lap layouts')
      if(!segments.length){lapSize=size;firstNumber=u16(s+2)}
      const clockAt=end-4
      if(u16(s)!==0||!zero(s+8,clockAt)||firstNumber>1||
         u16(s+2)!==firstNumber+segments.length||segments.length>=maxLaps)
        reject('unsupported or missing lap markers')
      const duration=u32(s+4),finish=u32(clockAt)-origin
      if(origin<0||duration<2*speed!.periodMs||finish!==endMs+duration)reject('inconsistent lap clock')
      if(segments.length)shortest=Math.min(shortest,duration)
      segments.push({start:endMs/1000,end:finish/1000,number:segments.length,kind:segments.length?'lap':'out'})
      endMs=finish
      p=next
    }
  }
  scan()
  if(segments.length<3||lastMs<endMs||lastMs-endMs>=shortest/2)
    reject('need an out lap and two timed laps with complete sample coverage')
  if(columns.some((c,i)=>counts[i]*c.periodMs<=lastMs||(counts[i]-1)*c.periodMs<endMs))
    reject('incomplete channel sample coverage')
  const samples=counts.map(n=>new Float32Array(n))
  counts.fill(0)
  scan(samples)
  const gps=gpsOffsets.length?gpsRecords(data,gpsOffsets,origin,lastMs,reject):undefined

  // A sorted union of actual knots, never a synthetic highest-rate clock.
  const grid=new Float64Array(Math.min(maxRows,counts.reduce((a,b)=>a+b,gpsOffsets.length)))
  const due=columns.map(()=>0)
  let rows=0,fix=0
  for(;;){
    let ms=gps?.time[fix]??Infinity
    for(const next of due)if(next<ms)ms=next
    if(ms>lastMs)break
    if(rows>=maxRows)reject('oversized mixed-rate sample set')
    grid[rows++]=ms
    if(gps?.time[fix]===ms)fix++
    for(let j=0;j<due.length;j++)if(due[j]===ms)due[j]+=columns[j].periodMs
  }
  const time=grid.subarray(0,rows)
  if((gps||extra)&&rows*(columns.length+(gps?7:0))>12000000)reject('oversized GPS and channel grid')
  const series=new Map<Definition,Float64Array>()
  for(const [j,col] of columns.entries()){
    if(col.hidden)continue
    const raw=samples[j],values=new Float64Array(rows)
    extra?.observed(col,raw)
    for(let i=0;i<rows;i++){
      const pos=time[i]/col.periodMs,k=Math.floor(pos)
      const value=k===pos||col.gear?raw[k]:k+1<raw.length?raw[k]+(pos-k)*(raw[k+1]-raw[k]):NaN
      values[i]=value*(col.scale??1)
    }
    series.set(col,values)
  }
  const firstTimedMs=Math.round(segments[1].start*1000)
  if(gps&&/^gps[ _]speed$/i.test(speed.name)){
    checkGpsSpeed(gps,samples[columns.indexOf(speed)],speed.periodMs,firstTimedMs,endMs,reject)
  }
  if(gps&&extra)extra.receiver(data,gpsOffsets,gps)
  const receiver=gps&&projectGps(gps,time,series.get(speed)!,firstTimedMs,endMs,reject)
  for(let i=0;i<time.length;i++)time[i]/=1000
  return {columns:columns.filter(c=>!c.hidden),series,speed,time,segments,tailMs:lastMs-endMs,origin,gps,receiver}
}

export async function parseXrk(source:Source,format:'xrk'|'xrz',extra?:ExtraChannels):Promise<Session>{
  const {columns,series,speed,time,segments,tailMs,gps,receiver,origin}=await decodeXrk(source,format,extra)
  const warnings=['Experimental native import. Only synthetic files verified. Sample values have no individual checksums.']
  const gpsOnly=!gps&&/^gps[ _]speed$/i.test(speed.name)
  if(gpsOnly)
    warnings.push('GPS speed has no separate receiver records. Stops and signal loss cannot be distinguished. Check the source before comparing.')
  if(tailMs)warnings.push('Excluded '+(tailMs/1000).toFixed(3)+' s after the last complete lap marker.')
  if(columns.some(c=>c.periodMs!==speed.periodMs))
    warnings.push('Mixed rates. Values between recorded samples are linear estimates. Sample spacing in ms: '+
      columns.map(c=>c.name+' '+c.periodMs).join(', ')+'.')
  const step=speed.periodMs/1000
  const channels:Channel[]=[...columns]
  const all=new Map<Channel,Float64Array>(series)
  if(gps&&receiver){
    const add=(id:string,name:string,unit:string,values:Float64Array)=>{
      const c={id,name,unit}
      channels.push(c)
      all.set(c,values)
    }
    add('lat','GPS Latitude','°',receiver.lat)
    add('lon','GPS Longitude','°',receiver.lon)
    add('gps_speed','Receiver speed','km/h',receiver.kmh)
    add('gps_alt','GPS ellipsoid height','m',receiver.alt)
    add('gps_accuracy','GPS position accuracy','m',receiver.accuracy)
    const excluded=gps.time.length-gps.valid
    if(excluded)warnings.push('Excluded '+excluded+' GPS fixes. The map leaves gaps where reception was unreliable.')
    warnings.push('GPS uses logger time. Map estimates span up to '+receiver.span+' ms between valid fixes. Receiver channels keep their original sample times. Distance uses '+speed.name+'.')
    if(gps.unchecked)warnings.push('Receiver time unavailable on '+gps.unchecked+' GPS records. Clock agreement could not be checked there.')
  }
  const laps=buildTimedLaps({columns:channels,series:all,canon:{speed},time,gapLimit:step+1e-8,
    resets:[],warnings,mapPath:receiver?.path},segments)
  if(laps.length!==segments.length||laps.slice(1).some(l=>l.invalid))reject('inconsistent lap timing or distance')
  const brake=columns.find(c=>c.id==='brake')
  if(brake&&brake.periodMs>500)
    warnings.push('Pressure samples are more than 500 ms apart. Only measured pressure points are shown.')
  // A zero can distort the speed integral on either side of a beacon.
  // Include the bracketing native ticks, even for off-grid lap cuts.
  let tick=0
  const speeds=series.get(speed)!
  for(const lap of laps){
    if(gpsOnly){
      while(tick<time.length&&time[tick]<=lap.start-step+1e-9)tick++
      const end=lap.start+lap.time[lap.time.length-1]+step-1e-9
      for(let i=tick;i<time.length&&time[i]<end;i++){
        if(speeds[i]===0){lap.unverifiedGpsZero=true;break}
      }
    }
    // A faster auxiliary channel does not improve the time resolution of speed.
    lap.gap=step
    if(!brake)continue
    // The union grid and off-grid lap cuts add estimated values. Keep the
    // measured knots distinct and apply the same pressure limit as CSV.
    const dense=lap.values.brake
    const measured=brake.periodMs<=500?dense.slice():dense
    for(let i=0;i<measured.length;i++){
      const ms=Math.round((lap.start+lap.time[i])*1000)
      if(ms%brake.periodMs!==0)measured[i]=NaN
    }
    lap.values.brake=measured
    lap.pressureLimit={ids:['brake'],seconds:.5+1e-8}
    lap.pressure={id:'brake',values:dense,interval:brake.periodMs/1000}
  }
  const timing={first:0,last:time[time.length-1],basis:'LAP markers relative to the first logger sample',loggerOrigin:origin/1000}
  return {name:'AiM recording',format,channels:channels.map(({id,name,unit})=>({id,name,unit})),laps,warnings,timing}
}
