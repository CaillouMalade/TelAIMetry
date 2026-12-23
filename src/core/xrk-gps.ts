// Supported GPS/GPS1 records are 4 logger bytes + 52 UBX NAV-SOL bytes.
// Convert centimetres in the Earth-centred frame to WGS84 geodetic degrees.
// We use iterative latitude refinement, independent of the reference decoder.
const a=6378137,flattening=1/298.257223563,e2=flattening*(2-flattening)
const weekMs=604800000
const maxBridgeMs=500

function geodetic(x:number,y:number,z:number){
  const p=Math.hypot(x,y)
  let lat=Math.atan2(z,p*(1-e2)),radius=0
  for(let k=0;k<6;k++){
    const sin=Math.sin(lat)
    radius=a/Math.sqrt(1-e2*sin*sin)
    lat=Math.atan2(z+e2*radius*sin,p)
  }
  return {lat:lat*180/Math.PI,lon:Math.atan2(y,x)*180/Math.PI,alt:p/Math.cos(lat)-radius}
}

type Fail=(reason:string)=>never
export function gpsRecords(data:DataView,offsets:number[],origin:number,endMs:number,fail:Fail,
  options:{clockFlagsOnly?:boolean,excludeBadMotion?:boolean}={}){
  const n=offsets.length
  const blank=()=>new Float64Array(n).fill(NaN)
  const time=blank(),lat=blank(),lon=blank(),alt=blank(),kmh=blank(),accuracy=blank()
  let firstTow=NaN,weekEpoch=NaN,firstMs=0,prevTow=NaN,valid=0,unchecked=0
  let previous:{x:number,y:number,z:number,vx:number,vy:number,vz:number,i:number,sigma:number}|undefined
  let moving=0,travel=0,chords=0,dx=0,dy=0,dz=0,uncertainty=0,motionStart=0,headingMismatch=false
  function resetMotion(){
    moving=travel=chords=dx=dy=dz=uncertainty=0
  }
  for(const [i,p] of offsets.entries()){
    const s32=(k:number)=>data.getInt32(p+k,true)
    const u32=(k:number)=>data.getUint32(p+k,true)
    const ms=s32(0)-origin
    if(ms<0||ms>endMs||(i&&ms<=time[i-1]))fail('GPS clock outside the logger timeline or out of order')
    time[i]=ms
    const fix=data.getUint8(p+14),flags=data.getUint8(p+15),sv=data.getUint8(p+51)
    if(fix>5||flags&0xf0)fail('unknown GPS status')
    // The logger is authoritative for lap timing. Compare elapsed receiver
    // time where both week and TOW are valid, including GPS week rollover.
    const week=data.getInt16(p+12,true)
    if((flags&4)&&week<0)fail('invalid receiver week')
    if(flags&8){
      if(u32(4)>=weekMs||Math.abs(s32(8))>500000)fail('invalid receiver time')
      const tow=u32(4)+s32(8)/1e6
      if(!Number.isFinite(firstTow)){firstTow=tow;firstMs=ms}
      const wraps=Math.round((firstTow+ms-firstMs-tow)/weekMs)
      const receiverMs=tow+wraps*weekMs
      if(flags&4){
        if(!Number.isFinite(weekEpoch))weekEpoch=week-wraps
        if(week!==weekEpoch+wraps)fail('GPS week and logger clocks disagree')
      }
      if(receiverMs<=prevTow||Math.abs(receiverMs-firstTow-(ms-firstMs))>Math.min(100,20+(ms-firstMs)*.0005))
        fail('GPS and logger clocks disagree')
      prevTow=receiverMs
    }else unchecked++
    // Keep invalid positions genuinely missing. Never write (0,0), hold the
    // last known position or bridge an explicit receiver outage.
    // Some logger exports only keep the two time-valid bits throughout
    // the stream. Require 3D, satellite, accuracy and motion checks there too.
    if(fix!==3||(!(flags&1)&&!(options.clockFlagsOnly&&flags===12))||sv<4||u32(28)>5000||u32(44)>500)continue
    const x=s32(16)/100,y=s32(20)/100,z=s32(24)/100
    const pos=geodetic(x,y,z)
    const vx=s32(32)/100,vy=s32(36)/100,vz=s32(40)/100,sigma=u32(44)/100
    const speed=Math.hypot(vx,vy,vz)*3.6
    if(Math.abs(pos.lat)>89.9||pos.alt< -500||pos.alt>9000||speed>500)
      fail('implausible GPS position or velocity')
    if(previous){
      const dt=(ms-time[previous.i])/1000
      const chord=Math.hypot(x-previous.x,y-previous.y,z-previous.z)
      if(chord>20+160*dt||Math.abs(pos.lon-lon[previous.i])>180)
        fail('GPS jump or unsupported longitude wrap')
      if(i===previous.i+1&&dt*1000<=maxBridgeMs){
        // Integrate each ECEF component in the same frame as the measured
        // displacement. A speed magnitude alone cannot detect reversed axes.
        if(!moving){uncertainty=accuracy[previous.i];motionStart=previous.i}
        uncertainty+=dt*(sigma+previous.sigma)/2
        dx+=dt*(vx+previous.vx)/2-(x-previous.x)
        dy+=dt*(vy+previous.vy)/2-(y-previous.y)
        dz+=dt*(vz+previous.vz)/2-(z-previous.z)
        moving+=dt
        travel+=dt*(speed+kmh[previous.i])/7.2
        chords+=chord
        if(moving>=.999){
          const stale=travel>10&&chords<travel*.5
          // A conservative rejection policy, not a statistical confidence
          // interval. Allow turning, quantization and reported uncertainty.
          const tolerance=Math.max(5,.35*travel,uncertainty+u32(28)/100)
          const residual=Math.hypot(dx,dy,dz)
          if(stale||Math.max(chords,travel)>10&&residual>tolerance){
            if(!options.excludeBadMotion)fail(stale?'GPS position is inconsistent with reported motion':'GPS velocity disagrees with position changes')
            // Report a heading discrepancy separately when distance still
            // agrees. Never use velocity direction to construct the route.
            if(!stale&&Math.abs(chords-travel)<=tolerance&&residual<travel){
              headingMismatch=true
            }else{
              // Invalidate the entire observed interval. The current
              // point has not been counted or written yet.
              for(const values of [kmh,lat,lon,alt,accuracy])values.fill(NaN,motionStart,i)
              valid-=i-motionStart
              previous=undefined
              resetMotion()
              continue
            }
          }
          resetMotion()
        }
      }else resetMotion()
    }
    previous={x,y,z,vx,vy,vz,i,sigma}
    lat[i]=pos.lat;lon[i]=pos.lon;alt[i]=pos.alt
    kmh[i]=speed;accuracy[i]=u32(28)/100
    valid++
  }
  if(valid<2)fail('too few valid 3D GPS fixes')
  return {time,lat,lon,alt,kmh,accuracy,valid,unchecked,headingMismatch}
}

