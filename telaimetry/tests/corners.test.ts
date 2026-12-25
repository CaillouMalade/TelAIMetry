import test from 'node:test'
import assert from 'node:assert/strict'
import {analyse,brakeChannels,difference,evidence,graphDelta,lapSpan,metrics,onset,resolution,type Analysis} from '../src/braking'
import {recording,tracesFor,duration,type Recording} from '../src/analysis'
import {findCorners,lapPath,trackLine} from '../src/corners'
import {readRecording} from '../src/reader'
import {native} from '../src/sensors'
import {circuit,corners,trackCsv,trackSession,type Drive,type Options} from './track'

const file=(n:number)=>({id:'t'+n,name:'t'+n+'.xrk',movie:false,format:'xrk' as const})
const lapsOf=(...drives:Drive[])=>drives
function open(drives:Drive[],o:Options={},n=0) {
  const {session,run}=trackSession(drives,o)
  return {r:recording(file(n),session),run}
}
const all=(rs:Recording[])=>tracesFor(rs,rs.flatMap((r,source)=>r.session.laps.map(l=>({source,lap:l.number,color:'#000000'}))),[0,1])
function solve(rs:Recording[],base=0,choices={}) {
  const a=analyse(rs,all(rs),base,choices)
  if ('reason' in a) throw Error(a.reason)
  return a
}
const angle=(a:number,b:number)=>{const d=((a-b)%circuit+circuit)%circuit;return Math.min(d,circuit-d)}
const value=(a:Analysis,row:number,seg:number,m:typeof metrics[number])=>{
  const c=a.rows[row].cells[seg][m]
  if (!c.ok) throw Error(m+': '+c.reason)
  return c
}

test('finds the four corners and their middles, with and without GPS noise',()=>{
  for (const gps of [10,25]) for (const noise of [0,.5]) for (let seed=1;seed<=10;seed++) {
    const {session}=trackSession([{}],{gps,noise,seed}),found=findCorners(trackLine(session,session.laps[0])!)
    assert.equal(found.length,4,gps+' Hz, '+noise+' m, seed '+seed)
    found.forEach((c,i)=>{
      const off=angle(c.apex+60,corners[i].apex)
      assert.ok(off<3,off+' m at '+gps+' Hz, noise '+noise)
      assert.equal(c.direction,'left')
    })
  }
})

test('segment losses add up to the lap time difference',()=>{
  const {r}=open(lapsOf({},{brakes:[100,95,80,90],minimum:[17,18,19,18]},{brakes:[70,90,90,110]}),{noise:.3})
  const a=solve([r])
  for (const row of [1,2]) {
    const sum=a.segments.reduce((n,_,i)=>n+value(a,row,i,'time').value-value(a,0,i,'time').value,0)
    assert.ok(Math.abs(sum-(duration(a.rows[row].trace.data)-duration(a.rows[0].trace.data)))<1e-6)
  }
})

test('the true brake point lies between the reported bounds at every sensor rate',()=>{
  for (const sensor of [10,50,100]) for (const shift of [0,3,7]) {
    const {r,run}=open(lapsOf({brakes:[90+shift,85,95,88]}),{sensor}),a=solve([r])
    a.segments.forEach((s,i)=>{
      const c=value(a,0,i,'brake'),truth=run.brakeAt[0][i]-60
      assert.ok(truth>=c.lo-.3&&truth<=c.hi+.3,`${sensor} Hz ${s.label}: ${truth} not in ${c.lo}–${c.hi}`)
      assert.ok(c.hi-c.lo<=2.2*60/sensor+.5)
    })
  }
})

test('an earlier brake point is measured with its sign, and small ones stay uncertain',()=>{
  const {r}=open(lapsOf({},{brakes:[102,90,90,90]},{brakes:[91,90,90,90]},{}),{sensor:50})
  const a=solve([r])
  const early=difference(a,1,0,0,'brake'),slight=difference(a,2,0,0,'brake')
  assert.ok(early.ok&&early.clear&&Math.abs(early.value+12)<1,JSON.stringify(early))
  assert.ok(early.ok&&early.lo<=-12&&early.hi>=-12)
  assert.ok(slight.ok&&!slight.clear,JSON.stringify(slight))
})

test('identical laps show no clear difference anywhere',()=>{
  const {r}=open(lapsOf({},{},{},{},{}),{noise:.3}),a=solve([r])
  // The first lap leaves the start slower, so compare the settled ones.
  const b=solve([r],1)
  for (const row of [2,3,4]) a.segments.forEach((_,i)=>{for (const m of metrics) {
    const d=difference(b,row,1,i,m)
    assert.ok(!d.ok||!d.clear,m+' '+JSON.stringify(d))
  }})
})

