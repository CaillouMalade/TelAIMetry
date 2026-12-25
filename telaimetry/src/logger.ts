// NUL-padded AiM container with grouped CAN samples and NAV-SOL packets.
// Layout references and attribution: docs/xrk.md and docs/libxrk-LICENSE.txt.
import {buildTimedLaps, type Segment} from '../../src/core/aim'
import {last} from '../../src/core/analysis'
import type {Channel} from '../../src/core/model'
import {loggerField,type Metadata,type SessionData} from './catalog'
import {gpsRecords} from '../../src/core/xrk-gps'
import {gpsSignals,identify,native,unexpected,type Exclusion,type Native,type Sensor} from './sensors'

const maxRows=2_000_000
const reject = (why:string):never => {
  throw Error('XRK/XRZ · '+why+'. Check the recording or open a Race Studio CSV export.')
}
// Preserve actual clocks. The nominal CHS rate is only a spacing for a
// burst, not the sample rate of a grouped CAN channel.
class Samples {
  time = new Float64Array(512)
  values = new Float64Array(512)
  count = 0
  conflicts = 0
  late = 0
  repeated = 0
  constructor(readonly channel:Sensor) {}
  append(ms:number,value:number) {
    if (!Number.isFinite(value)) value=NaN
    if (this.count && this.time[this.count-1]>=ms) {
      if (this.time[this.count-1]>ms) this.has(ms,value) ? this.repeated++ : this.late++
      else if (!Object.is(this.values[this.count-1],value)) {
        this.values[this.count-1]=NaN
        this.conflicts++
      }
      return
    }
    if (this.count===maxRows) reject('too many samples')
    if (this.count===this.time.length) {
      const grow = (a:Float64Array) => {
        const b=new Float64Array(Math.min(maxRows,a.length*2))
        b.set(a)
        return b
      }
      this.time=grow(this.time)
      this.values=grow(this.values)
    }
    this.time[this.count]=ms
    this.values[this.count++]=value
  }
  // An exact copy of an earlier reading is a replayed block, not lost data.
  private has(ms:number,value:number) {
    let a=0,b=this.count
    while (a<b) {
      const m=(a+b)>>>1
      if (this.time[m]<ms) a=m+1
      else b=m
    }
    return this.time[a]===ms&&Object.is(this.values[a],value)
  }
}

// Growth leaves up to half of each buffer unused, and transferring a view
// retains its whole buffer. Members of a group also repeat one clock. Keep
// exact buffers and one copy of each identical clock before projecting.
function compact(sensors:Samples[]) {
  const clocks=new Map<number,Float64Array<ArrayBuffer>[]>()
  for (const s of sensors) {
    const n=s.count,own=s.time
    const seen=clocks.get(n)??[]
    clocks.set(n,seen)
    let time=seen.find(t=>{
      for (let i=0;i<n;i++) if (t[i]!==own[i]) return false
      return true
    })
    if (!time) {
      time=own.length===n?own:own.slice(0,n)
      seen.push(time)
    }
    s.time=time
    if (s.values.length!==n) s.values=s.values.slice(0,n)
  }
}

// Merge sorted clocks without a hash entry for every sample time.
function union(a:Float64Array,b:Float64Array,offset:number) {
  const out=new Float64Array(Math.min(maxRows,a.length+b.length))
  let i=0,j=0,n=0
  while (i<a.length||j<b.length) {
    const x=i<a.length?a[i]:Infinity,y=j<b.length?b[j]-offset:Infinity
    if (n===maxRows) reject('too many sample times')
    out[n++]=x<y?x:y
    if (x<=y) i++
    if (y<=x) j++
  }
  return n===out.length?out:out.slice(0,n)
}

type Member = {size:number, step:number, definition:number, samples?:Samples}
type Mark = {num:number, duration:number, end:number}

