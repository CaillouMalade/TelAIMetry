import test from 'node:test'
import assert from 'node:assert/strict'
import {readRecording} from '../src/reader'
import {assign,initialView,recording,type Recording} from '../src/analysis'
import {course,relevance,requireMatch} from '../src/courses'
import {describe,type Entry} from '../src/catalog'
import {loggerFixture,ringCsv} from './synthetic'

async function ring(id:string,track?:string,layout?:string) {
  const s=await readRecording(loggerFixture().raw,'xrk')
  s.metadata={track,layout}
  return recording({id,name:id+'.xrk',movie:false,format:'xrk'},s)
}
function change(r:Recording,fn:(x:number,y:number,i:number,n:number)=>number[]) {
  for (const l of r.session.laps) {
    l.position={lat:l.position!.lat.slice(),lon:l.position!.lon.slice()}
    const {lon,lat}=l.position
    for (let i=0;i<lon.length;i++) [lon[i],lat[i]]=fn(lon[i],lat[i],i,lon.length)
  }
}
function noPosition(r:Recording) {
  for (const l of r.session.laps) {delete l.position;delete l.values.lat;delete l.values.lon}
  return r
}
function entry(r:Recording,id:number):Entry {
  return {id,name:r.file.name,color:null,missing:false,details:{...describe(r.session),course:course(r.session)}}
}

test('GPS compares the same layout across exports, a changed start line and small noise',async()=>{
  const a=await ring('a'),b=await ring('b','Unknown')
  const csv=await readRecording(new TextEncoder().encode(ringCsv()),'csv')
  const c=recording({id:'c',name:'Export.csv',movie:false,format:'csv'},csv)
  change(b,(x,y,i)=>[-y+.00001*Math.cos(i/18),x])
  assert.ok(course(a.session).cells?.length)
  assert.ok(course(c.session).cells?.length)
  requireMatch([a,b])
  requireMatch([a,c])
  requireMatch([c,a])
  assert.equal(relevance(entry(a,1),entry(c,2)),3)
})

test('wrong circuits, different lengths, a local detour and reversed circulation are rejected in both orders',async()=>{
  const a=await ring('a','Circuit de Nogaro','Long')
  const b=await ring('b','NOGARO','long')
  requireMatch([a,b])
  for (const [c,why] of [[await ring('c','Another place'),/track/],[await ring('d','Nogaro','Short'),/layout/]] as const) {
    assert.throws(()=>requireMatch([a,c]),why)
    assert.equal(relevance(entry(a,1),entry(c,2)),-1)
  }
  const longer=await ring('longer','Nogaro','Long')
  for (const lap of longer.session.laps) lap.measuredLength=380
  assert.throws(()=>requireMatch([a,longer]),/length/)
  const shifted=await ring('e','Nogaro'),reverse=await ring('f'),detour=await ring('g')
  change(shifted,(x,y)=>[x+1,y])
  change(reverse,(x,y)=>[-x,y])
  change(detour,(x,y,i,n)=>[x,y-Math.max(0,1-Math.abs(i/n-.5)*7)*.00019])
  for (const c of [shifted,reverse,detour]) {
    assert.ok(course(c.session).cells,c.file.id)
    assert.throws(()=>requireMatch([a,c]),/GPS paths/)
    assert.throws(()=>requireMatch([c,a]),/GPS paths/)
  }
  assert.equal(relevance(entry(a,1),entry(shifted,2)),-1)
})

test('unknown labels need usable GPS or matching track metadata and compatible lengths',async()=>{
  const a=await ring('a','Nogaro'),b=noPosition(await ring('b'))
  assert.throws(()=>requireMatch([a,b]),/Cannot verify/)
  b.entry={...entry(b,2),edits:{track:'Nogaro'}}
  requireMatch([a,b])
  b.session.metadata={track:'Other'}
  assert.throws(()=>requireMatch([a,b]),/track/)
  const old={...entry(a,3),details:describe(a.session)}
  assert.equal(relevance(entry(a,1),old),1)
  assert.equal(relevance(entry(a,1),{...old,details:{...old.details,track:undefined}}),0)
  assert.equal(relevance(entry(a,1),entry(a,1)),-1)
})

test('prospective replacements, pairs and swaps validate without changing the active workspace',async()=>{
  const a=await ring('a','Ring'),b=await ring('b','Ring'),c=await ring('c','Elsewhere')
  const before={recordings:[a,b],view:initialView([a,b])}
  const original=structuredClone(before.view)
  requireMatch(assign(before,[b,a]).recordings)
  for (const role of [0,1,undefined] as const)
    assert.throws(()=>requireMatch(assign(before,[c],role).recordings),/track/)
  assert.throws(()=>requireMatch(assign(before,[c,b]).recordings),/track/)
  assert.deepEqual(before.view,original)
  assert.equal(before.recordings[0],a)
  assert.equal(before.recordings[1],b)
})
