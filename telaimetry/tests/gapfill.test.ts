import test from 'node:test'
import assert from 'node:assert/strict'
import {last} from '../../src/core/analysis'
import {readRecording} from '../src/reader'
import {loggerFixture} from './synthetic'

// Scale the vehicle speed in the grouped packets. Samples have no checksum.
function scaled(gain:number,drop:(ms:number)=>boolean) {
  const raw=Buffer.from(loggerFixture((fix,ms)=>{if (drop(ms)) fix[14]=0}).raw)
  for (let p=20+raw.readUInt32LE(6);raw[p]===40;) {
    if (raw[p+1]===71) {raw.writeFloatLE(raw.readFloatLE(p+12)*gain,p+12);p+=17}
    else p+=raw[p+1]===77?11+4*raw.readUInt16LE(p+8):13
  }
  return Uint8Array.from(raw)
}

test('a wheel-speed scale error does not leak into distance across a GPS gap',async()=>{
  for (const gain of [.93,1,1.07]) {
    const s=await readRecording(scaled(gain,ms=>ms>=7000&&ms<=11000),'xrk')
    const lap=s.laps[1]
    assert.equal(lap.invalid,undefined)
    assert.ok(Math.abs((lap.measuredLength??last(lap.distance))-300)<.5,gain+' '+lap.measuredLength)
    assert.ok(s.warnings.some(w=>w.includes('vehicle speed')))
  }
})

test('a vehicle speed that disagrees at the edges is still refused',async()=>{
  const s=await readRecording(scaled(1.2,ms=>ms>=7000&&ms<=11000),'xrk')
  assert.match(s.laps[1].invalid!,/GPS|speed missing/)
})