test('noise alone rarely looks like a difference',()=>{
  let pairs=0,clear=0
  for (let seed=1;seed<=12;seed++) {
    const a=solve([open(lapsOf({},{},{},{},{}),{noise:.5,seed}).r],1)
    for (const row of [2,3,4]) a.segments.forEach((_,i)=>{for (const m of ['time','brake'] as const) {
      const d=difference(a,row,1,i,m)
      pairs++
      if (d.ok&&d.clear) clear++
    }})
  }
  assert.ok(clear/pairs<=.05,clear+' of '+pairs)
})

test('a moved timing line changes no corner it does not cut, and is reported there',()=>{
  const drives=lapsOf({},{},{brakes:[100,90,90,90]}),a=open(drives).r,b=open(drives,{from:120},1).r
  const near=solve([a],1),moved=analyse([a,b],all([a,b]),1)
  assert.ok(!('reason' in moved))
  const row=a.session.laps.length+1
  assert.ok(Math.abs(Math.abs(moved.rows[row].path!.offset)-60)<1)
  let skipped=0
  moved.segments.forEach((_,i)=>{
    const d=difference(moved,row,1,i,'time')
    if (!d.ok) {skipped++;assert.equal(d.reason,'timing-line')}
    else assert.ok(Math.abs(d.value)<=resolution(moved,row,1,i),i+' '+d.value)
    const x=value(moved,row,i,'brake').value,y=value(near,1,i,'brake').value
    assert.ok(Math.abs(x-y)<1.5,x+' '+y)
  })
  assert.equal(skipped,1)
  assert.match(evidence(moved,row,1,2).join(' '),/timing lines are 60 m apart.*Two recordings/)
})

test('a gap over the brake point is a reason, never a number',()=>{
  const drives=lapsOf({}),{run}=open(drives),t=run.states.find(q=>q.s>=run.brakeAt[0][1])!.t
  const cut=(id:string)=>(samples:NonNullable<Recording['session']['samples']>)=>{
    const s=samples[id],keep=[...s.time.keys()].filter(i=>Math.abs(s.time[i]-t)>.3)
    samples[id]={...s,time:Float64Array.from(keep,i=>s.time[i]),values:Float64Array.from(keep,i=>s.values[i])}
  }
  const a=solve([open(drives,{change:cut('brake')}).r])
  assert.deepEqual(a.rows[0].cells[1].brake,{ok:false,reason:'gap'})
  assert.ok(a.rows[0].cells[0].brake.ok&&a.rows[0].cells[1].time.ok)
  const s=solve([open(drives,{change:cut('speed')}).r])
  assert.deepEqual(s.rows[0].cells[1].slowing,{ok:false,reason:'gap'})
})

test('without a usable brake pressure only slowing is reported',()=>{
  const a=solve([open([{}],{brake:false}).r])
  a.segments.forEach((_,i)=>{
    assert.deepEqual(a.rows[0].cells[i].brake,{ok:false,reason:'no-channel'})
    const c=value(a,0,i,'slowing'),truth=corners[i].start-90-60
    assert.ok(c.lo<=truth+.5&&c.hi>=truth-.5,JSON.stringify(c)+truth)
  })
  // Nothing said about this lap may imply that braking was measured.
  assert.equal(onset(a,0,0),'slowing')
  assert.doesNotMatch(evidence(a,0,0,0).join(' '),/brak|time differences/i)
  const two=[{id:'f',name:'Brake press F',unit:'bar'},{id:'r',name:'Brake press R',unit:'psi'}]
  const r=open([{}],{brakes:two}).r
  assert.deepEqual(solve([r]).rows[0].cells[0].brake,{ok:false,reason:'several'})
  assert.ok(solve([r],0,{0:'f|bar'}).rows[0].cells[0].brake.ok)
  assert.deepEqual(brakeChannels([{id:'brake',name:'Brake switch',unit:'V'},{id:'x',name:'Brake temp',unit:'bar'},
    {id:'y',name:'Brake pedal',unit:'%'},{id:'z',name:'Pression frein AV',unit:'bar'}]).map(c=>c.id),['z'])
})

test('a sensor reading outside its range withholds the brake point and leaves the data alone',()=>{
  const change=(s:NonNullable<Recording['session']['samples']>)=>{
    const i=s.brake.values.findIndex(v=>v>50)
    s.brake.values[i]=900
  }
  const r=open([{}],{change}).r,before=r.session.samples!.brake.values.slice()
  const a=solve([r])
  assert.deepEqual(a.rows[0].cells[0].brake,{ok:false,reason:'suspect'})
  assert.ok(a.rows[0].cells[1].brake.ok)
  assert.deepEqual(r.session.samples!.brake.values,before)
})

