import type {Channel,Lap,Session} from './model'
import {channel,lower,sample,stopIndex,differentLengths,measuredLength,last,gapFor,timeDifference} from './analysis'

// A change seen at t may have happened anywhere since the previous sample.
// For each lap T = observed duration + start delay - finish delay.
// Consecutive laps share a crossing, so its delay contributes twice with
// the same sign. This is a sampling scenario, not a device accuracy bound.
export function counterComparison(a:Lap,b:Lap){
  const x=a.counterWindow,y=b.counterWindow
  if(!x||!y)return
  const observed=timeDifference(last(a.time),last(b.time))
  const low=observed-x.finish-y.start,high=observed+x.start+y.finish
  // Round outwards to the display resolution. Ignore only floating-point
  // noise at the millisecond grid.
  const min=Math.floor(low*1000+1e-7)/1000,max=Math.ceil(high*1000-1e-7)/1000
  return {min,max,overlap:min<=0&&max>=0}
}

// Use the selected pair, independently of the session-wide display scale.
// The 2% threshold is a caution rule, not a position accuracy guarantee.
export function coverageIssue(a:Lap,b:Lap){
  if(a.uncertainCrossings||b.uncertainCrossings)
    return 'Unconfirmed crossings. Check the markers against video or export with lap numbers.'
  if(a.counterWindow||b.counterWindow)
    return 'No beacon times. Lap numbers give approximate crossings. Export with Beacon Markers for more precise timing.'
  if(a.unverifiedGpsZero||b.unverifiedGpsZero)
    return 'GPS speed reached zero. A stop and signal loss can look alike. Check video or choose laps without this warning.'
  const x=measuredLength(a),y=measuredLength(b)
  if(differentLengths(x,y))
    return 'Lap lengths differ by over 2% ('+pointLabel(x)+' vs '+pointLabel(y)+'). Check the start and finish markers.'
  if([a,b].some(l=>l.distanceSource==='Speed with gap estimates'))
    return 'Missing speed affected distance estimates. Check the speed trace for gaps.'
  if(a.distanceSource&&b.distanceSource&&a.distanceSource!==b.distanceSource)
    return 'These laps use different distance sources. Check how each distance was measured in Session details.'
  if(a.uneven||b.uneven)
    return 'Uneven sampling. Times at a distance are estimates. Compare full lap times or choose regularly sampled laps.'
}

// Sample spacing is a conservative threshold for Easy, never an error bound.
export function belowResolution(seconds:number,step:number){
  return Math.abs(seconds)<Math.max(.0005,step-1e-9)
}
export function easyConclusion(a:Lap,b:Lap,finding?:{change:number}){
  const coverage=coverageIssue(a,b)
  const step=Math.max(a.gap??0,b.gap??0)
  const tied=!!finding&&belowResolution(finding.change,step)
  const outcome=coverage?'uncertain':!finding||!Number.isFinite(finding.change)?'missing':tied?'level':finding.change<0?'faster':'slower'
  return {coverage,step,tied,outcome,counter:counterComparison(a,b)}
}

export function gpsGap(lap:Lap,d:number,elapsed?:number){
  const {lat,lon}=lap.position??lap.values
  if(!lat||!lon)return false
  return elapsed===undefined?!Number.isFinite(sample(lap,d,lat)+sample(lap,d,lon)):
    !Number.isFinite(sample(lap,elapsed,lat,lap.time)+sample(lap,elapsed,lon,lap.time))
}

export function findingLabel(index:number,count:number,tied:boolean,uncertain:boolean){
  if(uncertain)return 'Section estimate'
  if(count<12)return 'Time change · '+count+' of 12 sections usable'
  return index===0&&!tied?'Largest time change':'Time change'
}

export function pointLabel(d:number){
  return d.toLocaleString('en-US',{maximumFractionDigits:2})+' m'
}

// A displayed 0.000 or missing estimate must not look like a gain.
export function deltaTone(seconds:number,uncertain=false){
  if(uncertain||!Number.isFinite(seconds)||Math.abs(seconds)<.0005)return ''
  return seconds>0?'loss':'gain'
}

type Hold={number:number,distance:number,duration:number}

// Use first arrival like section(). A hold at a cut belongs to the next
// section. The finish beacon includes the final hold. Keep only the longest
// continuous observation per section, independently of the length of the log.
export function sectionHolds(lap:Lap,ranges?:{end:number}[]){
  const holds:(Hold|undefined)[]=Array(ranges?.length??12)
  const {distance:d,time:t}=lap
  const length=last(d),gap=gapFor(lap)
  for(let i=1;i<d.length;i++){
    if(d[i]!==d[i-1])continue
    const first=i-1
    let complete=true
    do{
      if(t[i]-t[i-1]>gap)complete=false
      i++
    }while(i<d.length&&d[i]===d[first])
    const duration=t[i-1]-t[first]
    if(!complete||!(duration>=.0005))continue
    const next=ranges?.findIndex(r=>r.end>d[first]+1e-8)
    const index=next===undefined?Math.min(11,Math.floor((d[first]+1e-8)/length*12)):
      next<0?holds.length-1:next
    if(duration>(holds[index]?.duration??0))
      holds[index]={number:lap.number,distance:d[first],duration}
  }
  return holds
}