export type Fixes=ReturnType<typeof gpsRecords>

// Explicit no-fix flags and complete silence are different failure modes.
// Include both speed knots used to interpolate the timed crossings. A
// receiver need not share the speed sensor's sample phase.
export function checkGpsSpeed(gps:Fixes,values:Float32Array,period:number,start:number,end:number,fail:Fail){
  const left=Math.floor(start/period)*period,right=Math.ceil(end/period)*period
  let covered=left
  for(let i=0;i<gps.time.length;i++){
    const t=gps.time[i]
    if(!Number.isFinite(gps.kmh[i])&&(gps.time[i-1]??-Infinity)<=right&&(gps.time[i+1]??Infinity)>=left)
      fail('GPS speed is unreliable during a receiver outage in timed coverage')
    if(t<left||t>right)continue
    if(t-covered>maxBridgeMs)fail('GPS speed lacks continuous receiver coverage in timed laps')
    covered=t
  }
  if(right-covered>maxBridgeMs)fail('GPS speed lacks receiver coverage at the finish')

  // Even one zero during a short loss of reception can move a crossing.
  // Reject a reported stop contradicted by a nearby moving fix. Never
  // substitute the receiver's velocity for the recorded speed.
  let j=0
  for(let t=left;t<=right;t+=period){
    if(values[t/period]>1)continue
    while(j<gps.time.length&&gps.time[j]<t)j++
    for(const k of [j-1,j])if(Math.abs(gps.time[k]-t)<=100&&gps.kmh[k]>20)
      fail('GPS speed reports a stop while the receiver is moving')
  }
}

// Raw receiver channels stay sparse. Only the separate drawing path is
// estimated. Preserve no-fix knots even if the receiver immediately recovers.
export function projectGps(gps:Fixes,grid:Float64Array,speed:Float64Array,startMs:number,endMs:number,fail:Fail){
  const blank=()=>new Float64Array(grid.length).fill(NaN)
  const lat=blank(),lon=blank(),alt=blank(),kmh=blank(),accuracy=blank()
  const path={lat:blank(),lon:blank()}
  let j=0,prev=-1,covered=0,disagreement=0,span=0,run=0,longest=0,badRun=0
  for(let i=0;i<grid.length;i++){
    const t=grid[i]
    if(t!==gps.time[j])continue
    lat[i]=path.lat[i]=gps.lat[j]
    lon[i]=path.lon[i]=gps.lon[j]
    kmh[i]=gps.kmh[j];alt[i]=gps.alt[j];accuracy[i]=gps.accuracy[j]
    const dt=prev>=0?t-grid[prev]:Infinity
    if(prev>=0&&dt<=maxBridgeMs&&Number.isFinite(lat[prev]+lat[i])){
      span=Math.max(span,dt)
      for(let k=prev+1;k<i;k++){
        const f=(grid[k]-grid[prev])/dt
        path.lat[k]=lat[prev]+f*(lat[i]-lat[prev])
        path.lon[k]=lon[prev]+f*(lon[i]-lon[prev])
      }
      // Sustained disagreement catches unit and phase errors without making
      // a single noisy fix a substitute for measured vehicle speed.
      const overlap=Math.min(endMs,t)-Math.max(startMs,grid[prev])
      if(overlap>0&&Number.isFinite(speed[i]+speed[prev])){
        covered+=overlap
        run+=overlap
        longest=Math.max(longest,run)
        if(Math.abs(kmh[i]-speed[i])>Math.max(5,.05*speed[i])){
          disagreement+=overlap
          badRun+=overlap
          if(badRun>=1000)fail('GPS velocity disagrees with the speed channel')
        }else badRun=0
      }
    }else run=badRun=0
    prev=i
    j++
  }
  if(longest<1000)fail('insufficient continuous GPS coverage in timed laps')
  if(disagreement>.2*covered)fail('GPS velocity disagrees with the speed channel')
  return {lat,lon,alt,kmh,accuracy,path,span}
}
