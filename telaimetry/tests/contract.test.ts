import assert from 'node:assert/strict'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {readRecording} from '../src/reader'
import {describe,type Metadata} from '../src/catalog'
import {assign,choose,initialView,recording,validateView,withShift,type FileInfo} from '../src/analysis'
import {loggerFixture} from './synthetic'

// The Rust library rejects unknown or missing fields. This file is the
// agreed wire format. src-tauri/src/library.rs parses the same bytes.
const wire=JSON.parse(readFileSync(new URL('./wire.json',import.meta.url),'utf8'))
const movie:FileInfo={id:'clip',name:'clip.mp4',format:'mp4',movie:true,probe:{codec:'h264',fps:59.94}}
async function opened(id:string) {
  return recording({id,name:id+'.xrk',format:'xrk',movie:false},await readRecording(loggerFixture().raw,'xrk'))
}

test('a full comparison and an import summary serialize to the format the Rust library accepts',async()=>{
  const recordings=[await opened('a'),await opened('b')]
  const view=initialView(recordings,movie)
  Object.assign(view,choose(view,1,2,'baseline'))
  view.units={'speed|km/h':'mph'}
  view.shifts=withShift(withShift([],{source:1,lap:2,key:'speed|km/h',value:-1.5,unit:'m'}),{source:0,lap:1,key:'*',value:20,unit:'ms'})
  view.video={...view.video,source:1,offset:-12.345678,linked:true}
  validateView(recordings,view)
  assert.deepEqual(JSON.parse(JSON.stringify(view)),wire.view)

  const metadata:Required<Metadata>={track:'Ring',layout:'GP',date:'2026-04-12',time:'09:30:00',driver:'René',
    car:'GT',number:'09',kind:'Race',championship:'Club',tags:'Dry'}
  const details={...describe({...recordings[0].session,metadata}),course:{length:300,cells:[7,42]}}
  assert.deepEqual(JSON.parse(JSON.stringify(details)),wire.details)
})

test('adding a video keeps laps and layout, and binds the clip to the baseline recording',async()=>{
  const recordings=[await opened('a'),await opened('b')]
  const view=initialView(recordings)
  Object.assign(view,choose(view,1,2,'baseline'))
  const before=structuredClone(view)
  const next=assign({recordings,view},[],undefined,movie)
  assert.equal(next.movie,movie)
  assert.deepEqual(next.view.video,{source:1,offset:0,fps:59.94,linked:false,open:true})
  assert.deepEqual({...next.view,video:before.video},before)
  assert.deepEqual(view,before)
  assert.throws(()=>assign({recordings:[],view:initialView([])},[],undefined,movie),/Open telemetry before/)
})
