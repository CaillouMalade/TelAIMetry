import {importAimBytes} from '../../src/core/aim'
import {csvMetadata,type SessionData} from './catalog'
import {alignSession} from '../../src/core/analysis'
import {gpsSignals,identify,native,steering,type Exclusion,type Native} from './sensors'
import {inflateXrz,parseXrk} from '../../src/core/xrk'
import {parseLogger} from './logger'
import type {Channel} from '../../src/core/model'

async function readPadded(raw:Uint8Array<ArrayBuffer>):Promise<SessionData> {
  const samples:Record<string,Native>=Object.create(null)
  const unsupported:Exclusion[]=[],additional:Channel[]=[]
  const session=await parseXrk(raw,'xrk',{
    identify(name,unit) {
      const result=identify(name,unit,6,4)
      if ('reason' in result) {
        unsupported.push(result)
        return {name,id:'omitted:'+unsupported.length,unit:'',hidden:true}
      }
      const gear=result.common==='gear'
      return {name,id:gear?'gear':result.id,unit:result.unit,gear,scale:unit===(128|21) ? .001 : 1}
    },
    observed({id,periodMs:period,scale=1,gear},values) {
      const time=Float64Array.from({length:values.length},(_,i)=>i*period/1000)
      samples[id]=native(time,Float64Array.from(values,v=>v*scale),gear)
    },
    receiver(data,offsets,fixes) {
      const time=fixes.time.map(t=>t/1000)
      for (const [id,v] of Object.entries({lat:fixes.lat,lon:fixes.lon,gps_alt:fixes.alt,gps_speed:fixes.kmh}))
        samples[id]=native(time,v)
      for (const [id,name,unit,step,v] of gpsSignals(data,offsets,fixes)) {
        if (!v.some(Number.isFinite)) {unsupported.push({name,reason:'No valid receiver observations'});continue}
        samples[id]=native(time,v,step)
        if (id!=='gps_accuracy') additional.push({id,name,unit})
      }
    }
  })
  if (samples.gear) for (const l of session.laps) l.gearId='gear'
  session.channels.push(...additional)
  return {...session,unsupported,samples}
}

export type Format='csv'|'xrk'|'xrz'
export async function readRecording(bytes:Uint8Array<ArrayBuffer>,format:Format):Promise<SessionData> {
  if (!bytes.length) throw Error('This file is empty.')
  if (bytes.length>96*1024**2) throw Error('Recording exceeds 96 MiB. Export fewer laps or channels.')
  let session:SessionData
  if (format==='csv') {
    const parsed=importAimBytes(bytes)
    session=parsed.session
    session.metadata=csvMetadata(parsed.metadata)
    session.unsupported=parsed.omitted?.map(name=>({name,reason:'No numeric samples'}))
  } else {
    const raw=format==='xrz'?await inflateXrz(bytes):bytes
    // Keep the stricter space-padded profile on its own validation path.
    session=raw[5]===0 && String.fromCharCode(...raw.subarray(0,5))==='<hCNF'
      ?parseLogger(raw,format):await readPadded(raw)
    session.format=format
  }
  if (!session.laps.some(l=>!l.invalid))
    throw Error('No complete, timed lap with reliable distance. Check lap markers, speed units and GPS coverage.')
  const excluded=session.channels.filter(c=>steering.test(c.name+' '+c.id)||
    (session.samples?.[c.id]&&!session.samples[c.id].values.some(Number.isFinite)))
  if (excluded.length) {
    for (const {id,name} of excluded) {
      (session.unsupported??=[]).push({name,reason:steering.test(name+' '+id)?'Steering calibration is unreliable':'No finite observations'})
      if (session.samples) delete session.samples[id]
    }
    session.channels=session.channels.filter(c=>!excluded.includes(c))
    for (const lap of session.laps) for (const c of excluded) delete lap.values[c.id]
  }
  if (format==='csv') {
    const gear=session.channels.filter(c=>/^(?:(?:actual|selected|ecu|current)[ _])?gear$/i.test(c.name)&&/^(?:|#|gear|-)$/i.test(c.unit))
    if (gear.length===1) for (const l of session.laps) {
      const id=gear[0].id,values=l.values[id]
      if (!values) continue
      for (let i=0;i<values.length;i++) if (!Number.isInteger(values[i])||values[i]<0||values[i]>12) values[i]=NaN
      l.gearId=id
    }
  }
  const names=new Map<string,number>()
  for (const c of session.channels) {
    const key=c.name.toLowerCase()
    const n=(names.get(key)??0)+1
    names.set(key,n)
    if (n>1) c.name+=' · '+n
  }
  alignSession(session)
  return session
}

// Transfer each backing store only once. Adjacent laps may share a cut.
export function transfers(session:SessionData) {
  const buffers=new Set<ArrayBuffer>()
  for (const v of Object.values(session.samples??{})) {
    for (const a of [v.time,v.values]) if (a.buffer instanceof ArrayBuffer) buffers.add(a.buffer)
  }
  for (const lap of session.laps) {
    for (const a of [lap.time,lap.distance,lap.position?.lat,lap.position?.lon,
      lap.pressure?.values,...Object.values(lap.values)]) {
      if (a?.buffer instanceof ArrayBuffer) buffers.add(a.buffer)
    }
  }
  return [...buffers]
}
