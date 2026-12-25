import test from 'node:test'
import assert from 'node:assert/strict'
import {packet} from '../../tests/fixtures/grouped'
import {record} from '../../tests/fixtures/xrk'
import {readRecording} from '../src/reader'
import {loggerFixture} from './synthetic'

type Block={tag:string;bytes:Buffer}
function blocks() {
  const raw=Buffer.from(loggerFixture().raw),out:Block[]=[]
  for (let p=0;p<raw.length;) {
    const start=p
    if (raw[p]===60) p+=20+raw.readUInt32LE(p+6)
    else while (raw[p]===40) p+=raw[p+1]===71?17:raw[p+1]===77?11+4*raw.readUInt16LE(p+8):13
    out.push({tag:raw[start]===60?raw.toString('latin1',start+2,start+5):'samples',bytes:raw.subarray(start,p)})
  }
  return out
}
const join=(list:Block[],...tail:Buffer[])=>Uint8Array.from(Buffer.concat([...list.map(b=>b.bytes),...tail]))
const read=(raw:Uint8Array<ArrayBuffer>)=>readRecording(raw,'xrk')

test('replaying any complete block leaves laps, channels and samples unchanged',async()=>{
  const all=blocks(),clean=await read(join(all))
  assert.deepEqual(all.map(b=>b.tag),['CNF','samples','GPS','LAP','LAP','LAP'])
  for (const i of all.keys()) {
    const s=await read(join([...all.slice(0,i+1),all[i],...all.slice(i+1)]))
    assert.deepEqual(s.laps,clean.laps,all[i].tag)
    assert.deepEqual(s.samples,clean.samples,all[i].tag)
    assert.deepEqual(s.channels,clean.channels,all[i].tag)
    assert.ok(!s.warnings.some(w=>w.includes('out-of-order')),all[i].tag)
    if (all[i].tag!=='CNF') assert.ok(s.warnings.some(w=>w.includes('repeated')),all[i].tag)
  }
})

test('readings outside the expected range are reported and never altered',async()=>{
  const all=blocks(),clean=await read(join(all))
  const samples=Buffer.from(all[1].bytes)
  // The first group is 17 bytes and the first pressure sample 13 bytes.
  assert.equal(samples[31],77)
  samples.writeFloatLE(1e6,40)
  const s=await read(join([all[0],{tag:'samples',bytes:samples},...all.slice(2)]))
  assert.equal(s.samples!.rpm.values[0],1e6)
  assert.deepEqual(s.samples!.rpm.values.slice(1),clean.samples!.rpm.values.slice(1))
  assert.deepEqual(s.samples!.brake,clean.samples!.brake)
  assert.deepEqual(s.laps.map(l=>[l.invalid,l.time,l.distance]),clean.laps.map(l=>[l.invalid,l.time,l.distance]))
  assert.deepEqual(s.warnings.filter(w=>!clean.warnings.includes(w)).map(w=>/1 reading outside the expected 0 to 40000 rpm\. Kept/.test(w)),[true])
  assert.ok(!clean.warnings.some(w=>w.includes('outside the expected')))
})

test('an altered copy is not treated as a replay',async()=>{
  const all=blocks(),gps=Buffer.from(all[2].bytes.subarray(12,-8))
  gps[51]^=1
  await assert.rejects(read(join([...all.slice(0,3),{tag:'GPS',bytes:record('GPS\0',gps)},...all.slice(3)])),/clock/)
  const lap=Buffer.from(all[4].bytes.subarray(12,-8))
  lap.writeUInt32LE(lap.readUInt32LE(4)+1,4)
  await assert.rejects(read(join([...all,{tag:'LAP',bytes:record('LAP\0',lap,3)}])),/sequence/)
})

test('a cut last record keeps completed laps at every byte',async()=>{
  const all=blocks(),clean=await read(join(all))
  const burst=packet('M',1,38100,[1,2,3]),sample=packet('S',3,38100,[7])
  for (const record of [sample,burst]) for (let n=1;n<record.length;n++) {
    const s=await read(join(all,record.subarray(0,n)))
    assert.deepEqual(s.laps,clean.laps)
    assert.ok(s.warnings.some(w=>w.includes('last '+n+' bytes')))
  }
  for (const n of [1,5,11,19,20,75,600]) assert.deepEqual((await read(join(all,all[2].bytes.subarray(0,n)))).laps,clean.laps)
})

test('a damaged length or a cut lap marker still fails',async()=>{
  const all=blocks(),long=Buffer.from(all[2].bytes)
  long.writeUInt32LE(long.readUInt32LE(6)+1e6,6)
  await assert.rejects(read(join([...all.slice(0,2),{tag:'GPS',bytes:long},...all.slice(3)])),/block/)
  await assert.rejects(read(join([...all.slice(0,2),...all.slice(3),{tag:'GPS',bytes:long}])),/block/)
  for (const n of [1,7,20]) await assert.rejects(read(join(all).slice(0,-n)),/incomplete/)
})
