import test from 'node:test'
import assert from 'node:assert/strict'
import {insights} from '../src/insights'
import {native} from '../src/sensors'
import type {Trace} from '../src/analysis'

function lap(label:string,middle:number[],gear?:number[]):Trace {
  const speed=Float64Array.from([250,...middle,0])
  const time=Float64Array.from(speed,(_,i)=>i*.25)
  return {label,source:0,lap:1,color:'#112233',
    signals:new Map([['speed|km/h',{name:'Speed',id:'speed',unit:'km/h'}]]),
    data:{number:1,start:30,time,distance:time.map(t=>t*100),gap:.3,
      gearId:gear?'gear':undefined,values:{speed,...(gear?{gear:Float64Array.of(1,...gear,1)}:{})}}}
}
const a=lap('A',[50,100.43,95],[2,4,5]),b=lap('B',[75,81,99],[3,4,4])

test('selected range only, higher minimum, gear at the extremum, and nearest challenger',()=>{
  const c=lap('C',[44,100,72])
  const result=insights([a,b,c],[.75,.25],{})
  assert.ok(result&&'max' in result)
  assert.equal(result.max.fastest[0].trace.label,'A')
  assert.equal(result.max.fastest[0].gear,4)
  assert.equal(result.max.fastest[0].speed,100.4)
  assert.equal(result.max.margin,.4)
  assert.equal(result.min.fastest[0].trace.label,'B')
  assert.equal(result.min.fastest[0].gear,3)
  assert.equal(result.min.margin,25)
})

test('tied minima and maxima at display precision use stable order and no lead',()=>{
  const c=lap('C',[50.01,100.42,100.42],[0,4,5])
  const result=insights([c,a],[.25,.75],{})
  assert.ok(result&&'max' in result)
  assert.deepEqual(result.max.fastest.map(r=>r.trace.label),['C','A'])
  assert.deepEqual(result.min.fastest.map(r=>r.gear),[0,2])
  assert.equal(result.max.fastest[0].gear,4)
  assert.equal(result.max.margin,undefined)
  assert.equal(result.min.margin,undefined)
})

test('mph conversion, single lap, missing gear and invalid samples',()=>{
  const c=lap('C',[45,70,95])
  const r=insights([c],[.25,.75],{'speed|km/h':'mph'})
  assert.ok(r&&'max' in r)
  assert.equal(r.unit,'mph')
  assert.equal(r.max.fastest[0].speed,59)
  assert.equal(r.max.fastest[0].gear,undefined)
  assert.equal(r.min.margin,undefined)
  c.data.values.speed[2]=NaN
  const partial=insights([a,c],[.25,.75],{})
  assert.ok(partial&&'reason' in partial&&/gap/.test(partial.reason))
  c.signals.clear()
  const missing=insights([a,c],[.25,.75],{})
  assert.ok(missing&&'reason' in missing&&/No comparable/.test(missing.reason))
})

test('raw GPS speed samples override a filled distance grid and leave clock gaps unranked',()=>{
  const c=lap('C',[15,40,80],[4,5,6])
  const time=Float64Array.of(30.25,30.30,30.35,30.4,30.7,30.75)
  c.samples={speed:native(time,Float64Array.of(1,140,70,50,1,80)),
    gear:native(Float64Array.of(30.25,30.35,30.45),Float64Array.of(3,6,7),true)}
  const result=insights([c,a],[.25,.4],{})
  assert.ok(result&&'max' in result)
  assert.equal(result.max.fastest[0].speed,140)
  assert.equal(result.max.fastest[0].gear,3)
  const gap=insights([c,b],[.25,.75],{})
  assert.ok(gap&&'reason' in gap&&/gap/.test(gap.reason))
  const tiny=insights([c],[.27,.28],{})
  assert.ok(tiny&&'reason' in tiny&&/Widen/.test(tiny.reason))
})
