import test from 'node:test'
import assert from 'node:assert/strict'
import {readRecording} from '../src/reader'
import {recording,type Recording} from '../src/analysis'
import {lineOffset,lineTolerance,requireMatch} from '../src/courses'
import {loggerFixture} from './synthetic'

async function ring(turn=0,noise=0) {
  const session=await readRecording(loggerFixture().raw,'xrk')
  const cos=Math.cos(turn),sin=Math.sin(turn)
  // The fictional ring is centred on 0,0 and driven clockwise from north.
  for (const l of session.laps) {
    const {lat,lon}=l.position!
    l.position={lat:lat.map((y,i)=>y*cos-lon[i]*sin+noise*Math.cos(i/18)),lon:lon.map((x,i)=>x*cos+lat[i]*sin)}
  }
  return recording({id:'ring'+turn,name:'ring.xrk',movie:false,format:'xrk'},session)
}
const near=(pair:Recording[],metres:number)=>{
  const v=lineOffset(pair)!
  assert.ok(Math.abs(v-metres)<1.5,v+' should be near '+metres)
}

test('a moved timing line is measured with its sign while the layout still matches',async()=>{
  const a=await ring()
  for (const metres of [0,20,-20,75,-140]) {
    const b=await ring(metres/300*2*Math.PI)
    requireMatch([a,b])
    near([a,b],metres)
    near([b,a],-metres)
  }
})

test('GPS noise alone stays under the notice threshold and missing GPS gives no answer',async()=>{
  const a=await ring(),b=await ring(0,.00002)
  assert.ok(Math.abs(lineOffset([a,b])!)<lineTolerance)
  assert.equal(lineOffset([a]),undefined)
  const bare=await ring()
  for (const l of bare.session.laps) {delete l.position;delete l.values.lat;delete l.values.lon}
  assert.equal(lineOffset([a,bare]),undefined)
})
