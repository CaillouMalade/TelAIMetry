// AiM field layout and unit codes: libxrk 0.14.1, see docs/libxrk-LICENSE.txt.
// A channel owns its observed clock. Do not manufacture a sample at every
// tick of a faster channel or use the header's burst period as a CAN rate.
import type {Channel} from '../../src/core/model'
import type {Fixes} from '../../src/core/xrk-gps'

export type Native={time:Float64Array;values:Float64Array;limit:number;step:boolean}
export type Exclusion={name:string;reason:string}
export type Sensor=Channel & {common?:string;read:(d:DataView,i:number)=>number;step:boolean}
export const steering=/steer|volant|lenkwinkel/i
const units=['','%','%/s','g','deg','deg/s','#','Coord','m','Hz','kg/s','#','mm','kW','bar','rpm',
  'km/h','°C','ms','Nm','km/h','mV','l','l·lap','l/s','Date',undefined,'A','%','rpm/s','λ','',
  'V','%','l/hkm','km/l','ft/s²','mG','krpm',undefined,undefined,undefined,undefined,'kg']
const int32=new Set([0,3,8,12,22,24,26,27,31,32,33,37,38,39])
// What each common signal normally reads. These limits are not confirmed for
// every sensor, so they only add an import note. They never change a sample.
const expected:Record<string,[number,number]|undefined>={
  vehicle:[-2,500],rpm:[0,40000],throttle:[-10,110],brake:[-5,400]
}
export function unexpected(common:string|undefined,values:Float64Array) {
  const range=expected[common??'']
  if (!range) return
  let count=0
  for (const v of values) if (v<range[0]||v>range[1]) count++
  return count?{count,range}:undefined
}
function half(v:number) {
  const exp=v>>10&31,frac=v&1023
  return exp===31?NaN:(v&32768?-1:1)*(exp?1+frac/1024:frac/1024)*2**((exp||1)-15)
}

export function identify(name:string,unitByte:number,decoder:number,width:number):Sensor|Exclusion {
  const code=unitByte&127
  const reason=(reason:string)=>({name,reason})
  if (steering.test(name)) return reason('Steering calibration is unreliable')
  if (/^(?:master clk|strtrec)$/i.test(name)) return reason('Internal recorder clock or control')
  let unit=units[code],read:Sensor['read'],step=true,common:string|undefined
  if (width===8&&/^(Calculated_Gear|PreCalcGear)$/i.test(name)) {
    unit='';common='gear'
    read=(d,i)=>{const v=d.getUint8(i+2);return v&8?0:v&7}
  } else if (decoder===15&&(width===2||width===8)&&code===31) {
    common='gear'
    read=(d,i)=>{
      const v=d.getUint16(i,true)
      return v===78?0:v>=49&&v<=54?v-48:v<=9?v:NaN
    }
  } else if (decoder===6&&width===4) {
    read=(d,i)=>d.getFloat32(i,true);step=false
  } else if (decoder===20&&width===2) {
    read=(d,i)=>half(d.getUint16(i,true));step=false
  } else if (int32.has(decoder)&&width===4) read=(d,i)=>d.getInt32(i,true)
  else if ((decoder===4||decoder===11)&&width===2) read=(d,i)=>d.getInt16(i,true)
  else if (decoder===1&&width===2) {read=(d,i)=>d.getUint16(i,true);step=false}
  else if (decoder===13&&width===1) {read=(d,i)=>d.getUint8(i);unit=''}
  else return reason('Unsupported encoding '+decoder+' ('+width+' bytes)')
  if (unit===undefined) return reason('Unverified unit code '+code)
  if (unitByte===(128|21)) {
    const raw=read
    read=(d,i)=>raw(d,i)/1000
    unit='V'
  }
  if (code===31&&!common&&/gear/i.test(name)) {
    const raw=read
    read=(d,i)=>{const v=raw(d,i);return Number.isInteger(v)&&v>=0&&v<=12?v:NaN}
    step=true;common='gear'
  }
  if (!step) {
    if (unit==='km/h'&&/vehicle[ _]?speed/i.test(name)) common='vehicle'
    if (unit==='rpm'&&/rpm|engine[ _]?speed/i.test(name)) common='rpm'
    if (unit==='bar'&&/brake|frein/i.test(name)) common='brake'
    if (unit==='%'&&/thrott|tps|pedal pos|pps|accelerator/i.test(name)) common='throttle'
  }
  // Stable across different files even if unrelated channels are inserted.
  const id='xrk:'+name.toLowerCase().replaceAll('%','%25').replaceAll(':','%3a').replaceAll('|','%7c')
  return {id,name,unit,read,step,common}
}

