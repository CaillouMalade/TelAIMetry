import assert from 'node:assert/strict'
import test from 'node:test'
import {deflateSync} from 'node:zlib'
import {sessionCsv} from '../../tests/fixtures/generate'
import {syntheticXrk} from '../../tests/fixtures/xrk'
import {last,channel} from '../../src/core/analysis'
import {readRecording,transfers} from '../src/reader'
import {loggerFixture} from './synthetic'

test('NUL-padded logger, mixed-rate bursts, groups, GPS, absolute clock, typed worker handoff',async()=>{
  const {raw}=loggerFixture()
  const s=await readRecording(raw,'xrk')
  const copy=structuredClone(s,{transfer:transfers(s)})
  assert.equal(s.laps[1].time.byteLength,0)
  assert.equal(copy.timing?.loggerOrigin,12)
  assert.equal(copy.laps.length,3)
  assert.match(copy.laps[0].invalid!,/out lap/)
  const [a,b]=copy.laps.slice(1)
  assert.ok(!a.invalid&&!b.invalid)
  assert.equal(a.start,5)
  assert.equal(last(a.time),10)
  assert.equal(last(b.time),11)
  assert.ok(Math.abs(last(a.distance)-300)<.2)
  assert.ok(Math.abs(channel(a,90,'speed')-108)<.1)
  assert.ok(a.position?.lat.some(Number.isFinite))
  assert.equal(a.values.rpm[0],3100)
  assert.equal(a.values.brake[0],50)
  assert.ok(!copy.source)
  const zipped=await readRecording(Uint8Array.from(deflateSync(raw)),'xrz')
  assert.deepEqual(zipped.laps[1].distance,a.distance)
  assert.equal(zipped.format,'xrz')
})

test('bounded vehicle-speed fallback retains an explicit GPS hole',async()=>{
  const {raw}=loggerFixture((fix,ms)=>{if(ms>=7200&&ms<=7600)fix[14]=0})
  const s=await readRecording(raw,'xrk')
  assert.ok(!s.laps[1].invalid)
  assert.ok(s.warnings.some(w=>w.includes('vehicle speed')))
  assert.ok(s.laps[1].position!.lat.some(Number.isNaN))
  assert.ok(s.laps[1].values.speed.every(Number.isFinite))
  const longer=loggerFixture((fix,ms)=>{if(ms>=6000&&ms<=12000)fix[14]=0})
  const rejected=await readRecording(longer.raw,'xrk')
  assert.ok(rejected.laps[1].invalid)
  assert.ok(!rejected.laps[2].invalid)
})

test('corruption, clock skips, incomplete zlib and unsupported records fail safely',async()=>{
  const {raw,markers,encode}=loggerFixture()
  const changed=raw.slice()
  changed[55]^=1
  await assert.rejects(readRecording(changed,'xrk'),/checksum/)
  await assert.rejects(readRecording(raw.slice(0,-1),'xrk'),/incomplete/)
  await assert.rejects(readRecording(encode([markers[0],markers[2]]),'xrk'),/sequence/)
  await assert.rejects(readRecording(Uint8Array.from(deflateSync(raw).subarray(0,-3)),'xrz'),/zlib/)
  await assert.rejects(readRecording(new Uint8Array(),'xrk'),/empty/)
  await assert.rejects(readRecording(new Uint8Array([65,12,0]),'csv'))
  const backwards=loggerFixture((fix,t)=>{if(t===1200)fix.writeInt32LE(12001)})
  await assert.rejects(readRecording(backwards.raw,'xrk'),/clock/)
})

test('space-padded profile and Race Studio CSV stay available',async()=>{
  const csv=await readRecording(new TextEncoder().encode(sessionCsv()),'csv')
  assert.ok(csv.laps.filter(l=>!l.invalid).length>=2)
  assert.ok(csv.channels.some(c=>c.id==='speed'&&c.unit==='km/h'))
  const legacy=await readRecording(Uint8Array.from(syntheticXrk().raw),'xrk')
  assert.equal(legacy.laps.filter(l=>!l.invalid).length,2)
})
