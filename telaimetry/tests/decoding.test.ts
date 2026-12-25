import assert from 'node:assert/strict'
import test from 'node:test'
import {pooled,Recent,reply,type Decoded} from '../src/decoding'

const settle=()=>new Promise(resolve=>setImmediate(resolve))

test('pooled decoding keeps input order and never exceeds its limit',async()=>{
  let active=0,peak=0
  const result=await pooled([5,1,4,2,3],2,async(n,i)=>{
    peak=Math.max(peak,++active)
    for (let k=0;k<n;k++) await settle()
    active--
    return i+':'+n
  })
  assert.deepEqual(result,['0:5','1:1','2:4','3:2','4:3'])
  assert.equal(peak,2)
  assert.deepEqual(await pooled([],2,async()=>1),[])
})

test('a failure starts nothing new, waits for running work and reports the first file',async()=>{
  const started:number[]=[],finished:number[]=[]
  await assert.rejects(pooled([0,1,2,3],2,async i=>{
    started.push(i)
    if (i===1) throw Error('second')
    for (let k=0;k<5;k++) await settle()
    finished.push(i)
    throw Error('first')
  }),/first/)
  assert.deepEqual(started,[0,1])
  assert.deepEqual(finished,[0])
})

test('every worker outcome settles with a decoded recording or a readable reason',async()=>{
  type Fake=Parameters<typeof reply>[0]
  const run=(act:(w:any)=>void)=>{
    const worker={} as Fake,result=reply(worker)
    act(worker)
    return result
  }
  const decoded={details:{best:1,laps:1,valid:1},bytes:0}
  assert.equal(await run(w=>w.onmessage({data:{decoded}})),decoded)
  await assert.rejects(run(w=>w.onmessage({data:{error:'Damaged block'}})),/Damaged block/)
  for (const data of [undefined,{},{session:{}}]) await assert.rejects(run(w=>w.onmessage({data})),/Could not decode/)
  await assert.rejects(run(w=>w.onerror({})),/stopped/)
  await assert.rejects(run(w=>w.onmessageerror({})),/Could not receive/)
})

test('recent recordings evict by last use, stay within budget and skip oversized entries',()=>{
  const item=(bytes:number)=>({details:{best:1,laps:1,valid:1},session:{},bytes}) as unknown as Decoded
  const recent=new Recent(100)
  const a=item(40),b=item(40),c=item(40)
  recent.put('a',a);recent.put('b',b)
  assert.equal(recent.get('a'),a)
  recent.put('c',c)
  assert.equal(recent.get('b'),undefined)
  assert.equal(recent.get('a'),a)
  assert.equal(recent.get('c'),c)
  // Replacing a key must not count its bytes twice.
  recent.put('c',item(60))
  assert.equal(recent.get('a'),a)
  recent.put('large',item(101))
  assert.equal(recent.get('large'),undefined)
  assert.equal(recent.get('a'),a)
  recent.put('summary',{details:a.details,bytes:0})
  assert.equal(recent.get('summary'),undefined)
})
