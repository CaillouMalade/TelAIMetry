import assert from 'node:assert/strict'
import test from 'node:test'
import {measuredLength} from '../../src/core/analysis'
import {loggerFixture} from './synthetic'
import {readRecording} from '../src/reader'
import {choose,curve,delta,deltaRange,display,rangeDelta,initialView,merge,move,recording,tracesFor,validateView,
  frameStep,videoPin,videoTime,viewport,windowAt,withShift,type FileInfo,type Span} from '../src/analysis'

function info(id:string):FileInfo {return {id,name:id+'.xrk',format:'xrk',movie:false}}
async function pair() {
  const session=await readRecording(loggerFixture().raw,'xrk')
  const recordings=[recording(info('a'),session),recording(info('b'),structuredClone(session))]
  const view=initialView(recordings)
  Object.assign(view,choose(view,1,2,'replace'))
  const traces=tracesFor(recordings,view.picks)
  return {recordings,view,traces}
}

test('independent panels, overlay, baseline switch and signed finish delta',async()=>{
  const {recordings,traces,view}=await pair()
  const [a,b]=traces
  assert.deepEqual(view.panels,[0,1])
  assert.deepEqual(view.picks.map(p=>[p.source,p.lap]),[[0,1],[1,2]])
  assert.equal(curve(b,a,delta,view)(1),1)
  Object.assign(view,choose(view,1,2,'baseline'))
  assert.equal(view.baseline,1)
  assert.equal(curve(a,b,delta,view)(1),-1)
  Object.assign(view,choose(view,0,2,'toggle'))
  assert.equal(view.picks.length,3)
  assert.equal(new Set(view.picks.map(p=>p.color)).size,3)
  Object.assign(view,choose(view,1,2,'toggle'))
  assert.equal(view.baseline,0)
  assert.equal(view.picks.length,2)
  assert.doesNotThrow(()=>validateView(recordings,structuredClone(view)))
  assert.throws(()=>validateView(recordings,{...view,baseline:99}))
  assert.throws(()=>validateView(recordings,{...view,picks:[view.picks[0],view.picks[0]]}))
})

test('alignment composes distance and clock shifts, never moving delta or video',async()=>{
  const {view,traces:[a,b]}=await pair()
  const key='rpm|rpm'
  const raw=curve(b,a,key,view)
  const p=.42
  const refTime=videoTime(b.data,p,1.25)
  const before=curve(b,a,delta,view)(p)
  view.shifts=withShift([],{source:1,lap:2,key,unit:'m',value:measuredLength(b.data)*.02})
  assert.ok(Math.abs(curve(b,a,key,view)(p)-raw(.4))<1e-6)
  assert.ok(Number.isNaN(curve(b,a,key,view)(0)))
  view.shifts=withShift(view.shifts,{source:1,lap:2,key:'*',unit:'ms',value:-200})
  assert.ok(curve(b,a,key,view)(p)>raw(.4))
  assert.equal(curve(b,a,delta,view)(p),before)
  assert.equal(videoTime(b.data,p,1.25),refTime)
  assert.ok(Math.abs(videoPin(b.data,refTime,1.25)-p)<1e-8)
  assert.ok(Number.isNaN(videoPin(b.data,0,1.25)))
  assert.equal(videoPin(b.data,videoTime(b.data,0,-.477),-.477),0)
  assert.equal(display(1.609344,'km/h','mph'),1)
  assert.ok(Math.abs(display(32,'°F','°C'))<1e-9)
  assert.ok(Number.isNaN(display(4,'km/h','bar')))
})

test('stepping linked video moves the pin by whole frames and never the calibration',async()=>{
  const {traces:[a]}=await pair()
  for (const fps of [25,30,59.94]) {
    const offset=-3.217,start=videoTime(a.data,.4,offset)
    let shown=start
    for (let i=0;i<5;i++) {
      const {frame,seek}=frameStep(shown,1,fps,60)
      // The seek lands inside the next frame and the pin on its own timestamp.
      assert.ok(seek>frame&&seek<frame+1/fps)
      shown=frame
    }
    const pin=videoPin(a.data,shown,offset)
    assert.ok(Math.abs(videoTime(a.data,pin,offset)-start-5/fps)<1e-9)
    for (let i=0;i<5;i++) shown=frameStep(shown,-1,fps,60).frame
    assert.ok(Math.abs(shown-start)<1e-9)
  }
  assert.deepEqual(frameStep(0,-1,30,10),{frame:0,seek:.5/30})
  assert.deepEqual(frameStep(10,1,30,10),{frame:10,seek:10})
})

test('a zoomed delta fills its graph without magnifying noise, and range changes flip with the baseline',async()=>{
  const {traces:[a,b]}=await pair()
  assert.deepEqual(deltaRange(1.2,1.25,false),[0,1.25])
  assert.deepEqual(deltaRange(1.2,1.26,true),[1.2,1.26])
  const [lo,hi]=deltaRange(1.2,1.201,true)
  assert.ok(Math.abs(hi-lo-.05)<1e-12&&lo<1.2&&hi>1.201)
  const span:Span=[.2,.45],view={units:{},shifts:[]}
  const gain=rangeDelta(b.data,a.data,span),legend=curve(b,a,delta,view)
  assert.ok(gain!==0&&Math.abs(gain-(legend(.45)-legend(.2)))<1e-9)
  assert.equal(rangeDelta(a.data,b.data,span),-gain)
})

test('time and distance viewport anchors, full lap bounds and group ordering',async()=>{
  const {view,traces:[a]}=await pair()
  for (const unit of ['m','s'] as const) {
    const span:Span=[.05,.95]
    const v=viewport(a.data,span,unit)
    const zoom=viewport(a.data,v.change(.25,.4),unit)
    assert.ok(Math.abs(zoom.point(.4)-v.point(.4))<1e-8)
    assert.ok(Math.abs(v.fraction(v.point(.27))-.27)<1e-8)
    assert.equal(v.change(1,0,-4)[0],0)
    assert.equal(v.change(1,0,4)[1],1)
  }
  assert.deepEqual(windowAt(0,.25),[0,.25])
  assert.deepEqual(windowAt(1,.25),[.75,1])
  const groups=merge(view.groups,'rpm|rpm',0)
  assert.deepEqual(groups[0].keys,[delta,'rpm|rpm'])
  assert.equal(groups.flatMap(g=>g.keys).filter(k=>k==='rpm|rpm').length,1)
  assert.deepEqual(move(groups,0,1)[1],groups[0])
  assert.deepEqual(view.groups[0].keys,[delta])
})
