import assert from 'node:assert/strict'
import test from 'node:test'
import {deflateSync} from 'node:zlib'
import {sessionCsv} from '../../tests/fixtures/generate'
import {record} from '../../tests/fixtures/xrk'
import {loggerFixture} from './synthetic'
import {readRecording} from '../src/reader'
import {describe,displayName,draftFor,editsFor,entriesFor,indexEntries,labels,loggerField,
  matchingRows,sessionFields,sessionInfo,type Entry,type Metadata} from '../src/catalog'
import {assign,choose,initialView,recording,tracesFor,validateView,type FileInfo,type Recording} from '../src/analysis'

function entry(id:number,fields:Metadata={}):Entry {
  return {id,name:'Test '+id+'.xrk',color:null,missing:false,details:{...fields,valid:2,laps:3,best:Math.max(1,20-id)}}
}
function file(id:string):FileInfo {
  return {id,name:id+'.xrk',movie:false,format:'xrk'}
}
async function inputs() {
  const session=await readRecording(loggerFixture().raw,'xrk')
  return [1,2,3].map((id):Recording=>({...recording(file('file'+id),session),entry:entry(id)}))
}

test('one recording supports multiple laps and leaves the other role empty',async()=>{
  const [a]=await inputs()
  const view=initialView([a])
  assert.deepEqual(view.panels,[0,null])
  assert.equal(view.picks.length,1)
  assert.throws(()=>choose(view,1,2,'baseline'),/Open a recording/)
  Object.assign(view,choose(view,0,2,'toggle'))
  assert.deepEqual(view.picks.map(p=>[p.source,p.lap]),[[0,1],[0,2]])
  Object.assign(view,choose(view,0,2,'baseline'))
  assert.equal(view.baseline,1)
  assert.throws(()=>validateView([a],{...view,panels:[0,0]}))
  assert.throws(()=>assign({recordings:[a],view},[{...a,file:file('another-handle')}],1),/already open/)
  assert.throws(()=>assign({recordings:[],view:initialView([])},[a,a]),/different recordings/)
  assert.deepEqual(view.panels,[0,null])
})

test('an extra overlay avoids the palette shade nearest a custom session colour',async()=>{
  const [a]=await inputs()
  a.entry!.color='#185ec4'
  const view=initialView([a])
  const {picks}=choose(view,0,2,'toggle',a.entry!.color)
  assert.deepEqual(picks?.map(p=>p.color),['#185ec4','#cc461e'])
})

test('adding and replacing a reference preserves all unchanged picks, calibration, layout and zoom',async()=>{
  const [a,b,c]=await inputs()
  const movie:FileInfo={id:'video',name:'clip.mov',format:'mov',movie:true}
  const view=initialView([a],movie)
  Object.assign(view,choose(view,0,2,'toggle'))
  view.picks[0].color='#345678'
  view.picks[1].color='#842135'
  view.baseline=1
  view.video={source:0,linked:true,open:true,fps:25,offset:-.75}
  view.span=[.2,.55];view.pin=.31;view.map={x:5,y:-9,zoom:3}
  view.groups.reverse();view.groups[0].size=235
  view.sizes.sidebar=389
  view.shifts=[{source:0,lap:2,key:'*',value:15,unit:'ms'}]
  const unchanged=structuredClone(view)
  const both=assign({recordings:[a],view,movie},[b],1)
  assert.equal(both.recordings[0],a)
  assert.equal(both.view.picks[2].source,1)
  both.view.shifts.push({source:1,lap:1,key:'*',value:4,unit:'m'})
  const replaced=assign(both,[c],1)
  assert.deepEqual(view,unchanged)
  assert.equal(replaced.recordings[1],c)
  assert.equal(replaced.movie,movie)
  assert.deepEqual(replaced.view.picks.slice(0,2),view.picks)
  assert.equal(replaced.view.picks.length,3)
  assert.equal(new Set(replaced.view.picks.map(p=>p.color)).size,3)
  assert.equal(replaced.view.baseline,1)
  assert.deepEqual({...replaced.view,picks:view.picks,panels:view.panels},unchanged)
  assert.doesNotThrow(()=>validateView(replaced.recordings,replaced.view))
})

test('reference-first, reversed open order, equal lap numbers and baseline transfer use recording identity',async()=>{
  const [a,b,c]=await inputs()
  const ref=assign({recordings:[],view:initialView([])},[b],1)
  assert.deepEqual(ref.view.panels,[null,0])
  const pair=assign(ref,[a])
  assert.deepEqual(pair.view.panels,[1,0])
  const traces=tracesFor(pair.recordings,pair.view.picks,pair.view.panels)
  assert.deepEqual(traces.map(t=>t.label),['Ref · L1','My · L1'])
  Object.assign(pair.view,choose(pair.view,0,1,'baseline'))
  assert.equal(pair.view.baseline,1)
  const reordered=assign(pair,[a,b])
  assert.equal(reordered.recordings[reordered.view.picks[reordered.view.baseline].source],a)
  assert.equal(reordered.view.video.source,1)
  const swapped=assign(reordered,[b,a])
  assert.equal(swapped.recordings[swapped.view.picks[swapped.view.baseline].source],a)
  const fresh=assign(swapped,[c],1)
  assert.equal(fresh.recordings[fresh.view.picks[fresh.view.baseline].source],c)
  assert.equal(fresh.view.picks.length,2)
  Object.assign(fresh.view,choose(fresh.view,0,1,'toggle'))
  assert.equal(fresh.view.picks.length,1)
  assert.equal(fresh.view.baseline,0)
  assert.equal(fresh.recordings[fresh.view.picks[0].source],c)
})

