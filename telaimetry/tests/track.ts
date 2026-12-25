import type {Channel,Lap} from '../../src/core/model'
import type {SessionData} from '../src/catalog'
import {native,type Native} from '../src/sensors'

// A fictional circuit with known answers: a rounded rectangle, 40 m corners,
// and a point-mass car that brakes exactly where it is told to.
const radius=40,quarter=radius*Math.PI/2
const straights=[400,220,400,220]
export const circuit=straights.reduce((n,s)=>n+s+quarter,0)
export const corners=straights.map((s,i)=>{
  const start=straights.slice(0,i).reduce((n,v)=>n+v+quarter,0)+s
  return {start,apex:start+quarter/2,end:start+quarter}
})
export function place(s:number) {
  s=((s%circuit)+circuit)%circuit
  let x=0,y=0,h=0
  for (const length of straights) {
    if (s<=length) return {x:x+s*Math.cos(h),y:y+s*Math.sin(h)}
    x+=length*Math.cos(h);y+=length*Math.sin(h);s-=length
    const cx=x-radius*Math.sin(h),cy=y+radius*Math.cos(h)
    const turn=Math.min(s,quarter)/radius
    x=cx+radius*Math.sin(h+turn);y=cy-radius*Math.cos(h+turn)
    if (s<=quarter) return {x,y}
    s-=quarter;h+=Math.PI/2
  }
  return {x,y}
}

export type Drive={brakes?:number[];minimum?:number[];pickup?:number} // m before entry, m/s, m after the apex
type State={t:number;s:number;v:number;bar:number;throttle:number}
export function random(seed:number) {
  return ()=>{
    seed=seed+0x6d2b79f5|0
    let t=Math.imul(seed^seed>>>15,1|seed)
    t=t+Math.imul(t^t>>>7,61|t)^t
    return ((t^t>>>14)>>>0)/4294967296
  }
}
const gauss=(r:()=>number)=>Math.sqrt(-2*Math.log(1-r()))*Math.cos(2*Math.PI*r())

// One continuous drive, a state every millisecond, starting mid-straight.
export function drive(laps:Drive[],from=60) {
  const states:State[]=[],brakeAt:number[][]=[],dt=.001
  let t=0,s=from-50,v=45,since=-1,decel=0,released=-1
  const end=from+laps.length*circuit
  while (s<end+30) {
    const lap=Math.max(0,Math.min(laps.length-1,Math.floor((s-from)/circuit)))
    const local=((s%circuit)+circuit)%circuit,k=corners.findIndex(c=>local<c.apex+(laps[lap].pickup??0))
    const {brakes=[],minimum=[]}=laps[lap],c=corners[k<0?0:k],at=k<0?0:k
    const point=(k<0?c.start+circuit:c.start)-(brakes[at]??90),low=minimum[at]??18
    let throttle=100,a=v<62?5:0
    if (local>=point&&v>low+.02) {
      if (since<0) {since=t;(brakeAt[lap]??=[])[at]=s;decel=(v*v-low*low)/(2*(c.start+10-point))}
      a=-decel;throttle=0
    } else if (local>=point) {
      if (since>=0) {released=t;since=-1}
      a=0;throttle=8
    }
    const bar=since>=0?Math.min(60,(t-since)*1200):Math.max(0,60-(t-released)*1200)*Number(released>=0)
    states.push({t,s,v,bar,throttle})
    v+=a*dt;s+=v*dt;t+=dt
  }
  const marks=Array.from({length:laps.length+1},(_,i)=>states.findIndex(q=>q.s>=from+i*circuit))
    .map((i,n)=>states[i-1].t+(from+n*circuit-states[i-1].s)/states[i-1].v)
  return {states,marks,brakeAt,from}
}