export function sectionContext(a:Lap,b:Lap,ha:ReturnType<typeof sectionHolds>,hb:ReturnType<typeof sectionHolds>,
  finding:{start:number,end?:number,primary:number,ref:number},sector?:number){
  const i=sector??Math.round(finding.start/last(a.distance)*12)
  const span=finding.end===undefined?last(a.distance)/12:finding.end-finding.start
  const fixed=ha[i]??hb[i]
  if(fixed){
    const other=ha[i]?hb:ha
    const here=other[i]
    const nearby=here??[other[i-1],other[i+1]].find(h=>h&&Math.abs(h.distance-fixed.distance)<span)
    const describe=(h:Hold)=>'Lap '+h.number+' held at '+pointLabel(h.distance)+' for '+h.duration.toFixed(3)+' s.'
    return {fixed,adjacent:nearby&&!here?other.indexOf(nearby):undefined,label:'Time at a fixed distance',
      text:describe(fixed)+(nearby?' '+describe(nearby)+(here?'':' These readings fall in different sections.'):'')+
        ' Check video for a stop or a stalled sensor.'}
  }
  // Equal fractions of unequal laps can take different times even at
  // identical speeds. Distinguish measured lengths from the shared axis.
  const fraction=span/last(a.distance)
  const x=measuredLength(a)*fraction,y=measuredLength(b)*fraction
  if(Math.abs(x-y)<.01-1e-9)return
  const describe=(l:Lap,m:number,t:number)=>'Lap '+l.number+' averaged '+(3.6*m/t).toFixed(1)+' km/h over '+pointLabel(Math.round(m*100+1e-7)/100)+'.'
  return {label:'Aligned section times',text:'Equal parts of the laps cover different distances. '+
    describe(a,x,finding.primary)+' '+describe(b,y,finding.ref)+' Check the same landmarks on video.'}
}

const pressureUnit=(unit:string)=>/^(bar|psi|kpa|mpa|pa|mbar)$/i.test(unit.trim())

// Gap limits and small-value formatting apply even when an ambiguous
// circuit label disqualifies the channel from an Easy comparison.
export function isPressureTrace(c:Channel){
  return pressureUnit(c.unit)&&(c.id==='brake'||/brake|\bbrk\b|^bps$/i.test(c.name))
}

// An importer's broad "brake" alias can describe a switch, pedal travel,
// temperature, or another sensor. Only identify pressure from an explicit
// name and unit. Keep source units and leave competing circuits to Expert.
export function pressureChannel(channels:Channel[]){
  const related=channels.filter(c=>c.id==='brake'||/brake|\bbrk\b|^bps$/i.test(c.name))
  if(!related.length)return {reason:'No brake data. Speed alone cannot show when the driver braked.'}
  const candidates=related.filter(c=>!/(?:^|[ _-])(?:switch|temp(?:erature)?|light|bias|balance|wear|status)(?:$|[ _-])/i.test(c.name))
  if(!candidates.length)
    return {reason:'These brake signals do not measure pressure. A change in speed cannot tell us how hard the driver braked.'}
  if(candidates.length>1)return {reason:'Several brake signals are present. Check each sensor in Expert before comparing braking.'}
  const field=candidates[0]
  const name=field.name.trim().replace(/[_ -]+/g,' ')
  if(!/^(?:(?:ref(?:erence)?|front|rear|f|r) )?brake press(?:ure)?(?: (?:front|rear|f|r))?$/i.test(name)||
     !pressureUnit(field.unit))
    return {reason:'Brake pressure is unclear. Check the channel and units in Expert. Speed alone cannot show braking.'}
  return {field}
}

// A change of logger rate changes how many rows separate pressure samples.
// Inspect the original sensor clock before adding interpolated beacon rows.
export function fastestPressureInterval(raw:Float64Array,time:Float64Array){
  let prev=-1,seconds=Infinity
  for(let i=0;i<raw.length;i++)if(Number.isFinite(raw[i])){
    if(prev>=0)seconds=Math.min(seconds,time[i]-time[prev])
    prev=i
  }
  return seconds
}

