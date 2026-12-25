import test from 'node:test'
import assert from 'node:assert/strict'
import {packet} from '../../tests/fixtures/grouped'
import {last} from '../../src/core/analysis'
import {readRecording} from '../src/reader'
import {loggerFixture} from './synthetic'

// One pressure sample arrives before the lap clock starts at 12000.
function early(ms:number) {
  const raw=Buffer.from(loggerFixture().raw),stream=20+raw.readUInt32LE(6)
  return Uint8Array.from(Buffer.concat([raw.subarray(0,stream),packet('S',3,12000-ms,[0]),raw.subarray(stream)]))
}

test('a sensor packet just before the lap clock does not turn the out lap into a timed lap',async()=>{
  for (const ms of [10,40,500]) {
    const s=await readRecording(early(ms),'xrk')
    assert.match(s.laps[0].invalid??'valid',/out lap/)
    assert.deepEqual(s.laps.slice(1).map(l=>[l.invalid,Number(last(l.time).toFixed(9))]),[[undefined,10],[undefined,11]])
  }
})

test('a first marker well after the recording start remains a crossing',async()=>{
  const s=await readRecording(early(4000),'xrk')
  assert.doesNotMatch(s.laps[0].invalid??'',/out lap/)
})