export type Options={
  gps?:number;sensor?:number;noise?:number;seed?:number;brake?:boolean;throttle?:boolean;from?:number;aside?:number
  brakes?:Channel[];change?:(samples:Record<string,Native>)=>void
}
const lat0=45,lon0=5,degrees=111195,cos=Math.cos(lat0*Math.PI/180)
export function trackSession(laps:Drive[],o:Options={}) {
  const {gps=25,sensor=50,noise=0,seed=1,from=60}=o,run=drive(laps,from),r=random(seed)
  const {states,marks}=run,grid=(hz:number)=>Array.from({length:Math.floor((states.length-1)*hz/1000)+1},(_,i)=>states[Math.round(i*1000/hz)])
  const fixes=grid(gps),slow=grid(sensor),clock=(rows:State[])=>Float64Array.from(rows,q=>q.t)
  const time=clock(fixes),stream=clock(slow)
  const xy=fixes.map(q=>{const p=place(q.s);return {x:p.x+(o.aside??0)+noise*gauss(r),y:p.y+noise*gauss(r)}})
  const samples:Record<string,Native>={
    lat:native(time,Float64Array.from(xy,p=>lat0+p.y/degrees)),lon:native(time,Float64Array.from(xy,p=>lon0+p.x/degrees/cos)),
    speed:native(time,Float64Array.from(fixes,q=>q.v*3.6))
  }
  const channels:Channel[]=[{id:'speed',name:'GPS speed',unit:'km/h'},{id:'lat',name:'Latitude',unit:'°'},{id:'lon',name:'Longitude',unit:'°'}]
  if (o.throttle!==false) {
    samples.throttle=native(stream,Float64Array.from(slow,q=>q.throttle));channels.push({id:'throttle',name:'Throttle',unit:'%'})
  }
  if (o.brake!==false) for (const c of o.brakes??[{id:'brake',name:'Brake pressure',unit:'bar'}]) {
    samples[c.id]=native(stream,Float64Array.from(slow,q=>q.bar));channels.push(c)
  }
  o.change?.(samples)
  const items=laps.map((_,n):Lap=>{
    const a=marks[n],b=marks[n+1],rows=states.filter((q,i)=>i%20===0&&q.t>a&&q.t<b)
    const v=Float64Array.from([rows[0].v,...rows.map(q=>q.v),rows[rows.length-1].v],x=>x*3.6)
    return {number:n+1,start:a,time:Float64Array.of(0,...rows.map(q=>q.t-a),b-a),gapLimit:.5,
      distance:Float64Array.of(0,...rows.map(q=>q.s-from-n*circuit),circuit),values:{speed:v}}
  })
  const session:SessionData={name:'Fictional rectangle',channels,laps:items,warnings:[],samples}
  return {session,run}
}

// The same drive as a CSV export, for the reader and the installed app.
export function trackCsv(laps:Drive[],o:{hz?:number;from?:number;name?:string}={}) {
  const {hz=50,from=60,name='Driver A'}=o,{states,marks}=drive(laps,from)
  const rows=['Format,AiM CSV File','Session,Fictional Rectangle','Vehicle,Test Kart','Racer,'+name,'Date,2025-01-18',
    'Time,13:10:00','Sample Rate,'+hz,'Duration,'+(states.length/1000).toFixed(3),'Segment,Session',
    'Beacon Markers,'+marks.map(m=>m.toFixed(3)).join(','),'Segment Times,'+marks.map((m,i)=>'0:'+(m-(marks[i-1]??0)).toFixed(3).padStart(6,'0')).join(','),'',
    'Time,GPS Speed,GPS Latitude,GPS Longitude,Throttle,Brake Pressure','s,km/h,deg,deg,%,bar','']
  for (let i=0;i<states.length;i+=1000/hz) {
    const q=states[i],p=place(q.s)
    rows.push([q.t.toFixed(3),(q.v*3.6).toFixed(3),(lat0+p.y/degrees).toFixed(8),(lon0+p.x/degrees/cos).toFixed(8),q.throttle,q.bar.toFixed(2)].join(','))
  }
  return rows.join('\r\n')+'\r\n'
}