export function native(time:Float64Array,values:Float64Array,step=false):Native {
  const gaps:number[]=[]
  const stride=Math.max(1,Math.floor(time.length/512))
  for (let i=1;i<time.length;i+=stride) gaps.push(time[i]-time[i-1])
  gaps.sort((a,b)=>a-b)
  const period=gaps[gaps.length>>1]??0
  return {time,values,step,limit:Math.min(.5,period*1.6)+1e-8}
}
export function atNative(s:Native,t:number) {
  const {time,values,step,limit}=s
  let a=0,b=time.length
  while (a<b) {
    const m=(a+b)>>>1
    if (time[m]<t-1e-8) a=m+1
    else b=m
  }
  if (a===time.length||!Number.isFinite(t)) return NaN
  if (Math.abs(time[a]-t)<1e-8) return values[a]
  if (!a||time[a]-time[a-1]>limit) return NaN
  if (step) return values[a-1]
  return values[a-1]+(values[a]-values[a-1])*(t-time[a-1])/(time[a]-time[a-1])
}

export function gpsSignals(view:DataView,points:number[],f:Fixes) {
  const n=points.length
  const blank=()=>new Float64Array(n).fill(NaN)
  const forward=blank(),lateral=blank(),yaw=blank()
  let prev=NaN
  const rad=Math.PI/180
  for (const [i,p] of points.entries()) {
    const x=view.getInt32(p+32,true),y=view.getInt32(p+36,true),z=view.getInt32(p+40,true)
    const a=f.lat[i]*rad,b=f.lon[i]*rad
    const east=-Math.sin(b)*x+Math.cos(b)*y
    const north=Math.cos(a)*z-Math.sin(a)*(Math.cos(b)*x+Math.sin(b)*y)
    const heading=f.kmh[i]>=3?Math.atan2(east,north)/rad:NaN
    const dt=(f.time[i]-f.time[i-1])/1000
    if (i&&dt>0&&dt<=.5&&Number.isFinite(f.kmh[i]+f.kmh[i-1])) {
      forward[i]=(f.kmh[i]-f.kmh[i-1])/(3.6*dt*9.81)
      yaw[i]=((heading-prev+540)%360-180)/dt
      lateral[i]=f.kmh[i]/3.6*yaw[i]*rad/9.81
    }
    prev=heading
  }
  // Status remains inspectable during an outage. Motion must have two valid fixes.
  const data:[string,string,string,boolean,Float64Array][]=[
    ['gps_sat','GPS satellites','#',true,Float64Array.from(points,p=>view.getUint8(p+51))],
    ['gps_fix','GPS fix','',true,Float64Array.from(points,p=>view.getUint8(p+14))],
    ['gps_pdop','GPS pDOP','',false,Float64Array.from(points,p=>view.getUint16(p+48,true)/100)],
    ['gps_accuracy','GPS position accuracy','m',false,Float64Array.from(points,p=>view.getUint32(p+28,true)/100)],
    ['gps_vel_accuracy','GPS velocity accuracy','m/s',false,Float64Array.from(points,p=>view.getUint32(p+44,true)/100)],
    ['gps_tow','GPS time of week','ms',true,Float64Array.from(points,p=>view.getUint8(p+15)&8?view.getUint32(p+4,true):NaN)],
    ['gps_week','GPS week','',true,Float64Array.from(points,p=>view.getUint8(p+15)&4?view.getInt16(p+12,true):NaN)],
    ['gps_inline','GPS longitudinal · derived','g',false,forward],
    ['gps_lateral','GPS lateral · derived','g',false,lateral],
    ['gps_yaw','GPS yaw rate · derived','deg/s',false,yaw]
  ]
  return data
}
