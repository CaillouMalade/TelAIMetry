import assert from 'node:assert/strict'
import test from 'node:test'
import {importAim,importAimBytes} from '../../src/core/aim'
import {csvBlocks} from '../../src/core/csv-blocks'

// Exports of 2 MiB or more with 16+ columns skip Papa Parse for a hand-written
// number reader. Every cell is generated here, so both readers have a known answer.
const channels=24,samples=16_000,late=15_000
const cell=(row:number,c:number)=>c===0?100+row%7/10:(row*31+c*977)%100_003/10**(c%5)
const text=(row:number,c:number)=>cell(row,c).toFixed(c===0?1:c%5)

function wide(sep=',',eol='\r\n',change?:(cells:string[],row:number)=>void) {
  const decimal=(s:string)=>sep===';'?s.replace('.',','):s
  const names=['GPS Speed',...Array.from({length:channels-1},(_,i)=>'Aux '+(i+1))]
  const lines=[['Format','AiM CSV File'],['Segment','Session'],
    ['Beacon Markers',...['10.03','210.03','410.03','610.03'].map(decimal)],[],
    ['Time',...names],['s','km/h',...names.slice(1).map(()=>'')]].map(r=>r.join(sep))
  for (let row=0;row<samples;row++) {
    const cells=[(row/20).toFixed(2),...names.map((_,c)=>text(row,c))].map(decimal)
    change?.(cells,row)
    lines.push(cells.join(sep))
  }
  return lines.join(eol)+eol
}
function read(csv:string) {
  const bytes=new TextEncoder().encode(csv)
  assert.ok((csvBlocks(bytes)?.ends.length??0)>=3,'fixture must reach the block reader')
  return importAimBytes(bytes)
}
// Lap 1 starts at 10.03 s. Its first own sample is row 201 (10.05 s).
const at=(row:number)=>row<4201?{lap:1,index:row-200}:row<8201?{lap:2,index:row-4200}:{lap:3,index:row-8200}

test('block reader returns every written value for comma, semicolon and tab exports',()=>{
  for (const [sep,eol] of [[',','\r\n'],[';','\r\n'],['\t','\n']]) {
    const {session,samples:kept}=read(wide(sep,eol))
    assert.equal(kept,samples)
    assert.deepEqual(session.laps.map(l=>!l.invalid),[false,true,true,true,false])
    for (const row of [201,4200,4201,9_999,12_200]) for (let c=0;c<channels;c++) {
      const {lap,index}=at(row),id=c?'aux_'+c:'speed'
      assert.equal(session.laps[lap].values[id][index],Number(text(row,c)),[sep,row,id].join(' '))
    }
  }
})

test('irregular cells after the first block fall back to the CSV parser without shifting a channel',()=>{
  const csv=wide(',','\r\n',(cells,row)=>{
    if (row===late) cells[5]='-12.5'
    if (row===late+1) cells[6]=''
    if (row===late+2) cells[7]='1e3'
    if (row===late+3) cells[8]='"7.5"'
    if (row===late+4) cells.push('9') // shifted row, must be dropped whole
    if (row===late+5) cells.pop()
    if (row===late+6) cells[9]='1234567890.5'
  })
  const {session,samples:kept}=read(csv),whole=importAim(csv)
  assert.equal(kept,samples-1)
  assert.deepEqual(session.warnings,whole.session.warnings)
  assert.ok(session.warnings.some(w=>/Skipped 1 row\. More values than columns/.test(w)))
  assert.ok(session.warnings.some(w=>/^1 row had fewer cells/.test(w)))
  const tail=session.laps[4],value=(row:number,c:number)=>{
    const i=tail.time.findIndex(t=>Math.abs(t+tail.start-row/20)<1e-6)
    return i<0?undefined:tail.values['aux_'+c][i]
  }
  assert.equal(value(late,4),-12.5)
  assert.ok(Number.isNaN(value(late+1,5)))
  assert.equal(value(late+2,6),1000)
  assert.equal(value(late+3,7),7.5)
  assert.equal(value(late+4,1),undefined)
  assert.ok(Number.isNaN(value(late+5,channels-1)))
  assert.equal(value(late+6,8),1234567890.5)
  assert.equal(value(late+7,1),Number(text(late+7,1)))
  for (const [i,lap] of session.laps.entries()) assert.deepEqual(lap.values,whole.session.laps[i].values)
})