function readPackets(bytes:Uint8Array) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length)
  const u16=(i:number)=>view.getUint16(i,true)
  const u32=(i:number)=>view.getUint32(i,true)
  const i32=(i:number)=>view.getInt32(i,true)
  const members=new Map<number,Member>(), groups=new Map<number,Member[]>()
  const gps:number[]=[], marks:Mark[]=[]
  const unsupported:Exclusion[]=[],warnings:string[]=[]
  let decoded=0
  const metadata:Metadata={}
  let first=Infinity, lastMs=0, packets=0, gpsType='', clockFlagsOnly=true, repeats=0

  function frame(p:number,limit:number) {
    if (p+20>limit || bytes[p]!==60 || bytes[p+1]!==104 || bytes[p+11]!==62)
      reject('incomplete header')
    const from=p+12, end=from+u32(p+6)
    if (end+8>limit || bytes[end]!==60 || bytes[end+7]!==62 || u32(p+2)!==u32(end+1))
      reject('incomplete or mismatched block')
    let sum=0
    for (let j=from;j<end;j++) sum+=bytes[j]
    if ((sum&65535)!==u16(end+5)) reject('checksum mismatch')
    const tag=String.fromCharCode(...bytes.subarray(p+2,p+6)).replace(/\0+$/,'')
    return {tag,from,end,version:bytes[p+10]}
  }

  // A replayed block is byte-identical to one already read. Anything else
  // with an old clock stays in the stream and is rejected as before.
  function replayedFix(q:number) {
    if (!gps.length||i32(q)>i32(gps[gps.length-1])) return false
    let a=0,b=gps.length
    while (a<b) {
      const m=(a+b)>>>1
      if (i32(gps[m])<i32(q)) a=m+1
      else b=m
    }
    for (let k=0;k<56;k++) if (bytes[q+k]!==bytes[gps[a]+k]) return false
    return true
  }
  // Power loss can cut only the last record. If a later header, or this
  // record's own footer, is still present the length is damaged instead.
  // Never drop a cut lap marker or configuration.
  function torn(p:number) {
    const name=bytes[p]===60?String.fromCharCode(...bytes.subarray(p+2,p+5)):''
    if (name==='LAP'||name==='CNF') return false
    for (let q=p+2;q+8<=bytes.length;q++) {
      if (bytes[q]!==60) continue
      if (bytes[q+1]===104&&bytes[q+11]===62) return false
      if (name&&bytes[q+7]===62&&u32(q+1)===u32(p+2)) return false
    }
    warnings.push('The recording ends inside a record. Ignored its last '+(bytes.length-p)+' bytes.')
    return true
  }

  function config(start:number,limit:number) {
    const layouts=new Map<number,number[]>()
    for (let p=start;p<limit;) {
      const {tag,from,end,version}=frame(p,limit)
      p=end+8
      if (tag==='CDE') continue // display metadata
      if (version!==1 || end-from<4) reject('unsupported configuration')
      const index=u16(from)
      if (tag==='GRP') {
        const n=u16(from+2)
        if (layouts.has(index)||!n||n>512||end-from!==4+n*2) reject('invalid channel group')
        const ids=Array.from({length:n},(_,i)=>u16(from+4+i*2))
        const known=groups.get(index)
        if (known) {
          if (known.length!==n||!ids.every((id,i)=>members.get(id)===known[i]))
            reject('channel group changed during the recording')
          continue
        }
        if (new Set(ids).size!==n) reject('duplicate group member')
        layouts.set(index,ids)
        continue
      }
      if (tag!=='CHS'||end-from!==112) reject('unknown channel configuration')
      const prior=members.get(index)
      if (prior) {
        if (!bytes.subarray(from,end).every((v,i)=>v===bytes[prior.definition+i]))
          reject('channel configuration changed during the recording')
        continue
      }
      if (members.size>=512) reject('too many channels')
      const size=bytes[from+72], step=u32(from+64)/1000
      if (!size) reject('empty channel width')
      const label=(at:number,n:number)=>String.fromCharCode(...bytes.subarray(from+at,from+at+n))
        .split('\0')[0].replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').trim()
      const name=label(32,24)||label(24,8)||'Channel '+index
      const sensor=identify(name,bytes[from+12],bytes[from+20],size)
      const member:Member={size,step,definition:from}
      if ('reason' in sensor) unsupported.push(sensor)
      else member.samples=new Samples(sensor)
      members.set(index,member)
    }
    for (const [id,ids] of layouts) {
      if (groups.size>=512) reject('too many groups')
      groups.set(id,ids.map(i=>members.get(i)??reject('unknown group member')))
    }
  }

  for (let p=0;p<bytes.length;) {
    if (++packets>8_000_000) reject('too many packets')
    if (bytes[p]===40) {
      if (p+10>bytes.length) {
        if (torn(p)) break
        reject('truncated data')
      }
      const op=bytes[p+1], ms=i32(p+2), index=u16(p+6)
      if (ms<0 || (op!==71&&op!==83&&op!==77)) reject('unsupported sample packet')
      const list=op===71 ? groups.get(index) : [members.get(index)]
      if (!list) return reject('unknown sample group')
      const n=op===77?u16(p+8):1
      if (!n) reject('empty sample burst')
      // Only a burst, or a group in the last 128 KiB, can overrun the file.
      if (op===77||bytes.length-p<=131072) {
        let need=p+(op===77?10:8)
        for (const m of list) if (m) need+=n*m.size
        if (need>=bytes.length&&torn(p)) break
      }
      p+=op===77?10:8
      first=Math.min(first,ms)
      for (const m of list) {
        if (!m || p+n*m.size>=bytes.length) return reject('invalid sample payload')
        if (n>1 && (!(m.step>=1 && m.step<=1000) || !Number.isInteger(m.step)))
          reject('unsupported burst interval')
        const stop=ms+(n-1)*m.step
        if (stop>0x7fffffff) reject('invalid clock range')
        lastMs=Math.max(lastMs,stop)
        if (m.samples) {
          for (let k=0;k<n;k++) {
            const at=p+k*m.size
            if (++decoded>20_000_000) reject('too many numeric observations')
            m.samples.append(ms+k*m.step,m.samples.channel.read(view,at))
          }
        }
        p+=n*m.size
      }
      if (bytes[p++]!==41) reject('incomplete sample')
      continue
    }
    if (bytes[p]===60&&(p+20>bytes.length||p+20+u32(p+6)>bytes.length)&&torn(p)) break
    const {tag,from,end,version}=frame(p,bytes.length)
    p=end+8
    if (tag==='CNF') {
      if (version!==1) reject('unknown configuration version')
      config(from,end)
    } else if (tag==='GPS'||tag==='GPS1') {
      if (version!==1 || (gpsType&&gpsType!==tag) || end<=from || (end-from)%56 ||
          gps.length+(end-from)/56>500_000) reject('invalid or mixed receiver streams')
      gpsType=tag
      for (let q=from;q<end;q+=56) {
        if (replayedFix(q)) {repeats++;continue}
        gps.push(q)
        if (bytes[q+15]!==12) clockFlagsOnly=false
        first=Math.min(first,i32(q))
        lastMs=Math.max(lastMs,i32(q))
      }
    } else if (tag==='LAP') {
      if (![0,1,2,3].includes(version)||![20,32].includes(end-from)) reject('unsupported lap format')
      if (bytes[from+1]) continue // partial segments are never lap clocks
      const num=u16(from+2), duration=u32(from+4), finish=u32(end-4)
      if (marks.some(m=>m.num===num&&m.duration===duration&&m.end===finish)) {repeats++;continue}
      const prev=marks.at(-1)
      if (marks.length>=4096 || !duration || finish>0x7fffffff || finish<duration ||
          (prev && (prev.num+1!==num || prev.end!==finish-duration))) reject('inconsistent lap sequence')
      marks.push({num,duration,end:finish})
    } else loggerField(metadata,tag,version,bytes.subarray(from,end))
  }
  if (repeats) warnings.push('Ignored repeated GPS fixes or lap markers identical to earlier records ('+repeats+').')
  if (!members.size || !marks.length || gps.length<2) reject('missing channels, lap markers or GPS')
  const origin=Math.min(first,marks[0].end-marks[0].duration)
  if (origin<0 || lastMs<=origin) reject('invalid logger clock')
  const sensors:Samples[]=[]
  const family=new Map<string,number>(),names=new Map<string,number>()
  for (const [,m] of [...members].sort((a,b)=>a[0]-b[0])) {
    const s=m.samples
    if (!s) continue
    const {name,common,id}=s.channel
    const n=(names.get(id)??0)+1
    names.set(id,n)
    if (n>1) {s.channel.id+=':'+n;s.channel.name+=' · '+n}
    if (!s.count||!s.values.subarray(0,s.count).some(Number.isFinite)) {
      unsupported.push({name,reason:!s.count?'No sample packets':'No finite observations'})
      continue
    }
    if (s.repeated) warnings.push(name+' · ignored repeated observations ('+s.repeated+').')
    if (s.late) warnings.push(name+' · skipped out-of-order observations ('+s.late+').')
    const odd=unexpected(common,s.values.subarray(0,s.count))
    if (odd) warnings.push(name+' · '+odd.count+(odd.count===1?' reading':' readings')+' outside the expected '+
      odd.range.join(' to ')+' '+s.channel.unit+'. Kept as recorded. Check the sensor or its calibration.')
    if (s.conflicts) warnings.push(name+' · conflicting timestamps left blank ('+s.conflicts+').')
    sensors.push(s)
    if (common) family.set(common,(family.get(common)??0)+1)
  }
  compact(sensors)
  for (const {channel:c} of sensors) if (c.common) {
    if (family.get(c.common)===1) c.id=c.common
    else warnings.push(c.name+' · multiple candidates. Kept separately without choosing a default.')
  }
  const fixes=gpsRecords(view,gps,origin,lastMs-origin,reject,{clockFlagsOnly,excludeBadMotion:true})
  const segments:Segment[]=marks.map(({duration,end},number)=>({
    number,start:(end-origin-duration)/1000,end:(end-origin)/1000,
    // Sensor packets can start a few ticks before the lap clock. No crossing
    // was seen in that sliver, so the first record is still an out lap.
    kind:!number && end-duration-origin<=500 ? 'out':'lap'
  }))
  return {fixes,origin,sensors,segments,metadata,unsupported,warnings,extra:gpsSignals(view,gps,fixes)}
}

