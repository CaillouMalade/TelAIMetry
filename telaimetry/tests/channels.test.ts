import assert from 'node:assert/strict'
import test from 'node:test'
import {deflateSync} from 'node:zlib'
import {sessionCsv} from '../../tests/fixtures/generate'
import {packet} from '../../tests/fixtures/grouped'
import {record,syntheticXrk} from '../../tests/fixtures/xrk'
import {curve,observations,recording,reduce,signalKey,tracesFor} from '../src/analysis'
import {readRecording,transfers} from '../src/reader'
import {atNative,identify,native} from '../src/sensors'
import {loggerFixture} from './synthetic'

function moreChannels() {
  const raw=Buffer.from(loggerFixture().raw),end=12+raw.readUInt32LE(6)
  const defs=[['Damper',12],['Damper',12],['Aux',149],['Steering',4],['Unknown',90],['Unused',1],['Throttle',1],['RPM',15]] as const
  const extra=defs.map(([name,unit],i)=>{
    const b=Buffer.alloc(112)
    b.writeUInt16LE(i+4)
    b[12]=unit;b[20]=6;b[72]=4
    b.write(name,32)
    return record('CHS\0',b)
  })
  const cnf=record('CNF\0',Buffer.concat([raw.subarray(12,end),...extra]))
  const samples=[0,1,2,3,4,20,21].flatMap(i=>[4,5,6,7,8,10,11].map(id=>
    packet('S',id,17000+i*100,[id===6?12340:id*10+i])))
  samples.push(packet('S',4,19100,[1000]),packet('S',5,18100,[2000]))
  return Uint8Array.from(Buffer.concat([cnf,raw.subarray(end+8),...samples]))
}

test('all grouped numeric streams survive ambiguity, gaps, conflicts, reverse packets and XRZ',async()=>{
  const raw=moreChannels(),s=await readRecording(raw,'xrk')
  const zipped=await readRecording(Uint8Array.from(deflateSync(raw)),'xrz')
  assert.deepEqual(s.channels,zipped.channels)
  assert.deepEqual(s.samples,zipped.samples)
  assert.equal(s.channels.length,new Set(s.channels.map(signalKey)).size)
  assert.deepEqual(s.channels.filter(c=>c.name.startsWith('Damper')).map(c=>c.name),['Damper','Damper · 2'])
  assert.equal(s.channels.filter(c=>/throttle/i.test(c.name)).length,2)
  assert.equal(s.channels.filter(c=>/rpm/i.test(c.name)).length,2)
  assert.ok(!s.channels.some(c=>['rpm','throttle'].includes(c.id)))
  assert.ok(s.unsupported?.some(c=>c.name==='Unknown'&&/unit/.test(c.reason)))
  assert.ok(s.unsupported?.some(c=>c.name==='Steering'&&/calibration/.test(c.reason)))
  assert.ok(s.unsupported?.some(c=>c.name==='Unused'&&/packets/.test(c.reason)))
  const r=recording({id:'a',name:'Test',format:'xrk',movie:false},s)
  const [t]=tracesFor([r],[{source:0,lap:1,color:'#aabbcc'}])
  const v={shifts:[],units:{}}
  assert.equal(curve(t,t,'xrk:damper|mm',v)(0),40)
  assert.equal(curve(t,t,'xrk:damper:2|mm',v)(0),50)
  assert.equal(curve(t,t,'xrk:aux|V',v)(0),12.34)
  assert.ok(Number.isNaN(atNative(s.samples!['xrk:damper'],6)))
  assert.ok(Number.isNaN(atNative(s.samples!['xrk:damper'],7.1)))
  assert.ok(s.warnings.some(w=>w.includes('out-of-order')))
  assert.ok(s.warnings.some(w=>w.includes('conflicting timestamps')))
  assert.deepEqual(observations(t,'xrk:damper|mm',v)?.points.map(p=>p.join),[false,true,true,true,true,false])
})

test('bounded native sampling, signed values, half, missing values and no extrapolation',()=>{
  const t=Float64Array.of(1,1.02,1.04,1.20),v=Float64Array.of(1,4,6,7)
  const a=native(t,v),b=native(t,v,true)
  assert.ok(Math.abs(atNative(a,1.01)-2.5)<1e-7)
  assert.equal(atNative(b,1.01),1)
  for (const x of [0,1.1,1.21,NaN]) assert.ok(Number.isNaN(atNative(b,x)))
  const view=new DataView(new ArrayBuffer(8))
  const decode=(d:number,n:number,unit=12)=>{
    const s=identify('Suspension',unit,d,n)
    assert.ok('read' in s)
    return s.read(view,0)
  }
  view.setUint16(0,0xc100,true)
  assert.equal(decode(20,2),-2.5)
  view.setUint16(0,0x7c00,true)
  assert.ok(Number.isNaN(decode(20,2)))
  view.setInt16(0,-144,true)
  assert.equal(decode(4,2),-144)
  assert.ok('reason' in identify('Aux',0,200,2))
  assert.ok('reason' in identify('Aux',0,6,2))
})