test('missing GPS explains itself and lap order changes nothing',()=>{
  const drives=lapsOf({},{brakes:[100,90,85,90]},{minimum:[16,18,18,18]}),r=open(drives,{noise:.3}).r
  const traces=all([r]),a=analyse([r],traces,0),b=analyse([r],[traces[2],traces[1],traces[0]],2)
  assert.ok(!('reason' in a)&&!('reason' in b))
  assert.deepEqual(a.rows.map(x=>x.cells),b.rows.map(x=>x.cells).reverse())
  const bare=open([{}],{change:s=>{delete s.lat;delete s.lon}}).r,c=analyse([bare],all([bare]),0)
  assert.ok('reason' in c&&/GPS/.test(c.reason))
})

test('peak pressure is not compared between recordings, and a sideways GPS offset is allowed for',()=>{
  const a=open(lapsOf({},{})).r,b=open(lapsOf({},{}),{aside:2},1).r,x=solve([a,b],1)
  const d=difference(x,3,1,0,'peak')
  assert.deepEqual(d,{ok:false,reason:'sensors',mine:true})
  x.segments.forEach((_,i)=>{for (const m of ['time','brake'] as const) {
    const v=difference(x,3,1,i,m)
    assert.ok(v.ok&&!v.clear,m+JSON.stringify(v))
  }})
})

test('the lap spans of all segments touch',()=>{
  const {session}=trackSession([{}]),line=trackLine(session,session.laps[0])!
  const r=recording(file(0),session),a=solve([r])
  const spans=a.segments.map((_,i)=>lapSpan(a,0,i)!)
  assert.equal(spans[0][0],0);assert.equal(spans.at(-1)![1],1)
  spans.slice(1).forEach((s,i)=>assert.ok(Math.abs(s[0]-spans[i][1])<1e-9))
  assert.equal(graphDelta(a,0,0,1),0)
  assert.ok(Math.abs(lapPath(line,session,session.laps[0])!.offset)<.2)
})

test('a chicane is two corners in one segment, on a course that never closes',()=>{
  for (const gps of [10,25]) {
    const step=.01,xs=[0],ys=[0]
    let h=0
    for (let d=0;d<600;d+=step) {
      h+=step*(d>=250&&d<275?-1/30:d>=290&&d<315?1/30:0)
      xs.push(xs.at(-1)!+step*Math.cos(h));ys.push(ys.at(-1)!+step*Math.sin(h))
    }
    const speed=25,n=Math.floor(600/speed*gps),time=Float64Array.from({length:n+1},(_,i)=>i/gps)
    const at=(v:number[],scale:number,zero:number)=>native(time,Float64Array.from(time,t=>zero+v[Math.round(t*speed/step)]/scale))
    const samples={lat:at(ys,111195,45),lon:at(xs,111195*Math.cos(Math.PI/4),5),speed:native(time,time.map(()=>speed*3.6))}
    const lap={number:1,start:0,time,distance:time.map(t=>t*speed),gapLimit:.5,values:{speed:samples.speed.values}}
    const r=recording(file(0),{name:'Flick',channels:[{id:'speed',name:'GPS speed',unit:'km/h'}],laps:[lap],warnings:[],samples})
    const a=solve([r])
    assert.equal(a.line.closed,false)
    assert.deepEqual(a.segments.map(s=>s.label),['T1–2'])
    assert.deepEqual(a.segments[0].corners.map(c=>c.direction),['right','left'])
    a.segments[0].corners.forEach((c,i)=>assert.ok(Math.abs(c.apex-[262.5,302.5][i])<4,c.apex+''))
    // Constant speed: no braking, no slowing, and nothing invented for either.
    assert.deepEqual(a.rows[0].cells[0].slowing,{ok:false,reason:'no-event'})
  }
})

test('an ordinary CSV export gives the same corners',async()=>{
  const bytes=new TextEncoder().encode(trackCsv([{},{},{brakes:[105,90,90,90]}]))
  const session=await readRecording(bytes,'csv')
  const r=recording({id:'c',name:'c.csv',movie:false,format:'csv'},session)
  const valid=session.laps.filter(l=>!l.invalid),traces=tracesFor([r],valid.map(l=>({source:0,lap:l.number,color:'#000000'})))
  assert.equal(valid.length,3)
  const a=analyse([r],traces,1)
  assert.ok(!('reason' in a))
  assert.equal(a.segments.length,4)
  assert.ok(a.rows[0].exported)
  const d=difference(a,2,1,0,'brake')
  assert.ok(d.ok&&d.clear&&Math.abs(d.value+15)<1.5,JSON.stringify(d))
})