// Require five complete intervals on this lap's grid, each consistent with
// the fastest observed sensor interval. A run of alternate missing readings
// may have exactly the same row stride as an earlier, faster logger.
export function estimatePressure(lap:Lap,id:string,fastest:number){
  const raw=lap.values[id],t=lap.time
  if(!(fastest>0&&fastest<=.5+1e-8))return
  let stride=Infinity,prev=-1
  for(let i=0;i<raw.length;i++)if(Number.isFinite(raw[i])){
    if(prev>=0)stride=Math.min(stride,i-prev)
    if(stride===1)return
    prev=i
  }
  if(!Number.isFinite(stride))return
  let run=0,longest=0,interval=0
  prev=-1
  for(let i=0;i<raw.length;i++)if(Number.isFinite(raw[i])){
    if(prev>=0){
      if((i-prev)%stride)return
      if(i-prev===stride){
        const elapsed=t[i]-t[prev],step=fastest/stride
        if(elapsed>.5+1e-8||Math.abs(elapsed-fastest)>.02*fastest+1e-8)return
        for(let k=prev+1;k<=i;k++)if(Math.abs(t[k]-t[k-1]-step)>.02*step+1e-8)return
        interval=Math.max(interval,elapsed)
        longest=Math.max(longest,++run)
      }else run=0
    }
    prev=i
  }
  if(longest<5)return
  const values=raw.slice()
  for(let i=stride;i<raw.length;i++){
    const j=i-stride
    if(!(raw[j]>=0&&raw[i]>=0)||t[i]-t[j]>.5+1e-8)continue
    for(let k=j+1;k<i;k++)values[k]=raw[j]+(raw[i]-raw[j])*(t[k]-t[j])/(t[i]-t[j])
  }
  lap.pressure={id,values,interval:Math.min(.5,interval)}
}

function atPoint(lap:Lap,d:number,id:string){
  const i=lower(lap.distance,d)
  if(lap.distance[i]!==d&&(lap.values[id]?.[i-1]<0||lap.values[id]?.[i]<0))return NaN
  return channel(lap,d,id)
}

// The native reader keeps only sensor ticks for intervals above the
// pressure interpolation limit. A measured value can still be missing.
export function samplesOnly(lap:Lap,id:string){
  return lap.pressure?.id===id&&lap.pressure.interval>.5
}

export function brakeEvidence(s:Session,a:Lap,b:Lap,d:number,approximate:boolean):{text:string,field?:Channel,reference?:Channel}{
  if(s.demo)return {text:'Braking is simulated. Speed alone can’t explain the time change.'}
  const {field,reason}=pressureChannel(s.channels)
  if(!field)return {text:reason!}
  if(a.uneven||b.uneven)return {text:'No reliable brake pressure comparison with uneven sampling. Check each pressure trace for gaps in Expert.'}
  if(approximate||coverageIssue(a,b))return {text:'These positions may be different places on track. Compare individual pressure traces in Expert.'}
  if(gpsGap(a,d)||gpsGap(b,d))
    return {text:'A GPS gap prevents checking both positions here. Inspect pressure at a point with GPS coverage in Expert.'}
  if(stopIndex(a.distance,d)>=0||stopIndex(b.distance,d)>=0)
    return {text:'No reliable brake pressure comparison at '+pointLabel(d)+'. The log shows several readings at one distance. Play through this point in Expert to inspect pressure over time.'}
  const x=atPoint(a,d,field.id),y=atPoint(b,d,field.id)
  if(!Number.isFinite(x+y)||Math.min(x,y)<0)
    return {text:'No reliable brake pressure comparison at '+pointLabel(d)+'. A missing reading does not mean zero pressure. Check nearby readings in Expert.'}
  // A reference trace can be a target. Its unit alone cannot identify
  // measured pedal input, even if its timing and range look plausible.
  if(/^ref(?:erence)?[ _-]/i.test(field.name.trim()))
    return {reference:field,text:'This reference pressure may be a target. Check the sensor in Expert before drawing conclusions about braking.'}
  const value=(v:number)=>v.toLocaleString('en-US',v>0&&v<.1?{maximumSignificantDigits:2}:{maximumFractionDigits:1})+' '+field.unit
  const spacing=Math.max(a.pressure?.interval??0,b.pressure?.interval??0)
  const basis=samplesOnly(a,field.id)&&samplesOnly(b,field.id)?'recorded':'estimated'
  return {field,text:'At '+pointLabel(d)+', '+basis+' '+field.name.toLowerCase()+' was '+value(x)+' on Lap '+a.number+
    ' and '+value(y)+' on Lap '+b.number+'. '+(spacing?'Samples are up to '+Math.round(spacing*1000)+' ms apart. ':'')+
    'One reading cannot show who braked earlier or why the gap changed.'}
}