test('space-padded float channels remain separate without weakening speed safety',async()=>{
  const {config,samples,laps}=syntheticXrk()
  const extras=['Travel','Travel','Steering','Unknown','Transmission gear','Supply'].map((name,i)=>{
    const c=Buffer.from(config.subarray(24,136))
    c.writeUInt16LE(4+i)
    c.fill(0,32,56);c.write(name,32);c[12]=[12,12,4,90,31,149][i]
    c.writeFloatLE(1,100)
    return record('CHS',c)
  })
  const cfg=record('CNF',Buffer.concat([config.subarray(12,-8),...extras]))
  const packets=extras.flatMap((_,i)=>Array.from({length:251},(_,j)=>packet('S',4+i,j*100,[i===4?j%6+1:i===5?12340:i*10+j])))
  const s=await readRecording(Uint8Array.from(Buffer.concat([cfg,samples,...packets,...laps])),'xrk')
  assert.equal(s.channels.length,8)
  assert.equal(s.unsupported?.length,2)
  assert.equal(s.laps[1].gearId,'gear')
  assert.equal(atNative(s.samples!.gear,5.05),3)
  assert.equal(s.samples!['xrk:supply'].values[12],12.34)
  assert.equal(s.samples!['xrk:travel:2'].values[5],15)
  const duplicate=Buffer.from(config.subarray(24,136))
  duplicate.writeUInt16LE(4)
  const broken=record('CNF',Buffer.concat([config.subarray(12,-8),record('CHS',duplicate)]))
  await assert.rejects(readRecording(Uint8Array.from(Buffer.concat([broken,samples,...laps])),'xrk'),/ambiguous/)
})

test('CSV retains separate numeric columns and refuses to infer ambiguous gear',async()=>{
  const lines=sessionCsv().trim().split('\r\n'),start=lines.findIndex(l=>l.includes('GPS Speed'))
  const csv=lines.map((line,i)=>i<start?line:line+','+(i===start?'Gear,Gear,Notes,Steering':i===start+1?',,,deg':'2,3,text,4')).join('\r\n')
  const s=await readRecording(new TextEncoder().encode(csv),'csv')
  const gears=s.channels.filter(c=>c.name.startsWith('Gear'))
  assert.equal(gears.length,2)
  assert.notEqual(gears[0].id,gears[1].id)
  assert.equal(s.laps[1].gearId,undefined)
  assert.equal(s.laps[1].values[gears[1].id][1],3)
  assert.deepEqual(s.unsupported?.map(x=>x.name),['Notes','Steering'])
})
test('gear encodings use their verified width and leave undocumented symbols blank',()=>{
  const bytes=new DataView(new ArrayBuffer(8))
  for (const width of [2,8]) {
    const sensor=identify('Gear',31,15,width)
    assert.ok('read' in sensor&&sensor.step)
    for (const [wire,value] of [[78,0],[49,1],[54,6],[4,4],[63,NaN],[65535,NaN]]) {
      bytes.setUint16(0,wire,true)
      assert.equal(sensor.read(bytes,0),value)
    }
  }
  const named=identify('Calculated_Gear',31,15,8)
  assert.ok('read' in named)
  bytes.setUint8(2,5)
  assert.equal(named.read(bytes,0),5)
  bytes.setUint8(2,8)
  assert.equal(named.read(bytes,0),0)
  const volts=identify('Voltage',160,6,4)
  assert.ok('read' in volts)
  bytes.setFloat32(0,13.5,true)
  assert.equal(volts.read(bytes,0),13.5)
})

test('column reduction keeps peaks, gaps and single samples within a fixed budget',()=>{
  const n=60_000,points=Array.from({length:n},(_,i)=>({p:i/(n-1),v:Math.sin(i/500),join:i>0}))
  points[30_011].v=99
  points[30_012].v=-99
  points[20_000].join=points[40_000].join=points[40_001].join=false
  const grid=(a:number,b:number,k=800)=>Float64Array.from({length:k+1},(_,i)=>a+(b-a)*i/k)
  const full=reduce(points,grid(0,1))
  assert.ok(full.length<=4*801+12)
  for (const i of [0,20_000,30_011,30_012,40_000,40_001,n-1]) assert.ok(full.includes(points[i]),'lost '+i)
  assert.equal(full.filter(p=>!p.join).length,4)
  assert.ok(full.every((p,i)=>!i||p.p>full[i-1].p))
  // Every column keeps its extremes, and one neighbour is kept either side.
  const edges=grid(.2,.7),part=reduce(points,edges)
  assert.ok(part[0].p<.2&&part[1].p>=.2&&part.at(-1)!.p>.7&&part.at(-2)!.p<=.7)
  const inside=(o:typeof points,k:number)=>o.filter(q=>q.p>=edges[k]&&q.p<edges[k+1]).map(q=>q.v)
  for (const k of [0,1,133,399,480,481,799]) {
    assert.equal(Math.max(...inside(part,k)),Math.max(...inside(points,k)))
    assert.equal(Math.min(...inside(part,k)),Math.min(...inside(points,k)))
  }
  // Sparse data is returned exactly, including a window between two samples.
  const few=points.slice(0,50)
  assert.deepEqual(reduce(few,grid(0,1)),few)
  assert.equal(reduce(points,grid(10.2/(n-1),10.8/(n-1))).length,2)
  assert.deepEqual(reduce([],grid(0,1)),[])
})

test('group members share one exact clock, and other clocks stay separate',async()=>{
  const {raw}=loggerFixture()
  const s=await readRecording(raw,'xrk'),samples=s.samples!
  // Throttle and vehicle speed arrive in the same group. Brake has its own rate.
  assert.equal(samples.throttle.time,samples.vehicle.time)
  assert.notEqual(samples.throttle.time,samples.brake.time)
  for (const {time,values} of Object.values(samples)) {
    assert.equal(time.length,values.length)
    assert.equal(time.buffer.byteLength,time.byteLength)
    assert.equal(values.buffer.byteLength,values.byteLength)
    for (let i=1;i<time.length;i++) assert.ok(time[i]>time[i-1])
  }
  assert.equal(samples.throttle.time[0],0)
  assert.equal(samples.throttle.time.at(-1),26)
  const copy=structuredClone(s,{transfer:transfers(s)})
  assert.equal(copy.samples!.throttle.time,copy.samples!.vehicle.time)
  assert.equal(copy.samples!.brake.time.at(-1),26)
})
