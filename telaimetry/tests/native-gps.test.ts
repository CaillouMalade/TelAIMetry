import assert from 'node:assert/strict'
import test from 'node:test'
import {receiverRecord,unconfirmedStops,withGps} from '../../tests/fixtures/grouped'
import {mixedXrk,record} from '../../tests/fixtures/xrk'
import {last,measuredLength} from '../../src/core/analysis'
import {readRecording} from '../src/reader'
import {loggerFixture} from './synthetic'

const read=(raw:Uint8Array)=>readRecording(Uint8Array.from(raw),'xrk')
const near=(a:number,b:number,tolerance:number)=>assert.ok(Math.abs(a-b)<=tolerance,a+' is not within '+tolerance+' of '+b)
const scaleVelocity=(fix:Buffer,factor:number)=>{
  for (const at of [32,36,40]) fix.writeInt32LE(Math.round(fix.readInt32LE(at)*factor),at)
}

test('space-padded logger with a receiver keeps exact laps in both LAP layouts and across a GPS week',async()=>{
  for (const layout of [1,2] as const) {
    const s=await read(withGps(undefined,false,layout))
    assert.deepEqual(s.laps.map(l=>[l.start,last(l.time),!l.invalid]),[[0,5,false],[5,10,true],[15,11,true]])
    for (const lap of s.laps.slice(1)) near(measuredLength(lap),300,1e-6)
    const week=s.samples!.gps_week
    assert.deepEqual([week.values[0],week.values[19],week.values[20]],[2200,2200,2201])
    assert.ok(s.laps[1].position!.lat.every(Number.isFinite))
  }
  const mixed=await read(mixedXrk())
  assert.equal(mixed.timing?.loggerOrigin,5)
  assert.deepEqual(mixed.laps.slice(1).map(l=>+last(l.time).toFixed(3)),[9.95,10.05])
})

test('a receiver outage blanks the map, and a contradicted speed channel is refused',async()=>{
  const s=await read(withGps((fix,ms)=>{if (ms>7000&&ms<9000) fix[14]=0}))
  assert.ok(s.warnings.some(w=>w.startsWith('Excluded 20 GPS fixes.')))
  const lap=s.laps[1],hole=lap.time.findIndex(t=>t>=3),fixed=lap.time.findIndex(t=>t>=6)
  assert.ok(Number.isNaN(lap.position!.lat[hole])&&Number.isFinite(lap.position!.lat[fixed]))
  await assert.rejects(read(withGps(fix=>scaleVelocity(fix,1.1))),/velocity disagrees with the speed channel/)
  await assert.rejects(read(withGps((fix,ms)=>{if (ms>7000&&ms<9000) scaleVelocity(fix,-1)})),/disagrees with position changes/)
})

test('GPS speed that drops to zero is flagged without a receiver and refused when the receiver kept moving',async()=>{
  const alone=await read(unconfirmedStops())
  assert.deepEqual(alone.laps.slice(1).map(l=>l.unverifiedGpsZero),[true,true])
  const clean=await read(unconfirmedStops(true,false))
  assert.deepEqual(clean.laps.slice(1).map(l=>l.unverifiedGpsZero),[undefined,undefined])
  const fixes=(change?:(fix:Buffer,ms:number)=>void)=>record('GPS',Buffer.concat(Array.from({length:260},(_,i)=>{
    const ms=25+i*100,fix=receiverRecord(ms,true)
    change?.(fix,ms)
    return fix
  })))
  await assert.rejects(read(Buffer.concat([unconfirmedStops(),fixes()])),/stop while the receiver is moving/)
  const lost=fixes((fix,ms)=>{if (ms>7000&&ms<7300) fix[14]=0})
  await assert.rejects(read(Buffer.concat([unconfirmedStops(true,false),lost])),/receiver outage in timed coverage/)
})

test('derived yaw and lateral g match the 300 m circle through every heading, including the ±180° wrap',async()=>{
  const {samples}=await read(loggerFixture().raw)
  const radius=300/(2*Math.PI)
  // Fixes are 40 ms apart. Both windows cover a complete turn away from the lap change.
  for (const [from,to,seconds] of [[127,373,10],[378,648,11]]) {
    const v=300/seconds
    for (let i=from;i<to;i++) {
      near(samples!.gps_yaw.values[i],360/seconds,.8)
      near(samples!.gps_lateral.values[i],v*v/radius/9.81,.05)
      near(samples!.gps_inline.values[i],0,.05)
    }
  }
})

test('NUL-padded logger drops contradictory motion and does not rank an atypical third lap',async()=>{
  const {raw}=loggerFixture((fix,ms)=>{if (ms>=7000&&ms<=9000) scaleVelocity(fix,-1)})
  const s=await read(raw)
  assert.ok(s.warnings.includes('Missing or unreliable GPS fixes were excluded.'))
  // 7.00 to 9.00 s is fixes 175 to 225. The one-second check also drops the next fix.
  const blank=[...s.samples!.speed.values.keys()].filter(i=>Number.isNaN(s.samples!.speed.values[i]))
  assert.deepEqual(blank,Array.from({length:52},(_,i)=>175+i))
  assert.ok(!s.laps[2].invalid)

  // 150 m, 150 m, then 5 s at 300/11 m/s. 136.4 m is 9% short: inside the
  // shared 15% limit, outside this logger's 3.5% limit.
  const ends=[5000,10000,15000,20000]
  const markers=ends.map((finish,i)=>{
    const lap=Buffer.alloc(20)
    lap.writeUInt16LE(i+1,2)
    lap.writeUInt32LE(finish-(ends[i-1]??0),4)
    lap.writeUInt32LE(12000+finish,16)
    return record('LAP\0',lap,3)
  })
  const short=await read(loggerFixture().encode(markers))
  assert.deepEqual(short.laps.slice(1).map(l=>l.invalid),[undefined,undefined,'Atypical lap length or duration'])
})