// Linear interpolation is limited to neighbouring observations. Never
// bridge an explicit no-fix record, a long hole or an out-of-range edge.
function project(t:Float64Array, raw:Float64Array, grid:Float64Array, offset=0, step=false) {
  const result=new Float64Array(grid.length).fill(NaN)
  for (let i=0,j=0;i<grid.length;i++) {
    const ms=grid[i]+offset
    while (j<t.length && t[j]<ms) j++
    if (t[j]===ms) result[i]=raw[j]
    else if (j>0 && j<t.length && t[j]-t[j-1]<=500) {
      result[i]=step ? raw[j-1] : raw[j-1]+(raw[j]-raw[j-1])*(ms-t[j-1])/(t[j]-t[j-1])
    }
  }
  return result
}

// Never extrapolate before acquisition or after a dropout. Use an independent
// vehicle clock only between two fixes where the speeds agree on both sides.
// Agreement allows 10%, so remove the wheel-speed scale error seen at each edge
// instead of integrating it into the distance of the rest of the lap.
function fillSpeedGaps(time:Float64Array,speed:Float64Array,vehicle:Float64Array) {
  let count=0
  const agrees=(i:number)=>Math.abs(speed[i]-vehicle[i])<=Math.max(5,.1*speed[i])
  for (let i=0;i<speed.length;) {
    if (Number.isFinite(speed[i])) {i++;continue}
    const start=i
    while (i<speed.length && !Number.isFinite(speed[i])) i++
    if (start===0 || i===speed.length || time[i]-time[start-1]>5000 ||
        !agrees(start-1) || !agrees(i) || !vehicle.subarray(start,i).every(v=>v>=0&&v<=500)) continue
    // A ratio is only meaningful at speed. Near a stop keep the raw reading.
    const steady=Math.min(vehicle[start-1],vehicle[i])>=50
    const from=steady?speed[start-1]/vehicle[start-1]:1,to=steady?speed[i]/vehicle[i]:1
    for (let k=start;k<i;k++) {
      const f=(time[k]-time[start-1])/(time[i]-time[start-1])
      speed[k]=vehicle[k]*(from+f*(to-from))
    }
    count++
  }
  return count
}

