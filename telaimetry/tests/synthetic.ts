import {grouped,receiverRecord} from '../../tests/fixtures/grouped'
import {record} from '../../tests/fixtures/xrk'

// Use the existing fictional circle and independently generated sensor
// packets. No sample, name, time, or coordinate comes from a recording.
export function loggerFixture(change?:(fix:Buffer,ms:number)=>void) {
  const {defs,stream,grp,laps}=grouped()
  const tag=(name:string,payload:Buffer,version=1)=>record(name.padEnd(4,'\0'),payload,version)
  const nul=(r:Buffer)=>tag(r.subarray(2,5).toString(),r.subarray(12,-8))
  const vehicle=Buffer.from(defs[0].subarray(12,-8))
  vehicle.fill(0,32,56)
  vehicle.write('Vehicle speed',32)
  const config=tag('CNF',Buffer.concat([tag('CHS',vehicle),...defs.slice(1).map(nul),nul(grp)]))
  const fixes:Buffer[]=[]
  for (let ms=0;ms<=26000;ms+=40) {
    const fix=receiverRecord(ms)
    fix[15]=12
    change?.(fix,ms)
    fixes.push(fix)
  }
  const markers=laps.map(l=>tag('LAP',l.subarray(12,-8),3))
  const encode=(items=markers)=>Uint8Array.from(Buffer.concat([config,stream,tag('GPS',Buffer.concat(fixes)),...items]))
  return {raw:encode(),markers,encode}
}

// A second instrument on the same fictional course for cross-format smoke.
export function ringCsv() {
  const rows=['Format,AiM CSV File','Session,Synthetic Ring','Vehicle,Test Kart','Racer,Driver B',
    'Date,2025-01-18','Time,13:10:00','Sample Rate,10','Duration,26','Segment,Session',
    'Beacon Markers,5,15,26','Segment Times,0:05.000,0:10.000,0:11.000','',
    'Time,GPS Speed,GPS Latitude,GPS Longitude,RPM,Throttle,Brake Pressure,Gear',
    's,km/h,deg,deg,rpm,%,bar,','']
  for (let i=0;i<=260;i++) {
    const lap2=i>=150,t=i/10
    const a=(t-(lap2?15:5))/(lap2?11:10)*2*Math.PI
    const r=300/(2*Math.PI)
    rows.push([t,lap2?1080/11:108,r*Math.cos(a)/110574,r*Math.sin(a)/111319,
      3000+i,50+25*Math.cos(a),8+6*Math.sin(a),3].join(','))
  }
  return rows.join('\r\n')+'\r\n'
}
