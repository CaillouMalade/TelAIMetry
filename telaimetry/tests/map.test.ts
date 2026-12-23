import assert from 'node:assert/strict'
import test from 'node:test'
import {readRecording} from '../src/reader'
import {initialView,recording,tracesFor} from '../src/analysis'
import {followCamera,markers,project,routes} from '../src/map'
import {loggerFixture} from './synthetic'

async function circle() {
  const s=await readRecording(loggerFixture().raw,'xrk')
  const r=recording({id:'r',name:'Circle',movie:false,format:'xrk'},s)
  const view=initialView([r])
  assert.ok(view.map.follow&&view.map.zoom>1)
  const t=tracesFor([r],[{source:0,lap:1,color:'#112233'}])
  return routes(t)!
}

test('arrows point along the track at a crossing, turns and finish, with no marker inside GPS gaps',async()=>{
  const route=await circle(),world=project(route,280,170)
  for (const [p,angle] of [[0,0],[.25,Math.PI/2],[.5,Math.PI],[.75,-Math.PI/2],[1,0]]) {
    const heading=markers(world,p)[0].heading!
    assert.ok(Math.cos(heading-angle)>.97)
  }
  route.paths[0].lat.fill(NaN)
  assert.deepEqual(markers(world,.25),[])
})

test('follow frames the full group, respects requested zoom',()=>{
  assert.equal(followCamera([],250,140,4),undefined)
  const start=followCamera([{x:10,y:-20}],250,140,4)!
  assert.deepEqual(start,{zoom:4,x:-40,y:80})
  const pts=[{x:90,y:-20},{x:-80,y:30}]
  const end=followCamera(pts,250,140,4)!
  assert.ok(end.zoom>=1&&end.zoom<4)
  for (const p of pts) {
    assert.ok(Math.abs(end.x+p.x*end.zoom)<=107.001)
    assert.ok(Math.abs(end.y+p.y*end.zoom)<=52.001)
  }
})

import {grid,tileUrl} from '../src/tiles'

test('visible tiles centre on GPS, follow pan, double with zoom and reject invalid positions',()=>{
  const screen={mode:'Street' as const,cx:0,cy:0,scale:256*1024/360,camera:{x:0,y:0,zoom:1},w:280,h:170}
  const a=grid(screen)
  assert.equal(a.key,'10/511/512/511/512')
  assert.equal(a.left+512*a.size,140)
  assert.equal(a.top+512*a.size,85)
  const b=grid({...screen,camera:{x:-20,y:12,zoom:2}})
  assert.equal(b.key,'11/1023/1024/1023/1024')
  assert.equal(b.left+1024*b.size,120)
  assert.equal(b.top+1024*b.size,97)
  assert.equal(grid({...screen,cy:89}).key,'')
  assert.equal(grid({...screen,cx:NaN}).key,'')
})

test('fixed providers receive tile indices in their own order',()=>{
  assert.equal(tileUrl('Street',10,1,2),'https://tile.openstreetmap.org/10/1/2.png')
  assert.ok(tileUrl('Satellite',10,1,2).endsWith('/10/2/1.jpg'))
  assert.ok(tileUrl('IGN France',10,1,2).endsWith('TILEMATRIX=10&TILEROW=2&TILECOL=1'))
})
