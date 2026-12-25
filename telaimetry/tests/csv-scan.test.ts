import assert from 'node:assert/strict'
import test from 'node:test'
import {decodeCsv,importAim,importAimBytes} from '../../src/core/aim'

// The string entry point always uses Papa. Every sample, warning and lap from
// the byte scanner must match it, including the rows it hands back.
function csv(quote:boolean) {
  const q=(s:string)=>quote?'"'+s+'"':s
  const row=(cells:string[])=>cells.map(q).join(',')
  const names=['Time','GPS Speed','GPS Latitude','GPS Longitude','RPM','TPS','Lateral','Spare']
  const lines=[row(['Format','AiM CSV File']),row(['Session','Synthetic']),row(['Beacon Markers','100','200','300']),'',
    row(names),row(['s','km/h','deg','deg','rpm','%','g','']),'']
  const count=45000
  for (let i=0;i<count;i++) {
    const a=i/5000*2*Math.PI
    const cells=[(i/50).toFixed(3),(100+20*Math.cos(a)).toFixed(3),(44+Math.cos(a)/500).toFixed(9),
      (-1-Math.sin(a)/500).toFixed(9),String(3000+i%4000),(50+i%50).toFixed(2),(-2*Math.sin(a)).toFixed(3),(i/7).toFixed(4)]
    if (i%9000===8000) cells[7]=''
    if (i===30001) cells[6]='-0.00'
    if (i===30002) cells[6]='NaN'
    if (i===30003) cells[6]='1.5e-1'
    if (i===30004) cells[7]='.5'
    if (i===30005) cells[7]='1234567890.1234567'
    if (i===30006) cells[0]='bad'
    if (i===30007) cells.pop()
    if (i===30008) cells.push('','')
    lines.push(row(cells))
  }
  return new TextEncoder().encode(lines.join('\r\n')+'\r\n')
}
for (const quote of [false,true]) test('byte scanner matches Papa'+(quote?' with quoted cells':''),()=>{
  const bytes=csv(quote)
  assert.ok(bytes.length>2*1024**2)
  assert.deepEqual(importAimBytes(bytes),importAim(decodeCsv(bytes)))
})