function median(xs:number[]) {
  xs.sort((a,b)=>a-b)
  return (xs[(xs.length-1)>>1]+xs[xs.length>>1])/2
}

export function parseLogger(bytes:Uint8Array,format:'xrk'|'xrz'):SessionData {
  const {fixes,origin,sensors,segments,metadata,unsupported,warnings,extra}=readPackets(bytes)
  const samples:Record<string,Native>=Object.create(null)
  const primary=sensors.filter(s=>s.channel.common===s.channel.id)
  // Both the receiver and each sensor clock are strictly increasing.
  let grid=fixes.time.slice()
  for (const time of new Set(primary.map(s=>s.time))) grid=union(grid,time,origin)
  const columns:Channel[]=[], series=new Map<Channel,Float64Array>()
  function add(c:Channel,v:Float64Array) {
    columns.push(c)
    series.set(c,v)
    return c
  }
  const kmh=project(fixes.time,fixes.kmh,grid)
  const speed=add({id:'speed',name:'GPS speed',unit:'km/h'},kmh)
  const lat=add({id:'lat',name:'Latitude',unit:'°'},project(fixes.time,fixes.lat,grid))
  const lon=add({id:'lon',name:'Longitude',unit:'°'},project(fixes.time,fixes.lon,grid))
  for (const s of primary) {
    if (!s.count) continue
    const {id,name,unit}=s.channel
    add({id,name,unit},project(s.time.subarray(0,s.count),s.values,grid,origin,id==='gear'))
  }
  add({id:'alt',name:'GPS altitude',unit:'m'},project(fixes.time,fixes.alt,grid))
  const vehicle=columns.find(c=>c.id==='vehicle')
  if (vehicle && fillSpeedGaps(grid,kmh,series.get(vehicle)!)) {
    warnings.push('Distance uses vehicle speed during GPS gaps up to 5 s when both edges agree. GPS traces keep the gaps.')
  }
  for (let i=0;i<grid.length;i++) grid[i]/=1000
  if (fixes.headingMismatch) warnings.push('Some GPS headings differ from the path. Distance agrees, but map positions are approximate.')
  if (fixes.valid<fixes.time.length) warnings.push('Missing or unreliable GPS fixes were excluded.')
  const laps=buildTimedLaps({time:grid,columns,series,canon:{speed,lat,lon},resets:[],warnings,
    gapLimit:.5,mapPath:{lat:series.get(lat)!,lon:series.get(lon)!},
    stepCounter:columns.find(c=>c.id==='gear')},segments)
  for (const l of laps) {
    delete l.counterId
    if (l.values.gear) l.gearId='gear'
    if (!l.invalid && !l.values.speed.every(Number.isFinite)) l.invalid='GPS coverage incomplete'
  }
  // Match the comparison workflow. Retain outliers in the marker count,
  // with reasons, but never automatically rank an in-lap as a best lap.
  const good=laps.filter(l=>!l.invalid)
  if (good.length>=3) {
    const length=median(good.map(l=>last(l.distance))), duration=median(good.map(l=>last(l.time)))
    for (const l of good) {
      const ratio=last(l.time)/duration
      if (Math.abs(last(l.distance)/length-1)>=.035 || ratio<=.85 || ratio>=1.25)
        l.invalid='Atypical lap length or duration'
    }
  }
  // Keep auxiliary channels on their own clocks. Expanding each one to the
  // fastest sensor would discard the distinction between measured and missing.
  // Clocks can be shared, so convert each one exactly once.
  for (const time of new Set(sensors.map(s=>s.time)))
    for (let i=0;i<time.length;i++) time[i]=(time[i]-origin)/1000
  for (const s of sensors) {
    const {id,name,unit,step}=s.channel
    samples[id]=native(s.time,s.values,step)
    if (!primary.includes(s)) columns.push({id,name,unit})
  }
  const gpsClock=fixes.time.map(t=>t/1000)
  for (const [id,name,unit,step,v] of extra) {
    if (!v.some(Number.isFinite)) {unsupported.push({name,reason:'No valid receiver observations'});continue}
    samples[id]=native(gpsClock,v,step)
    columns.push({id,name,unit})
  }
  for (const [id,v] of Object.entries({lat:fixes.lat,lon:fixes.lon,alt:fixes.alt,speed:fixes.kmh}))
    samples[id]=native(gpsClock,v)
  return {name:'AiM recording',format,laps,channels:columns,warnings,metadata,samples,unsupported,
    timing:{first:0,last:last(grid),basis:'Logger lap markers',loggerOrigin:origin/1000}}
}
