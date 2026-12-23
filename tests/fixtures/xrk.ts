// Purely synthetic wire data. No recorded bytes, names or timestamps.
import {Buffer} from 'node:buffer'

export function record(token:string,payload:Buffer,version=1){
  const tag=Buffer.from(token.padEnd(4))
  const head=Buffer.alloc(12),tail=Buffer.alloc(8)
  head.write('<h')
  tag.copy(head,2)
  head.writeUInt32LE(payload.length,6)
  head[10]=version
  head[11]=tail[7]=62
  tail[0]=60
  tag.copy(tail,1)
  tail.writeUInt16LE(payload.reduce((sum,value)=>sum+value,0)&65535,5)
  return Buffer.concat([head,payload,tail])
}
export function syntheticXrk(){
  const names=['Speed','Engine RPM','Throttle','Brake Pressure']
  const config=record('CNF',Buffer.concat(names.map((name,i)=>{
    const channel=Buffer.alloc(112)
    channel.writeUInt16LE(i)
    channel[12]=[16,15,1,14][i]
    channel[16]=1
    channel[20]=6
    channel.write('SYN',24)
    channel.write(name,32)
    channel.writeUInt32LE(100000,64)
    channel[72]=4
    return record('CHS',channel)
  })))
  const samples=Buffer.alloc(251*4*13)
  for(let row=0;row<=250;row++){
    for(let j=0;j<4;j++){
      const offset=(row*4+j)*13
      samples.write('(S',offset)
      samples.writeInt32LE(row*100,offset+2)
      samples.writeUInt16LE(j,offset+6)
      samples.writeFloatLE([108,3000+row,50,2.25][j],offset+8)
      samples[offset+12]=41
    }
  }
  // First timed crossing falls between samples. Known difference +0.100 s.
  const laps=[5000,14950,25000].map((finish,n,ends)=>{
    const payload=Buffer.alloc(20)
    payload.writeUInt16LE(n,2)
    payload.writeUInt32LE(finish-(ends[n-1]??0),4)
    payload.writeUInt32LE(finish,16)
    return record('LAP',payload)
  })
  return {config,samples,laps,raw:Buffer.concat([config,samples,...laps])}
}

// Alternate 5 Hz RPM with 10 Hz speed on a nonzero logger clock.
export function mixedXrk(){
  const {config,samples,laps}=syntheticXrk()
  const channels=config.subarray(12,-8)
  const rpm=channels.subarray(132+12,132+124)
  rpm.writeUInt32LE(200000,64)
  const cfg=record('CNF',Buffer.concat([channels.subarray(0,132),record('CHS',rpm),channels.subarray(264)]))
  const parts=[cfg]
  for(let i=0;i<samples.length;i+=13){
    const packet=samples.subarray(i,i+13)
    const ms=packet.readInt32LE(2)
    if(packet.readUInt16LE(6)===1&&ms%200)continue
    packet.writeInt32LE(ms+5000,2)
    parts.push(packet)
  }
  for(const rec of laps){
    const payload=rec.subarray(12,-8)
    payload.writeUInt32LE(payload.readUInt32LE(16)+5000,16)
    parts.push(record('LAP',payload))
  }
  return Buffer.concat(parts)
}

// Same framing version. Only the LAP payload layout changes.
export function lapV2(frame:Buffer){
  const v2=Buffer.alloc(32)
  frame.copy(v2,0,12,20)
  frame.copy(v2,28,28,32)
  return record('LAP',v2)
}
