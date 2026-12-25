import assert from 'node:assert/strict'
import test from 'node:test'
import {LAP_M,gpsOnlyCsv,messyCsv,semicolonCsv,sessionCsv} from '../../tests/fixtures/generate'
import {importAim} from '../../src/core/aim'
import {last,measuredLength} from '../../src/core/analysis'
import {readRecording} from '../src/reader'

const utf8=(s:string)=>new TextEncoder().encode(s)
const near=(a:number,b:number,tolerance:number)=>assert.ok(Math.abs(a-b)<=tolerance,a+' is not within '+tolerance+' of '+b)

test('European export converts decimal commas, mph and fractional throttle, and rebuilds laps from Segment Times',async()=>{
  const s=await readRecording(utf8(semicolonCsv()),'csv')
  assert.deepEqual(s.laps.map(l=>!l.invalid),[false,true,true,false])
  assert.deepEqual(s.laps.map(l=>+l.start.toFixed(3)),[0,15.895,52.915,89.934])
  for (const lap of s.laps.slice(1,3)) near(measuredLength(lap),LAP_M,.05)
  near(Math.max(...s.laps[1].values.speed),140,.01)
  near(Math.max(...s.laps[1].values.throttle),100,1e-9)
  assert.ok(s.warnings.includes('No Beacon Markers: lap boundaries rebuilt from Segment Times.'))
})

test('messy export keeps only clean laps and explains every exclusion',()=>{
  const {session:s,samples,resets,omitted}=importAim(messyCsv())
  assert.equal(samples,1606)
  assert.deepEqual(resets.map(t=>+t.toFixed(3)),[250.2])
  assert.deepEqual(omitted,['Empty Channel'])
  assert.deepEqual(s.laps.filter(l=>!l.invalid).map(l=>l.number),[1,3,6,7])
  for (const lap of s.laps.filter(l=>!l.invalid)) near(last(lap.distance),LAP_M,.1)
  const why=(n:number)=>s.laps[n].invalid??''
  assert.match(why(0),/^out lap/)
  assert.match(why(2),/^data gap of 3\.2 s$/)
  for (const n of [4,5]) assert.match(why(n),/^lap 50% of the median lap time/)
  assert.match(why(8),/timer restarted inside the lap/)
  assert.match(why(9),/after logger restart is uncertain/)
  assert.match(why(10),/in lap/)
  for (const text of ['Dropped 1 row without a numeric time.','Dropped 1 out-of-order sample.',
    'Dropped 2 samples with a repeated timestamp (first kept).','2 GPS samples at 0,0 (no fix) read as missing.',
    'GPS Speed: 1 value outside the physical range read as missing.','RPM: 2 non-numeric values read as missing.'])
    assert.ok(s.warnings.includes(text),text)
})

test('distance follows the declared speed unit and never a missing or contradictory one',async()=>{
  const base=await readRecording(utf8(sessionCsv()),'csv')
  for (const [unit,factor] of [['mph',1.609344],['kn',1.852]] as const) {
    const s=await readRecording(utf8(sessionCsv().replace('"km/h"','"'+unit+'"')),'csv')
    near(measuredLength(s.laps[1])/measuredLength(base.laps[1]),factor,1e-9)
  }
  const blank=await readRecording(utf8(sessionCsv().replace('"km/h"','""')),'csv')
  assert.ok(!blank.channels.some(c=>c.id==='speed'))
  assert.equal(blank.laps[1].distanceSource,'GPS positions')
  near(measuredLength(blank.laps[1]),LAP_M,1.5)
  await assert.rejects(readRecording(utf8(sessionCsv().replace('"GPS Speed"','"GPS Speed (mph)"')),'csv'),/Conflicting speed units/)
  await assert.rejects(readRecording(utf8(gpsOnlyCsv()),'csv'),/No complete, timed lap/)
})

test('UTF-16 and Windows-1252 exports decode to the same laps and driver as UTF-8',async()=>{
  const csv=sessionCsv().replace('Driver A','René')
  const le=new Uint8Array(2+csv.length*2),be=new Uint8Array(le.length),ansi=new Uint8Array(csv.length)
  le.set([255,254]);be.set([254,255])
  for (let i=0;i<csv.length;i++) {
    const code=csv.charCodeAt(i)
    ansi[i]=code
    le[2+2*i]=be[3+2*i]=code&255
    le[3+2*i]=be[2+2*i]=code>>8
  }
  const expected=await readRecording(utf8(csv),'csv')
  assert.equal(expected.metadata?.driver,'René')
  for (const bytes of [le,be,ansi]) {
    const s=await readRecording(bytes,'csv')
    assert.equal(s.metadata?.driver,'René')
    assert.deepEqual(s.laps,expected.laps)
  }
})

// 20 m/s throughout: a real 30 s lap is 600 m, a lap cut by a stray beacon is two of 15 s and 300 m.
function strayBeacons(counter:boolean) {
  const rows=['Format,AiM CSV File','Segment,Session','Beacon Markers,10,25,40,70,85,100,130','',
    'Time,Speed'+(counter?',Lap Number':''),'s,km/h'+(counter?',':'')]
  for (let i=0;i<=1350;i++) rows.push([i/10,72,...(counter?[i<100?0:1+Math.floor((i-100)/300)]:[])].join(','))
  return importAim(rows.join('\n')+'\n').session
}
test('half laps from stray beacons never beat a full lap when the lap counter exposes them',()=>{
  const counted=strayBeacons(true)
  assert.deepEqual(counted.laps.filter(l=>!l.invalid).map(l=>[l.number,last(l.time)]),[[3,30],[6,30]])
  for (const n of [1,2,4,5]) assert.match(counted.laps[n].invalid??'',/^beacons disagree with lap numbers/)
  const unknown=strayBeacons(false)
  assert.deepEqual(unknown.laps.filter(l=>!l.invalid).map(l=>l.uncertainCrossings),Array(6).fill(true))
  assert.match(unknown.warnings[0],/^Unconfirmed crossings/)
})