test('AiM CSV metadata includes only named fields and valid-lap summaries',async()=>{
  const csv=sessionCsv().replace('"Championship",""','"Championship","Club"\r\n"Track","Ring"\r\n"Session Type","Race"\r\n"Tags","Wet","Soft"')
  const result=await readRecording(new TextEncoder().encode(csv),'csv')
  const details=describe(result)
  assert.equal(details.track,'Ring')
  assert.equal(details.kind,'Race')
  assert.equal(details.driver,'Driver A')
  assert.equal(details.car,'Test Kart')
  assert.equal(details.championship,'Club')
  assert.equal(details.tags,'Wet, Soft')
  assert.equal(details.valid,3)
  assert.equal(details.laps,5)
  assert.ok(details.best>0&&details.best<60)
  assert.ok(!('comment' in details)&&!('raw' in details))
})

test('XRK/XRZ header fields are checksum-checked, unknown metadata stays absent',async()=>{
  const {raw}=loggerFixture()
  assert.deepEqual(describe(await readRecording(raw,'xrk')),{best:10,laps:3,valid:2})
  const name=Buffer.alloc(96)
  name.write('Fictional Ring')
  const text=(key:string,value:string)=>record(key+'\0',Buffer.from(value+'\0'))
  const data=Buffer.concat([raw,record('TRK ',name,2),text('RCR','Driver X'),text('VEH','Kart'),
    text('TMD','11/25/2025'),text('TMT','13:20:10'),text('CMP','Club'),text('VTY','Test'),text('NTE','ignored')])
  for(const fmt of ['xrk','xrz'] as const) {
    const d=describe(await readRecording(Uint8Array.from(fmt==='xrz'?deflateSync(data):data),fmt))
    assert.deepEqual(d,{track:'Fictional Ring',driver:'Driver X',car:'Kart',date:'2025-11-25',time:'13:20:10',
      championship:'Club',kind:'Test',best:10,valid:2,laps:3})
  }
  const blanks:Metadata={}
  loggerField(blanks,'TMD',1,Buffer.from('02/30/2025'))
  loggerField(blanks,'TMT',1,Buffer.from('33:00:00'))
  loggerField(blanks,'RCR',1,Buffer.from([1,3,7]))
  assert.deepEqual(blanks,{})
  data[raw.length+13]^=1
  await assert.rejects(readRecording(Uint8Array.from(data),'xrk'),/checksum/)
})

test('library search combines tokens and sortable dates, times, laps and blanks',()=>{
  const entries=[entry(2,{track:'Fictional',date:'2026-04-12',time:'09:30:00',tags:'Rain'}),
    entry(1,{track:'Fictional',date:'2026-04-12',time:'11:00:00',driver:'René'}),entry(10)]
  const sorted=(key:Parameters<typeof entriesFor>[2]['key'],descending=false,query='')=>
    entriesFor(entries,query,{key,descending}).map(e=>e.id)
  assert.deepEqual(sorted('date',true),[1,2,10])
  assert.deepEqual(sorted('date'),[2,1,10])
  assert.deepEqual(sorted('name'),[2,1,10])
  assert.deepEqual(sorted('best'),[10,2,1])
  assert.deepEqual(sorted('track',false,'fiction rene'),[1])
  assert.deepEqual(sorted('tags',true,'RAIN 2'),[2])
  assert.deepEqual(entries.map(e=>e.id),[2,1,10])
})

test('French and English export dates share one timeline',()=>{
  const dates=['1er mai 2024','samedi 1 juin 2024','Sunday, June 2, 2024','mardi 4 juin 2024','vendredi 3 janvier 2025',
    'dimanche 2 février 2025','2025-02-03','mardi 4 mars 2025','ven. 5 déc. 2025','mercredi 5 août 2026']
  const entries=dates.map((date,i)=>entry(i+1,{date,time:'14:05'})).reverse()
  const ids=(descending:boolean)=>entriesFor(entries,'',{key:'date',descending}).map(e=>e.id)
  assert.deepEqual(ids(false),[1,2,3,4,5,6,7,8,9,10])
  assert.deepEqual(ids(true),[10,9,8,7,6,5,4,3,2,1])
})

