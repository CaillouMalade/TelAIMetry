import {Buffer} from 'node:buffer'
import {lapV2,record,syntheticXrk} from './xrk.ts'

export function group(id:number,members:number[]){
  const b=Buffer.alloc(4+2*members.length)
  b.writeUInt16LE(id)
  b.writeUInt16LE(members.length,2)
  members.forEach((m,i)=>b.writeUInt16LE(m,4+i*2))
  return record('GRP',b)
}

export function packet(op:'G'|'M'|'S',id:number,clock:number,values:number[]){
  const header=op==='M'?10:8
  const b=Buffer.alloc(header+4*values.length+1)
  b.write('('+op)
  b.writeInt32LE(clock,2)
  b.writeUInt16LE(id,6)
  if(op==='M')b.writeUInt16LE(values.length,8)
  values.forEach((v,i)=>b.writeFloatLE(v,header+4*i))
  b[b.length-1]=41
  return b
}

// Synthetic 300 m circle. A 10 s and an 11 s lap, with a shared speed at
// both crossings. Use a 5 Hz group in reverse channel order, 20 Hz bursts
// and a separate 10 Hz sample stream on a nonzero logger clock.
export function grouped(localized=false){
  const origin=12000,channels=syntheticXrk().config.subarray(12,-8)
  const defs=[200,50,200,100].map((step,i)=>{
    const payload=channels.subarray(132*i+12,132*i+124)
    payload.writeUInt32LE(1000*step,64)
    return record('CHS',payload)
  })
  const grp=group(7,[2,0])
  const cfg=record('CNF',Buffer.concat([...defs,grp]))
  const first=5000,second=15000,end=26000
  const parts:Buffer[]=[]
  for(let ms=0;ms<=end;ms+=100){
    if(ms%200===0){
      const speed=localized?(ms>=18600&&ms<=20400?54:108):ms<=second?108:ms===end?108:98
      parts.push(packet('G',7,origin+ms,[ms%1000/10,speed]))
    }
    parts.push(packet('S',3,origin+ms,[ms/100]))
    if(ms%500===0){
      const revs=Array.from({length:ms===end?1:10},(_,i)=>3000+ms/50+i)
      parts.push(packet('M',1,origin+ms,revs))
    }
  }
  const laps=[first,second,end].map((finish,i,ends)=>{
    const payload=Buffer.alloc(20)
    payload.writeUInt16LE(i+1,2)
    payload.writeUInt32LE(finish-(ends[i-1]??0),4)
    payload.writeUInt32LE(origin+finish,16)
    return record('LAP',payload)
  })
  const stream=Buffer.concat(parts)
  return {origin,defs,grp,cfg,parts,stream,laps,raw:Buffer.concat([cfg,stream,...laps])}
}

// Two matching losses of GPS speed at different positions. Length agreement
// cannot prove the apparent stops when there are no independent receiver fixes.
export function unconfirmedStops(gps=true,drop=true){
  const {origin,defs,grp,parts,laps}=grouped(true)
  if(gps){
    const speed=defs[0].subarray(12,-8)
    speed.write('GPS Speed',32)
    defs[0]=record('CHS',speed)
  }
  if(drop)for(const p of parts){
    if(p[1]!==71)continue
    const ms=p.readInt32LE(2)-origin
    if(ms>=6600&&ms<7600||ms>=21600&&ms<22600)p.writeFloatLE(0,12)
  }
  return Uint8Array.from(Buffer.concat([record('CNF',Buffer.concat([...defs,grp])),...parts,...laps]))
}

// Constant X near the equator, with a circle in the Y/Z plane. ECEF values
// are integer cm and cm/s. The receiver crosses a GPS week boundary at 2 s.
export function receiverRecord(ms:number,localized=false){
  const b=Buffer.alloc(56)
  const weekMs=604800000,tow=weekMs-2000+ms
  b.writeInt32LE(12000+ms)
  b.writeUInt32LE(tow%weekMs,4)
  b.writeUInt16LE(2200+Math.floor(tow/weekMs),12)
  b[14]=3;b[15]=13;b[51]=9
  const second=ms>=15000
  // Exact integral of the two 200 ms ramps and 1.8 s at half speed.
  const t=ms-18400
  const lost=t<=0?0:t<200?t*t/800:t<=2000?50+(t-200)/2:t<2200?1000-(2200-t)**2/800:1000
  const progress=localized?(ms-5000-lost)/10000:(ms-(second?15000:5000))/(second?11000:10000)
  const phase=progress*2*Math.PI,r=30000/(2*Math.PI)
  const speed=localized?3000-1500*Math.max(0,Math.min(1,t/200,(2200-t)/200)):second?30000/11:3000
  b.writeInt32LE(637816200,16)
  b.writeInt32LE(Math.round(r*Math.sin(phase)),20)
  b.writeInt32LE(Math.round(r*Math.cos(phase)),24)
  b.writeUInt32LE(125,28)
  b.writeInt32LE(Math.round(speed*Math.cos(phase)),36)
  b.writeInt32LE(Math.round(-speed*Math.sin(phase)),40)
  b.writeUInt32LE(20,44)
  b.writeUInt16LE(160,48)
  return b
}
export function withGps(change?:(b:Buffer,ms:number)=>void,localized=false,layout:1|2=1){
  const packets:Buffer[]=[]
  for(let t=25;t<26000;t+=100){
    const data=receiverRecord(t,localized)
    change?.(data,t)
    packets.push(data)
  }
  const {cfg,stream,laps}=grouped(localized)
  return Buffer.concat([cfg,record('GPS',Buffer.concat(packets.slice(0,100))),stream,
    record('GPS',Buffer.concat(packets.slice(100))),...(layout===2?laps.map(lapV2):laps)])
}