test('car numbers remain text and manual details survive fresh imported fields',async()=>{
  const csv=sessionCsv().replace('"Vehicle","Test Kart"','"Vehicle","Test Kart"\r\n"Car Number","09"')
  const recording=await readRecording(new TextEncoder().encode(csv),'csv')
  assert.equal(recording.metadata?.number,'09')
  assert.equal(recording.metadata?.car,'Test Kart')
  const original=entry(1,{...recording.metadata,track:'Old track',kind:'Test',tags:'Rain'})
  const raw=structuredClone(original)
  const draft={...draftFor(original),title:'  Morning push ',driver:'René',track:'Nogaro',number:'#009',
    tags:'Dry;  Run 1, dry, ,Run 1',kind:'Qualifying'}
  const edits=editsFor(original,draft)
  assert.deepEqual(edits,{title:'Morning push',driver:'René',track:'Nogaro',number:'009',
    tags:'Dry, Run 1',kind:'Qualifying'})
  assert.deepEqual(original,raw)
  const reopened={...original,edits,details:{...original.details,car:'GT',driver:'New',tags:'Wet'}}
  assert.equal(displayName(reopened),'Morning push')
  assert.equal(sessionFields(reopened).car,'GT')
  assert.equal(sessionFields(reopened).tags,'Dry, Run 1')
  assert.match(sessionInfo(reopened),/^#009 .*René/)
  const cleared=editsFor(reopened,{...draftFor(reopened),title:'',tags:''})
  assert.equal(sessionFields({...reopened,edits:cleared}).tags,'')
  assert.match(displayName({...reopened,edits:cleared}),/^10:15 AM · Nogaro · Qualifying$/)
  assert.deepEqual(labels('dry; Wet , Dry'),['dry','Wet'])
  assert.deepEqual(editsFor(original,draftFor(original)),{})
})

test('1,000 sessions combine search with all six filters without losing recording identity',()=>{
  const exact={track:'Nogaro',date:'2026-04-11',number:'09',driver:'René',kind:'Qualifying',tags:'Dry'}
  const entries=Array.from({length:1000},(_,i)=>entry(i+1,{...exact,number:'9'}))
  const mismatches=[
    {track:'Ring'},{date:'2026-04-10'},{number:'9'},{driver:'Other'},{kind:'Practice'},{tags:'Drying'}
  ]
  mismatches.forEach((change,i)=>{entries[i]=entry(i+1,{...exact,...change})})
  entries[501]={...entry(502,{...exact,time:'13:10:00'}),name:'logger-0502.xrk',
    edits:{title:'Flying lap',tags:'Dry, Soft'}}
  entries[921]=entry(922,{...exact,time:'14:50:00'})
  const index=indexEntries(entries)
  const find=(q:string)=>matchingRows(index,q,{key:'date',descending:true},exact).map(row=>row.entry.id)
  assert.equal(index.rows.length,1000)
  assert.deepEqual(find(''),[922,502])
  assert.deepEqual(find('nogaro #09 rene qualify'),[922,502])
  assert.deepEqual(find('#9'),[])
  for (const word of ['Flying lap','soft','logger-0502.xrk','René #09 SOFT']) assert.deepEqual(find(word),[502])
  assert.deepEqual(index.choices.get('tags'),['Dry','Drying','Soft'])
  assert.equal(index.choices.get('number')?.length,2)
  assert.equal(displayName(entries[921]),'14:50:00 · Nogaro · Qualifying')
  assert.notEqual(displayName(entries[921]),displayName({...entries[921],details:{...entries[921].details,time:'15:35:00'}}))
  assert.equal(index.rows[501].entry,entries[501])
})

test('numeric vehicle headers act as competition numbers while edited models, names and tags stay separate',()=>{
  const e=entry(1,{car:'09',track:'East Ring',time:'08:20:00',driver:'Fictional Driver',tags:'Soft'})
  assert.equal(sessionFields(e).number,'09')
  assert.equal(sessionFields(e).car,undefined)
  assert.equal(displayName(e),'08:20:00 · East Ring')
  assert.deepEqual(editsFor(e,draftFor(e)),{})
  const edits=editsFor(e,{...draftFor(e),number:'07',car:'Model 09',tags:'Dry, Dry'})
  assert.deepEqual(edits,{number:'07',car:'Model 09',tags:'Dry'})
  assert.equal(sessionFields({...e,edits}).driver,'Fictional Driver')
  assert.equal(sessionFields(entry(2,{car:'GT 09'})).car,'GT 09')
  assert.equal(sessionFields(entry(3,{car:'GT #09'})).number,'09')
  assert.equal(sessionFields(entry(4,{car:'GT #09',number:'09'})).car,'GT')
  assert.equal(sessionFields(entry(5,{car:'09',number:'09'})).car,undefined)
  assert.equal(sessionFields({...e,edits:{car:'911',number:'03'}}).car,'911')
  assert.equal(displayName(entry(6,{track:'Ring',kind:'ring',time:'11:10'})),'11:10 · Ring')
})


test('mixed CSV headers preserve the model, number, track layout and separate driver',async()=>{
  const csv=sessionCsv().replace('"Vehicle","Test Kart"','"Vehicle","09"\r\n"Vehicle Model","Test Kart"\r\n"Track Layout","GP"')
  const result=await readRecording(new TextEncoder().encode(csv),'csv')
  const d=describe(result)
  assert.equal(d.number,'09')
  assert.equal(d.car,'Test Kart')
  assert.equal(d.driver,'Driver A')
  assert.equal(d.layout,'GP')
})
