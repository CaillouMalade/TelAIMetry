// AiM Race Studio CSV importer.
import {clip} from './clip'
import {compactChannel,compactSize,type EncodedColumn} from './compact'
import {csvBlocks} from './csv-blocks'
import {insertCrossings} from './crossings'
import {counterTicks,reviewCrossings} from './crossing-review'
import {estimatePressure,fastestPressureInterval,isPressureTrace,pressureChannel} from './evidence'
import {last,lower,suggestLaps} from './analysis'
import Papa from 'papaparse'
import type { Channel, Lap, Session, Timing } from './model'

export interface AimOptions {
  /** Session name. Defaults to the file's Session/Venue and Date. */
  name?: string
  /** Refuse files with more than this many samples × channels. */
  maxValues?: number
}

export interface AimMetadata {
  /** Every metadata row, key as written, non-empty values as text. */
  raw: Record<string, string[]>
  format?: string
  session?: string
  track?: string
  vehicle?: string
  racer?: string
  championship?: string
  comment?: string
  date?: string
  time?: string
  sampleRate?: number
  duration?: number
  segment?: string
  /** Seconds as written, before resolving the origin. */
  beaconMarkers: number[]
  /** Seconds, AiM's own segment (lap) durations. */
  segmentTimes: number[]
}

export interface AimImport {
  session: Session
  omitted?: string[]
  metadata: AimMetadata
  delimiter: string
  /** Samples kept after dropping bad times, duplicates and out-of-order rows. */
  samples: number
  /** Session-clock times (after rebasing) where the logger timer restarted. */
  resets: number[]
  /** Median sample interval in seconds. */
  interval: number
}

export class AimParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AimParseError'
  }
}

/** Limits and tolerances, exported so docs and tests can refer to them. */
export const AIM_LIMITS = {
  maxValues: 60_000_000, // ~480 MB of Float64 samples
  maxPreambleRows: 2000, // rows allowed before the first data row
  gapMinSeconds: 0.5, // a gap is max(this, gapIntervals × median interval)
  gapIntervals: 5,
  resetMinSeconds: 1, // a backwards jump beyond max(this, 10 × interval) is a reset
  segmentTimeTolerance: 0.02, // Segment Times vs Beacon Markers, seconds
  lapShortRatio: 0.6, // complete laps outside these × median are invalid
  lapLongRatio: 1.5,
  lapDistanceTolerance: 0.15, // reject large departures from typical circuit length
  maxSpeedMissing: 0.2, // share of a lap where speed may be NaN
} as const

/** Parse an AiM Race Studio CSV export into a Session. Throws AimParseError. */
export function decodeCsv(input:ArrayBuffer|Uint8Array<ArrayBuffer>):string{
  const bytes=input instanceof Uint8Array?input:new Uint8Array(input)
  function decode(encoding:string){
    const decoder=new TextDecoder(encoding,{fatal:encoding==='utf-8'})
    // Bound each native decoder allocation. Preserve partial code points
    // between chunks and flush the last sequence, including invalid UTF-8.
    const step=1024*1024
    let text=''
    for(let i=0;i<bytes.length;i+=step)
      text+=decoder.decode(bytes.subarray(i,i+step),{stream:true})
    return text+decoder.decode()
  }
  if(bytes[0]===255&&bytes[1]===254)return decode('utf-16le')
  if(bytes[0]===254&&bytes[1]===255)return decode('utf-16be')
  try{return decode('utf-8')}
  catch{return decode('windows-1252')}
}

export function parseAim(csv: string, options: AimOptions = {}): Session {
  return importAim(csv, options).session
}

export function parseAimBytes(bytes:Uint8Array<ArrayBuffer>,options:AimOptions={}){
  return importAimBytes(bytes,options).session
}

/** Same bounded byte reader, retaining the parsed header for a local library. */
export function importAimBytes(bytes:Uint8Array<ArrayBuffer>,options:AimOptions={}):AimImport{
  const blocks=csvBlocks(bytes)
  if(!blocks)return importAim(decodeCsv(bytes),options)
  return readAim(decodeCsv(bytes.subarray(0,blocks.ends[0])),options,blocks)
}

// Worker transfer only. Ordinary parser callers always get complete Float64
// columns. The worker sends packed auxiliaries alongside the primary traces.
export function parseWorkerCsv(bytes:Uint8Array<ArrayBuffer>,packed:EncodedColumn[]){
  const blocks=csvBlocks(bytes)
  if(!blocks)return parseAim(decodeCsv(bytes))
  return readAim(decodeCsv(bytes.subarray(0,blocks.ends[0])),{},blocks,packed).session
}

// ---------------------------------------------------------------- helpers

const NUM = /^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?$/

// All exact doubles. With at most 15 digits the numerator is exact too, so one
// division rounds exactly like Number() on the same decimal text.
const powers=Array.from({length:16},(_,k)=>Number('1e'+k))

// After the header, the block planner guarantees ASCII and a single line
// ending. Consume only complete, full-width rows of plain decimals, optionally
// signed or quoted, and empty cells. Keep the scratch row separate so text, an
// exponent, a gap, an extra cell or other syntax leaves the entire row to Papa.
function numericPrefix(bytes:Uint8Array,start:number,end:number,sep:number,eol:number,
  columns:Column[],times:number[],capacity:number){
  const row=new Float64Array(columns.length+1)
  const narrow=columns.some(c=>c.data instanceof Uint8Array)
  let i=start
  while(i<end&&times.length<capacity){
    const line=i
    for(let c=0;c<row.length;c++){
      const quoted=bytes[i]===34
      if(quoted)i++
      const negative=bytes[i]===45
      if(negative)i++
      const first=i
      let value=0,digit=0
      while(i<end&&(digit=bytes[i]-48)>=0&&digit<=9){value=value*10+digit;i++}
      let digits=i-first
      if(digits){
        // An unquoted separator always ends the cell, even a comma.
        if(i<end&&(bytes[i]===46||bytes[i]===44)&&(quoted||bytes[i]!==sep)){
          const fraction=++i
          while(i<end&&(digit=bytes[i]-48)>=0&&digit<=9){value=value*10+digit;i++}
          if(i===fraction)return line
          digits+=i-fraction
          if(digits>15)return line
          value/=powers[i-fraction]
        }else if(digits>15)return line
        if(negative)value=-value
      }else{
        // A missing sample. Rows without a time stay with the full parser.
        if(negative||c===0)return line
        value=NaN
      }
      if(quoted){
        if(i===end||bytes[i]!==34)return line
        i++
      }
      row[c]=value
      if(c<columns.length){
        if(i===end||bytes[i]!==sep)return line
        i++
      }else if(i<end){
        if(bytes[i]!==10&&bytes[i]!==13)return line
        i+=eol
      }
    }
    const index=times.length
    times.push(row[0])
    if(narrow)for(let c=0;c<columns.length;c++)storeValue(columns[c],index,row[c+1])
    else for(let c=0;c<columns.length;c++)columns[c].data[index]=row[c+1]
  }
  return i
}

/** Number from a cell; accepts a decimal comma. Empty or text gives NaN. */
function num(cell: string | undefined): number {
  if (cell === undefined) return NaN
  // Short unsigned readings have an exact integer numerator and divisor.
  // Leave signs (including -0), exponents and unusual forms to the full grammar.
  if(cell.length>0&&cell.length<=9){
    let value=0,i=0,point=-1
    for(;i<cell.length;i++){
      const digit=cell.charCodeAt(i)-48
      if(digit<0||digit>9){
        if((digit===-2||digit===-4)&&point<0&&i>0&&i+1<cell.length){
          point=i
          continue
        }
        break
      }
      value=value*10+digit
    }
    if(i===cell.length)return point<0?value:value/powers[cell.length-point-1]
  }
  const t = cell.trim()
  if (t === '' || !NUM.test(t)) return NaN
  const value = Number(t.includes(',') ? t.replace(',', '.') : t)
  return Number.isFinite(value) ? value : NaN
}

/** "1:02.345", "1:02:03.5", "62,345" or "62.345" to seconds. */
function duration(text: string): number {
  const parts = text.trim().split(':')
  if (parts.length > 3) return NaN
  let s = 0
  for (const [i,p] of parts.entries()) {
    const v = num(p)
    if (!Number.isFinite(v) || v < 0 || (i>0&&v>=60) || (i<parts.length-1&&!Number.isInteger(v))) return NaN
    s = s * 60 + v
  }
  return s
}

/** Time cell: seconds, or a clock "m:ss.sss" as some tools write it. */
function timeCell(cell: string | undefined): number {
  const v = num(cell)
  if (Number.isFinite(v) || cell === undefined) return v
  return /^\s*\d+:\d/.test(cell) ? duration(cell) : NaN
}

const blank = (row: string[]) => row.every(c => c.trim() === '')
const keyOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
const fmt = (s: number) => (Math.round(s * 1000) / 1000).toString()

function median(xs: number[]): number {
  if (!xs.length) return NaN
  const a = [...xs].sort((p, q) => p - q)
  const m = a.length >> 1
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]
}

function splitLine(line: string, delimiter: string): string[] {
  const r = Papa.parse<string[]>(line, { delimiter, preview: 1 })
  return (r.data[0] ?? []).map(c => String(c).trim())
}

function timeScale(unit:string){
  if(/^(ms|msec)$/i.test(unit))return .001
  if(/^min$/i.test(unit))return 60
  if(/^(s|sec|secs|seconds?)$/i.test(unit))return 1
  throw new AimParseError('Unknown time unit. Export sample times in seconds, ms or minutes.')
}

function isHeader(row: string[]): boolean {
  if (!/^time\b/i.test(row[0] ?? '')) return false
  const named = row.filter(c => c.trim() !== '').length
  if (named < 2) return false
  // The metadata block also has a "Time" row: "Time","10:15 AM".
  const second = row[1] ?? ''
  return !/^\d{1,2}[:.h]\d{2}/i.test(second) && !/\b[ap]\.?m\.?$/i.test(second)
}

// ------------------------------------------------------- channel mapping

type Canon = 'speed' | 'lat' | 'lon' | 'throttle' | 'brake' | 'rpm'
const CANON: Canon[] = ['speed', 'lat', 'lon', 'throttle', 'brake', 'rpm']

// Ordered tiers: an earlier tier wins over a later one, then column order.
const MATCH: Record<Canon, Array<(name: string, unit: string) => boolean>> = {
  speed: [
    n => /^gps[ _]?speed$/i.test(n),
    n => /^(speed|(?:vehicle|ground)[ _]?speed|veh[ _]?spd|spd)$/i.test(n),
  ],
  lat: [n => /^gps[ _]?lat(itude)?$/i.test(n), n => /^lat(itude)?$/i.test(n)],
  lon: [n => /^gps[ _]?(lon|long|longitude|lng)$/i.test(n), n => /^(lon|long|longitude|lng)$/i.test(n)],
  throttle: [
    n => /^(throttle|throttle[ _]?(pos(ition)?|%|pedal|angle)|tps|pps|ath|aps|accelerator([ _]?pedal)?|pedal[ _]?pos(ition)?)$/i.test(n),
    n => /throttle|\btps\b|\bpps\b/i.test(n),
  ],
  brake: [
    n => /^(brake|brk|brake[ _]?(press(ure)?|pos(ition)?|pedal)([ _]?(f|front))?|(f|front)[ _]?brake[ _]?press(ure)?|bps|p[ _]?brake)$/i.test(n),
    n => /brake|\bbrk\b/i.test(n) && !/temp|bias|balance|wear|light|disc|cool/i.test(n),
  ],
  rpm: [
    n => /^(rpm|engine[ _]?rpm|eng[ _]?rpm|engine[ _]?speed|rpm[ _]?engine)$/i.test(n),
    n => /rpm/i.test(n) && !/wheel|turbo|fan|pump/i.test(n),
  ],
}

interface Column {
  index: number // CSV column
  name: string
  unit: string // as written
  id: string
  canon?: Canon
  outUnit: string
  data: Float64Array|Uint8Array
  bad: number // non-numeric cells
  clipped: number // out of physical range
}

function widen(c:Column){
  if(c.data instanceof Uint8Array)c.data=new Float64Array(c.data)
  return c.data
}
function storeValue(c:Column,index:number,v:number){
  // Promote before the first value that would lose information, including
  // a missing sample, an interpolated decimal or a negative zero.
  if(c.data instanceof Uint8Array&&!Object.is(v,v&255))widen(c)
  c.data[index]=v
}

function speedFactor(unit: string): number | undefined {
  const u = unit.toLowerCase().replace(/\s/g, '')
  if (/^(km\/?h|kph|kmh|km\/hr)$/.test(u)) return 1
  if (/^(mph|mi\/h)$/.test(u)) return 1.609344
  if (/^(m\/s|mps|ms-1)$/.test(u)) return 3.6
  if (/^(knots?|kn|kts?)$/.test(u)) return 1.852
  return undefined
}

// Parentheses can qualify a signal (Target, Limit, rear circuit, etc.).
// Removing an unknown qualifier can turn a setpoint into a measurement.
function headerUnit(unit:string){
  return speedFactor(unit)!==undefined||!!distanceFactor(unit)||rpmScale(unit)!==undefined||
    /^(?:bar|psi|kpa|mpa|pa|mbar|%|pct|percent|fraction|ratio|rpm|krpm|x1000|hz|1\/min|deg|degrees?|°|dd|rad|radians?|°?[cf]|mv|v|g|s|ms|-)$/i.test(unit)
}
function throttleScale(unit:string){
  return /^(%|pct|percent)$/i.test(unit)?1:/^(fraction|ratio)$/i.test(unit)?100:undefined
}
function rpmScale(unit:string){
  return /^(rpm|1\/min|rev\/min|r\/min)$/i.test(unit)?1:/^(krpm|x1000|k)$/i.test(unit)?1000:undefined
}

function slug(name: string): string {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'channel'
}

// --------------------------------------------------------------- import

/** Parse and also return metadata and timing details. Throws AimParseError. */
export function importAim(csv: string, options: AimOptions = {}): AimImport {
  if (typeof csv !== 'string') throw new AimParseError('Expected the CSV file as text.')
  return readAim(csv,options)
}

function readAim(csv:string,options:AimOptions,blocks?:ReturnType<typeof csvBlocks>,packed?:EncodedColumn[]):AimImport{
  const warnings: string[] = []
  let text = csv.replace(/^﻿/, '')
  if (text.includes('\u0000')) {
    text = text.replace(/\u0000/g, '')
    warnings.push('Removed NUL characters: the file was probably UTF-16 decoded as UTF-8.')
  }
  if (text.trim() === '') throw new AimParseError('The file is empty.')

  // ---- delimiter and signature, from the head of the file only
  const head = text.slice(0, 65536).split(/\r\n|\r|\n/)
  let first = 0
  while (first < head.length && head[first].trim() === '') first++
  let delimiter = ''
  const sep = /^\s*"?sep=(.)"?\s*$/i.exec(head[first] ?? '')
  if (sep) {
    delimiter = sep[1]
    text = text.slice(text.indexOf(head[first]) + head[first].length)
    first++
  }
  let signature: string | undefined
  for (const d of delimiter ? [delimiter] : [',', ';', '\t']) {
    const cells = splitLine(head[first] ?? '', d)
    if (/^format$/i.test(cells[0] ?? '') && /csv/i.test(cells[1] ?? '')) {
      delimiter = d
      signature = cells[1]
      break
    }
  }
  if (!signature) {
    let best = 0
    for (const line of head) {
      for (const d of delimiter ? [delimiter] : [',', ';', '\t']) {
        const cells = splitLine(line, d)
        if (isHeader(cells) && cells.length > best) {
          best = cells.length
          delimiter = d
        }
      }
      if (best) break
    }
    if (!best) {
      throw new AimParseError('Not an AiM CSV export: no "Format","AiM CSV File" line and no "Time" channel header.')
    }
    warnings.push('No "Format" line: parsed as an AiM-style CSV without its metadata signature.')
  } else if (!/aim/i.test(signature)) {
    warnings.push(`Format is "${signature}", not "AiM CSV File"; parsed with the AiM layout.`)
  }

  // ---- stream rows
  const pre: string[][] = []
  let header: string[] | undefined
  let width = 0 // header cells up to the last named one
  let units: string[] = []
  let columns: Column[] = []
  let timeIndex = 0
  let timeUnit = ''
  let clockCells=false
  const times: number[] = []
  let badTimeRows = 0
  let extraCells = 0
  let shortRows = 0
  let csvErrors = 0
  let fatal: string | undefined
  const maxValues = options.maxValues ?? AIM_LIMITS.maxValues
  let capacity=0
  let reserved=0
  const tooLarge=()=>new AimParseError(`File too large: over ${maxValues.toLocaleString('en')} values (samples × channels).`)

  const startData = (at: number) => {
    let h = -1
    for (let i = at - 1; i >= 0; i--) if (isHeader(pre[i])) { h = i; break }
    if (h < 0) return false
    header = pre[h].map(c => c.trim())
    width = header.length
    while (width > 0 && header[width - 1] === '') width--
    if(width>1024)throw new AimParseError('Over 1,024 columns. Export fewer channels.')
    // A physical row count is an upper bound, even with quoted multiline
    // metadata. Avoid a large eager allocation for severely ragged input.
    const lines=/[^\r\n]+/g
    let count=blocks?.rows??0
    if(!blocks)while(lines.test(text))count++
    const size=blocks?.bytes.length??text.length
    capacity=Math.min(count,Math.floor(maxValues/width),Math.max(256,Math.ceil(size/width)))
    // A small reserve keeps off-grid exports in a single transferable buffer
    // per channel. Never increase the configured sample limit.
    capacity=Math.min(Math.floor(maxValues/width),capacity+Math.min(4096,Math.ceil(capacity/100)))
    // Probe a short prefix before allocating a full column. Continuously
    // varying channels can start directly in doubles with no promotion copy.
    if(packed&&width>=16&&capacity*width>=1_000_000&&
      pre[at].slice(1,width).filter(cell=>{const v=num(cell);return Object.is(v,v&255)}).length>=8){
      reserved=capacity
      capacity=256
    }
    timeIndex = 0
    // Between header and data: the units row, then anything else is ignored.
    const between = pre.slice(h + 1, at).filter(r => !blank(r))
    units = (between[0] ?? []).map(c => c.trim())
    if (between.length > 1) warnings.push(`Ignored ${plural(between.length - 1, 'extra row')} between the units row and the data.`)
    if (!between.length) warnings.push('No units row: units taken from channel names where given, otherwise assumed.')
    const tu = /[[(]([^\])]+)[\])]\s*$/.exec(header[0])
    timeUnit = (units[0] || tu?.[1] || 's').trim()
    if(tu&&timeScale(tu[1].trim())!==timeScale(timeUnit))
      throw new AimParseError('Conflicting time units in header and units row.')
    columns = []
    for (let j = 0; j < header.length; j++) {
      if (j === timeIndex || j >= width) continue
      let name = header[j]
      let unit = units[j] ?? ''
      const m = /^(.*?)\s*[[(]([^\])]+)[\])]\s*$/.exec(name)
      // "(F)" on a brake pressure channel can identify a circuit. Keep
      // that qualifier just like "(R)" instead of inferring Fahrenheit.
      const circuit=m&&/^f$/i.test(m[2].trim())&&/brake[ _-]+press(?:ure)?$/i.test(m[1].trim())
      if (m && m[1] && !circuit && headerUnit(m[2].trim())) {
        name = m[1].trim()
        const hint=m[2].trim()
        if(unit&&MATCH.speed.some(test=>test(name,unit))&&speedFactor(hint)!==speedFactor(unit))
          throw new AimParseError('Conflicting speed units in header and units row.')
        if(unit&&/distance/i.test(name)&&distanceFactor(hint)!==distanceFactor(unit))
          throw new AimParseError('Conflicting distance units in header and units row.')
        if(/brake/i.test(name)&&unit&&hint.toLowerCase()!==unit.toLowerCase())
          throw new AimParseError('Conflicting brake units in header and units row.')
        if(unit&&MATCH.throttle.some(test=>test(name,unit))&&throttleScale(hint)!==throttleScale(unit))
          throw new AimParseError('Conflicting throttle units in header and units row.')
        if(unit&&MATCH.rpm.some(test=>test(name,unit))&&rpmScale(hint)!==rpmScale(unit))
          throw new AimParseError('Conflicting engine speed units in header and units row.')
        if (!unit) unit = hint
      }
      columns.push({
        index: j, name: name || `Column ${j + 1}`, unit, id: '', outUnit: unit,
        data: new Float64Array(capacity), bad: 0, clipped: 0,
      })
    }
    pre.length = h // keep the metadata rows only
    return true
  }

  const takeRow = (row: string[]) => {
    const tt = timeCell(row[timeIndex])
    if(Number.isFinite(tt)&&row[timeIndex]?.includes(':'))clockCells=true
    if (!Number.isFinite(tt)) {
      badTimeRows++
      return
    }
    // Non-empty overflow may mean an unquoted decimal comma shifted a
    // timestamp or channel. There is no reliable way to realign this row.
    if(row.length>width&&row.slice(width).some(c=>c.trim()!=='')){
      extraCells++
      return
    }
    const index=times.length
    if(index===capacity){
      const next=reserved||Math.min(Math.floor(maxValues/width),Math.ceil(capacity*1.5))
      if(next<=capacity)throw tooLarge()
      for(const c of columns){
        const small=reserved&&c.data.every(v=>Object.is(v,v&255))
        const grown=small?new Uint8Array(next):new Float64Array(next)
        grown.set(c.data)
        c.data=grown
      }
      capacity=next
      reserved=0
    }
    times.push(tt)
    if (row.length < width) shortRows++
    for (const c of columns) {
      const cell = row[c.index]
      if (cell === undefined) {
        storeValue(c,index,NaN)
        continue
      }
      const v = num(cell)
      if (Number.isNaN(v) && cell.trim() !== '') c.bad++
      storeValue(c,index,v)
    }
  }

  const parseBlock=(chunk:string)=>Papa.parse<string[]>(chunk, {
    delimiter,
    newline:blocks?.newline as '\n'|'\r'|'\r\n'|undefined,
    skipEmptyLines: false,
    step(result, parser) {
      if (fatal) return
      if (result.errors.length) csvErrors += result.errors.length
      // With dynamicTyping disabled Papa already emits strings, including
      // empty cells. Avoid allocating a second row on every sample.
      const row = result.data
      if (header) {
        if (blank(row)) return
        takeRow(row)
        return
      }
      pre.push(row)
      if (!blank(row) && Number.isFinite(timeCell(row[0])) && startData(pre.length - 1)) {
        takeRow(row)
        return
      }
      if (pre.length > AIM_LIMITS.maxPreambleRows) {
        fatal = `No channel header and numeric data in the first ${AIM_LIMITS.maxPreambleRows} rows.`
        parser.abort()
      }
    },
  })
  parseBlock(text)
  if(blocks){
    const decoder=new TextDecoder()
    const {bytes,ends}=blocks
    const numeric=delimiter===','||delimiter===';'||delimiter==='\t'
    const eol=blocks.newline.length,feed=blocks.newline.charCodeAt(eol-1)
    for(let i=1;!fatal&&i<ends.length;i++){
      const end=ends[i]
      let at=ends[i-1],lines=1
      while(!fatal&&at<end){
        if(numeric&&header&&columns.length===width-1){
          const before=times.length
          at=numericPrefix(bytes,at,end,delimiter.charCodeAt(0),eol,columns,times,capacity)
          if(times.length-before>=64)lines=1
          if(at>=end)break
        }else lines=Infinity
        // Give Papa only the rows the prefix refused, then resume. Back off
        // geometrically so a file of unusual rows still parses in large blocks.
        let stop=at
        for(let n=0;n<lines&&stop<end;n++){
          const next=bytes.indexOf(feed,stop)
          stop=next<0||next>=end?end:next+1
        }
        lines*=4
        parseBlock(decoder.decode(bytes.subarray(at,stop)))
        at=stop
      }
    }
  }
  if (fatal) throw new AimParseError(fatal)
  if (!header) {
    throw new AimParseError('No data: expected a "Time" channel header, a units row and numeric rows.')
  }
  if (csvErrors) warnings.push(`CSV syntax problems in ${plural(csvErrors, 'place')} (unbalanced quotes or ragged rows); read as best possible.`)

  // ---- metadata
  const metadata = readMetadata(pre, warnings)

  // ---- time unit
  const tScale = timeScale(timeUnit)
  if(clockCells&&tScale!==1)throw new AimParseError('Clock-formatted samples conflict with the time unit. Export times in seconds.')
  if (tScale !== 1) for (let i = 0; i < times.length; i++) times[i] *= tScale
  if (badTimeRows) warnings.push(`Dropped ${plural(badTimeRows, 'row')} without a numeric time.`)
  if (shortRows) warnings.push(`${plural(shortRows, 'row')} had fewer cells than the header; absent cells read as missing.`)
  if (extraCells) {
    const message='More values than columns. Check decimal commas or export again with a semicolon separator.'
    if(extraCells>=times.length)throw new AimParseError(message)
    warnings.push(`Skipped ${plural(extraCells,'row')}. ${message}`)
  }

  // ---- timeline: duplicates, out-of-order rows, resets, gaps
  const steps: number[] = []
  for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1]) steps.push(times[i] - times[i - 1])
  if (times.length < 2 || !steps.length) throw new AimParseError('Fewer than two samples with increasing time.')
  const interval = median(steps)
  const resetJump = Math.max(AIM_LIMITS.resetMinSeconds, 10 * interval)
  const keep: number[] = []
  const t: number[] = []
  const resets: number[] = []
  let duplicates = 0
  let outOfOrder = 0
  let overlapAt:number|undefined
  let offset = 0
  let prev = times[0]
  keep.push(0)
  t.push(times[0])
  for (let i = 1; i < times.length; i++) {
    const d = times[i] - prev
    if (d > 1e-9) {
      // fall through
    } else if (d > -1e-9) {
      duplicates++
      continue
    } else if (-d <= resetJump) {
      // A single late row is recoverable. Two rising readings repeating
      // an interval could be a reset or a reordered block. Don't invent
      // an offset or trust beacon alignment beyond the last accepted tick.
      if(times[i+1]>times[i]+1e-9&&times[i+1]<=prev+1e-9)overlapAt??=prev+offset
      outOfOrder++
      continue
    } else {
      offset = prev + offset + interval - times[i]
      resets.push(times[i] + offset)
    }
    prev = times[i]
    keep.push(i)
    t.push(times[i] + offset)
  }
  if (duplicates) warnings.push(`Dropped ${plural(duplicates, 'sample')} with a repeated timestamp (first kept).`)
  if (outOfOrder) warnings.push(`Dropped ${plural(outOfOrder, 'out-of-order sample')}.`)
  if(overlapAt!==undefined)warnings.unshift('Clock readings overlap. Only laps completed before the overlap can be compared.')
  if (resets.length) {
    warnings.push(`Logger timer restarted ${plural(resets.length, 'time')} (at ${resets.map(fmt).join(', ')} s on the rebased clock); later samples were shifted to keep time increasing and laps across a restart are invalid.`)
  }
  if (t.length < 2) throw new AimParseError('Fewer than two usable samples.')

  const dts: number[] = []
  for (let i = 1; i < t.length; i++) dts.push(t[i] - t[i - 1])
  const sortedDt = [...dts].sort((a, b) => a - b)
  const gapLimit = Math.max(AIM_LIMITS.gapMinSeconds, AIM_LIMITS.gapIntervals * interval)
  const gaps = dts.filter(d => d > gapLimit)
  if (gaps.length) warnings.push(`${plural(gaps.length, 'data gap')} longer than ${fmt(gapLimit)} s (longest ${fmt(sortedDt[sortedDt.length-1])} s).`)
  const p10 = quantile(sortedDt, 0.1)
  const p90 = quantile(sortedDt, 0.9)
  if (p90 > 1.5 * p10) warnings.push(`Variable sample rate: intervals from ${fmt(p10)} to ${fmt(p90)} s (10th–90th percentile); samples kept at their own times.`)
  if (metadata.sampleRate && metadata.sampleRate > 0) {
    const expected = 1 / metadata.sampleRate
    if (Math.abs(interval - expected) / expected > 0.1) {
      warnings.push(`Sample Rate says ${metadata.sampleRate} Hz but samples are ${fmt(1 / interval)} Hz apart; the samples were used.`)
    }
  }
  const lastRaw = times[keep[keep.length - 1]]
  if (metadata.duration !== undefined && !resets.length && Math.abs(lastRaw-times[0]-metadata.duration) > Math.max(1, 3 * interval)) {
    warnings.push(`Duration says ${fmt(metadata.duration)} s but ${times[0]===0?'samples end at':'the sample span is'} ${fmt(lastRaw-times[0])} s (trimmed or truncated export?).`)
  }

  // ---- channels: drop empty, map canonical, convert units, range checks
  const empty = columns.filter(c => !keep.some(i => Number.isFinite(c.data[i])))
  const named = empty.filter(c => !c.name.startsWith('Column '))
  if (named.length) warnings.push(`Dropped ${plural(named.length, 'channel')} with no numeric samples: ${named.map(c => c.name).join(', ')}.`)
  columns = columns.filter(c => !empty.includes(c))
  assignChannels(columns, keep, warnings)
  for (const c of columns) {
    if (c.bad) warnings.push(`${c.name}: ${plural(c.bad, 'non-numeric value')} read as missing.`)
    if (c.clipped) warnings.push(`${c.name}: ${plural(c.clipped, 'value')} outside the physical range read as missing.`)
  }
  const canon = Object.fromEntries(columns.filter(c => c.canon).map(c => [c.canon, c])) as Partial<Record<Canon, Column>>
  const cumulative=columns.find(c=>/^(?:gps[ _]?)?(?:(?:session|total)[ _]?)?distance$/i.test(c.name)&&distanceFactor(c.unit))
  if (!canon.speed) warnings.push(cumulative?'No speed channel. Using the recorded distance where continuous.':canon.lat && canon.lon ? 'No speed channel: distance from GPS positions.' : 'No speed channel and no GPS position: lap distance cannot be measured.')
  const absent = (['throttle', 'brake', 'rpm'] as const).filter(k => !canon[k])
  if (absent.length) warnings.push(`No ${absent.join(', ')} channel${absent.length > 1 ? 's' : ''}.`)

  // Keep indices increase strictly, so in-place compaction never overwrites
  // an unread value. Clear discarded tails before transferring buffers.
  const series = new Map<Column, Float64Array>()
  const deferred:Column[]=[]
  for (const c of columns) {
    if(keep.length!==times.length){
      for(let k=0;k<keep.length;k++)c.data[k]=c.data[keep[k]]
      c.data.fill(0,keep.length,times.length)
    }
    if(packed&&c.data instanceof Uint8Array&&!c.canon&&c!==cumulative&&
      !/^(?:gps_|lap)/.test(c.id)&&!/brake|\bbrk\b|^bps$/i.test(c.name)){
      deferred.push(c)
      continue
    }
    series.set(c,widen(c).subarray(0,keep.length))
  }
  const time = Float64Array.from(t)
  const la = canon.lat && series.get(canon.lat)
  const lo = canon.lon && series.get(canon.lon)
  if (la && lo) {
    let nofix = 0
    const gpsSpeed=canon.speed&&/^gps[ _]?speed$/i.test(canon.speed.name)?series.get(canon.speed):undefined
    for (let i = 0; i < la.length; i++) if (la[i] === 0 && lo[i] === 0) {
      la[i] = lo[i] = NaN
      if(gpsSpeed)gpsSpeed[i]=NaN
      nofix++
    }
    if (nofix) warnings.push(`${plural(nofix, 'GPS sample')} at 0,0 (no fix) read as missing.`)
    let jumps=0
    // Reject isolated position spikes only if both neighbors agree. Leave
    // sustained shifts for the distance checks instead of fabricating a fix.
    const impossible=(i:number,j:number)=>haversine(la[i],lo[i],la[j],lo[j])>20+160*(time[j]-time[i])
    for(let i=1;i<time.length-1;i++){
      if(impossible(i-1,i)&&impossible(i,i+1)&&!impossible(i-1,i+1)){
        la[i]=lo[i]=NaN
        jumps++
      }
    }
    if(jumps)warnings.push(`Excluded ${plural(jumps,'isolated GPS jump')}.`)
  }

  // ---- laps
  const timing:Timing={first:time[0],last:time[time.length-1],basis:'Sample clock',interval,
    declaredDuration:metadata.duration,date:metadata.date,time:metadata.time,vehicle:metadata.vehicle,
    event:metadata.championship,track:metadata.track}
  const channels: Channel[] = columns.map(c => ({ id: c.id, name: c.name, unit: c.outUnit,
    ...(c.canon&&c.unit!==c.outUnit?{inputUnit:c.unit}:{}) }))
  const pressure=pressureChannel(channels).field
  const sensor=pressure&&columns.find(c=>c.id===pressure.id)
  const pressureInterval=sensor&&!sensor.bad&&!sensor.clipped?
    fastestPressureInterval(series.get(sensor)!,time):undefined
  const pressureIds=channels.filter(isPressureTrace).map(c=>c.id)
  const cuts:ReturnType<typeof clip>['cut'][]=[]
  const {laps,counterBasis,overlapBasis,priorBasis,crossingBasis,cadenceBasis} = buildLaps({
    timing,time, metadata, interval, gapLimit, resets, overlapAt, warnings,pressureIds,
    columns:deferred.length?columns.filter(c=>series.has(c)):columns, series, canon, cumulative,
  },deferred.length?cuts:undefined)

  if(sensor&&pressureInterval!==undefined&&!shortRows&&!csvErrors&&!badTimeRows&&!extraCells&&!duplicates&&!outOfOrder){
    for(const lap of laps)if(!lap.invalid)estimatePressure(lap,sensor.id,pressureInterval)
    if(laps.some(l=>l.pressure))warnings.push('Pressure traces estimate values between regularly spaced samples. Missing sensor intervals stay blank.')
  }
  const name = options.name
    ?? ([metadata.session, metadata.date].filter(Boolean).join(' — ') || 'AiM session')
  const session={name,channels,laps,warnings,timing,...(counterBasis?{counterBasis}:{}),...(overlapBasis?{overlapBasis}:{}),
    ...(priorBasis?{priorBasis}:{}),...(crossingBasis?{crossingBasis}:{}),...(cadenceBasis?{cadenceBasis}:{})}
  if(packed&&deferred.length){
    // Reuse a single double-precision workspace for clipping and encoding.
    // A fallback column keeps its own lap arrays. Reuse only after encoding.
    const count=compactSize(session)
    const work=new Float64Array(time.length)
    let scratch:Float64Array[]=[]
    for(const c of deferred){
      work.set(c.data.subarray(0,work.length))
      for(const [i,l] of laps.entries())
        l.values[c.id]=cuts[i](work,scratch[i]??=new Float64Array(l.time.length))
      const col=compactChannel(session,c.id,count)
      if(col)packed.push(col)
      else scratch=[]
    }
  }
  return {session,metadata,delimiter,samples:keep.length,resets,interval,omitted:empty.map(c=>c.name)}
}

// --------------------------------------------------------------- metadata

function readMetadata(rows: string[][], warnings: string[]): AimMetadata {
  const m: AimMetadata = { raw: Object.create(null), beaconMarkers: [], segmentTimes: [] }
  const seen=new Set<string>()
  for (const row of rows) {
    if (blank(row)) continue
    const key = row[0].trim()
    const values = row.slice(1).map(v => v.trim()).filter(v => v !== '')
    if (!key) continue
    const token=keyOf(key)
    if(['beaconmarkers','segmenttimes','duration','segment'].includes(token)&&seen.has(token))
      throw new AimParseError('Repeated lap timing metadata. Export a single session with one set of timing rows.')
    seen.add(token)
    m.raw[key] = values
    const one = values.join(' ')
    switch (keyOf(key)) {
      case 'format': m.format = one; break
      case 'session': if(one)m.session=one; break
      case 'venue': case 'track': m.track=one; m.session ||= one; break
      case 'vehicle': m.vehicle = one; break
      case 'racer': case 'driver': case 'user': m.racer ??= one; break
      case 'championship': case 'event': m.championship ??= one; break
      case 'comment': m.comment = one; break
      case 'date': case 'logdate': m.date = one; break
      case 'time': case 'logtime': m.time = one; break
      case 'segment': m.segment = one; break
      case 'samplerate': {
        const v = num(values[0])
        if (Number.isFinite(v)) m.sampleRate = v
        break
      }
      case 'duration': {
        if(values.length>1)throw new AimParseError('Multiple Duration values. Check timing metadata.')
        const v = num(values[0])
        const d = Number.isFinite(v) ? v : values[0] ? duration(values[0]) : NaN
        if (Number.isFinite(d)&&d>=0) m.duration = d
        else if(values.length)throw new AimParseError('Invalid session Duration. Check timing metadata.')
        break
      }
      case 'beaconmarkers':
      case 'segmenttimes': {
        const beacon=token==='beaconmarkers'
        const cells=row.slice(1).map(v=>v.trim())
        while(cells.length&&!cells[cells.length-1])cells.pop()
        const parts=cells.flatMap(v=>v.split(/\s+/))
        const xs=parts.map(beacon?timeCell:duration)
        if(xs.some(x=>!Number.isFinite(x)||(!beacon&&x<=0)))
          throw new AimParseError(beacon?'Invalid Beacon Marker. Check for empty or unreadable crossings.':
            'Invalid Segment Time. A missing or nonpositive duration could shift all later laps.')
        if(beacon)m.beaconMarkers=xs
        else m.segmentTimes=xs
        break
      }
    }
  }
  return m
}

// --------------------------------------------------------------- channels

function assignChannels(columns: Column[], keep: number[], warnings: string[]) {
  for (const k of CANON) {
    const tried=new Set<Column>()
    let found=false
    for (const test of MATCH[k]) {
      if(k==='speed'){
        const candidates=columns.filter(c=>test(c.name,c.unit)&&speedFactor(c.unit)!==undefined)
        const [first,...others]=candidates
        // Compare before conversion so a rejected signal remains available
        // in Expert in its original units. Do not break a tie by column order.
        if(others.some(c=>{
          const a=speedFactor(first.unit)!,b=speedFactor(c.unit)!
          return keep.some(i=>{
            const x=first.data[i]*a,y=c.data[i]*b
            return Number.isFinite(x)!==Number.isFinite(y)||Math.abs(x-y)>.05
          })
        })){
          warnings.unshift('Conflicting speed channels. Excluded them from distance calculations. Export one vehicle speed channel or use independent distance or GPS.')
          break
        }
      }
      for(const c of columns){
        if(c.canon||tried.has(c)||!test(c.name,c.unit))continue
        tried.add(c)
        if(convert(c,k,keep,warnings)){
          c.canon=k
          found=true
          break
        }
      }
      if(found)break
    }
  }
  const used = new Set<string>()
  for (const c of columns) if (c.canon) { c.id = c.canon; used.add(c.id) }
  for (const c of columns) {
    if (c.canon) continue
    const base = slug(c.name)
    let id = base
    for (let n = 2; used.has(id) || (CANON as string[]).includes(id); n++) id = `${base}_${n}`
    c.id = id
    used.add(id)
  }
  // V1 views store channel positions. Keep a demoted signal in its old
  // display slot so e.g. an RPM trace in Hz cannot reopen as oil temperature.
  // These ranks have no influence on canonical IDs or distance integration.
  const slots=new Map<Column,number>()
  for(const c of columns)if(c.canon)slots.set(c,CANON.indexOf(c.canon))
  if(!used.has('speed')){
    const eligible=columns.filter(c=>!c.canon&&speedFactor(c.unit)!==undefined)
    const prior=eligible.find(c=>MATCH.speed[0](c.name,c.unit))??
      eligible.find(c=>MATCH.speed[1](c.name,c.unit))??
      eligible.find(c=>/speed|spd/i.test(c.name)&&!/accura|wind|engine|fan|pump|turbo|shaft/i.test(c.name))
    if(prior)slots.set(prior,CANON.indexOf('speed'))
  }
  if(!used.has('rpm')){
    for(const test of MATCH.rpm){
      const prior=columns.find(c=>!slots.has(c)&&test(c.name,c.unit))
      if(prior){slots.set(prior,CANON.indexOf('rpm'));break}
    }
  }
  columns.sort((a,b)=>(slots.get(a)??99)-(slots.get(b)??99)||a.index-b.index)
}

/** Convert a column to its canonical unit in place; false if impossible. */
function convert(c: Column, k: Canon, keep: number[], warnings: string[]): boolean {
  const d = widen(c)
  const unit = c.unit.trim()
  const map = (f: (v: number) => number) => { for (const i of keep) if (Number.isFinite(d[i])) d[i] = f(d[i]) }
  const range = (lo: number, hi: number) => map(v => (v < lo || v > hi ? (c.clipped++, NaN) : v))
  switch (k) {
    case 'speed': {
      const f = speedFactor(unit)
      if (f === undefined) {
        warnings.push(unit?`${c.name}: unknown speed unit "${unit}"; kept as a plain channel.`:
          `${c.name} has no speed unit. Excluded from distance calculations. Export with units or GPS positions.`)
        if(!unit)c.outUnit='unit unknown'
        return false
      }
      if (f !== 1) map(v => v * f)
      map(v => (v < 0 && v > -2 ? 0 : v))
      range(0, 500)
      c.outUnit = 'km/h'
      return true
    }
    case 'lat': case 'lon': {
      if (/rad/i.test(unit)) map(v => (v * 180) / Math.PI)
      else if (unit && !/^(deg|degrees?|°|dd)$/i.test(unit)) {
        warnings.push(`${c.name}: unknown unit "${unit}"; assumed degrees.`)
      }
      range(k === 'lat' ? -90 : -180, k === 'lat' ? 90 : 180)
      c.outUnit = 'deg'
      return true
    }
    case 'throttle': {
      const scale=throttleScale(unit)
      if(scale!==undefined){
        if(scale!==1)map(v=>v*scale)
      } else if (!unit || unit==='-') {
        let max = -Infinity
        for (const i of keep) if (d[i] > max) max = d[i]
        if (max <= 1.05) {
          map(v => v * 100)
          warnings.push(`${c.name}: values within 0–1 without a % unit; scaled to percent.`)
        } else if (!unit) warnings.push(`${c.name}: no unit; assumed percent.`)
      } else {
        warnings.push(`${c.name}: unit "${unit}" is not a percentage; kept as a plain channel.`)
        return false
      }
      range(-10, 110)
      c.outUnit = '%'
      return true
    }
    case 'rpm': {
      const scale=rpmScale(unit)
      if(unit&&scale===undefined){
        warnings.push(`${c.name}: kept in ${unit}. Confirm revolutions per minute before comparing engine speed.`)
        return false
      }
      if(scale===1000)map(v => v * scale)
      range(0, 30000)
      c.outUnit = 'rpm'
      return true
    }
    case 'brake':
      c.outUnit = unit
      return true
  }
}

// ------------------------------------------------------------------ laps

interface LapInput {
  pressureIds:string[]
  timing:Timing
  cumulative?:Column
  time: Float64Array
  metadata: AimMetadata
  interval: number
  gapLimit: number
  resets: number[]
  overlapAt?:number
  warnings: string[]
  columns: Column[]
  series: Map<Column, Float64Array>
  canon: Partial<Record<Canon, Column>>
}

export interface Segment {
  start:number; end:number; number:number; kind:'out'|'lap'|'in'|'whole'
  counterWindow?:Lap['counterWindow']
}

function distanceFactor(unit:string){
  return new Map([['m',1],['km',1000],['mi',1609.344],['ft',.3048]]).get(unit.trim().toLowerCase())
}
function recordedDistance(t:Float64Array,raw:Float64Array,scale:number){
  const d=Float64Array.from(raw,v=>(v-raw[0])*scale)
  for(let i=0;i<d.length;i++){
    if(!Number.isFinite(d[i]))return
    if(i>0&&(d[i]<d[i-1]||d[i]-d[i-1]>20+160*(t[i]-t[i-1])))return
  }
  return d[d.length-1]>0?{d,blind:0,ok:true}:undefined
}

function segments(inp: LapInput,counter?:Column): Segment[] {
  const { time, metadata: md, interval, warnings } = inp
  const t0 = time[0]
  const tEnd = time[time.length - 1]
  const tol = Math.max(3 * interval, 0.25)
  let markers = [...md.beaconMarkers]
  const timing=inp.timing,span=tEnd-t0
  const equal=(a:number,b:number)=>Math.abs(a-b)<1e-8
  const durationMatches=md.duration!==undefined&&equal(md.duration,span)
  const ambiguous=()=>new AimParseError('Ambiguous lap clock origin. Export the complete session with beacons on the sample clock and the recording duration.')
  if(markers.length){
    timing.basis='Beacon Markers on the sample clock'
    if(t0!==0){
      const fits=(offset:number)=>markers.every(x=>x+offset>=t0-1e-8&&x+offset<=tEnd+1e-8)
      const direct=fits(0),elapsed=fits(t0)
      // Refuse a plausible trim in preference to silently moving a lap.
      if(direct===elapsed)throw ambiguous()
      if(elapsed){
        if(inp.resets.length||!durationMatches)throw ambiguous()
        timing.basis='Elapsed Beacon Markers from the first sample'
        timing.offset=t0
        markers=markers.map(x=>x+t0)
      }
    }
  }

  if (!markers.length && md.segmentTimes.length) {
    let s = 0
    markers = md.segmentTimes.map(x => t0+(s += x))
    if(t0!==0&&(!durationMatches||!equal(s,span)||inp.resets.length))throw ambiguous()
    timing.basis='Segment Times from the first sample'
    timing.offset=t0
    warnings.push('No Beacon Markers: lap boundaries rebuilt from Segment Times.')
  } else if (markers.length && md.segmentTimes.length) {
    if (md.segmentTimes.length !== markers.length) {
      warnings.push(`${plural(md.segmentTimes.length, 'Segment Time')} for ${plural(markers.length, 'Beacon Marker')}; lap boundaries follow Beacon Markers.`)
    } else {
      let worst = 0
      let count = 0
      for (let i = 0; i < markers.length; i++) {
        const d = Math.abs(markers[i] - (i ? markers[i - 1] : t0) - md.segmentTimes[i])
        if (d > AIM_LIMITS.segmentTimeTolerance) { count++; worst = Math.max(worst, d) }
      }
      if (count) warnings.push(`Segment Times disagree with Beacon Markers in ${plural(count, 'segment')} (up to ${fmt(worst)} s); lap boundaries follow Beacon Markers.`)
    }
  }

  const sorted = markers.every((x, i) => !i || x > markers[i - 1])
  if (!sorted) {
    markers = [...new Set(markers)].sort((a, b) => a - b)
    warnings.push('Beacon Markers were not increasing; sorted and de-duplicated.')
  }
  const outside = markers.filter(x => x < t0 - tol || x > tEnd + tol)
  if (outside.length) {
    warnings.push(`Ignored ${plural(outside.length, 'Beacon Marker')} outside the recorded time ${fmt(t0)}–${fmt(tEnd)} s.`)
  }
  markers = markers.filter(x => x >= t0 - tol && x <= tEnd + tol)

  if (!markers.length) {
    if(counter){
      const nums=inp.series.get(counter)!
      const starts=[0]
      let valid=true
      for(let i=0;i<nums.length;i++){
        if(!Number.isSafeInteger(nums[i])||nums[i]<0){valid=false;break}
        if(i&&nums[i]!==nums[i-1]){
          if(nums[i]!==nums[i-1]+1){valid=false;break}
          starts.push(i)
        }
      }
      if(valid&&starts.length>=3){
        timing.basis='Estimated crossings from lap numbers'
        warnings.push('No beacon times. Crossings estimated at the first sample of each new lap number. Edge laps excluded.')
        return starts.map((i,k)=>{
          const next=starts[k+1]
          const kind=k===0?'out':k===starts.length-1?'in':'lap'
          // The sample before the start is outside this lap's own array.
          // Retain both brackets before clipping or a late counter update
          // can shorten the following lap with no visible gap in its data.
          const counterWindow=kind==='lap'?{start:time[i]-time[i-1],finish:time[next]-time[next-1]}:undefined
          return {start:time[i],end:time[next]??tEnd,number:nums[i],kind,counterWindow}
        })
      }
    }
    const lapNo = /lap\D*(\d+)/i.exec(md.segment ?? '')
    if (lapNo) return [{ start: t0, end: tEnd, number: Number(lapNo[1]), kind: 'lap' }]
    if (!md.beaconMarkers.length && !md.segmentTimes.length) warnings.push('No Beacon Markers or Segment Times: the recording is one segment without laps.')
    return [{ start: t0, end: tEnd, number: 1, kind: 'whole' }]
  }

  // Never snap a nearby crossing to a logger sample. Doing so changes the
  // ranked time. Only collapse numerical noise from summed segment durations.
  const eps=1e-8
  const atStart = markers.some(x => Math.abs(x - t0) <= eps)
  const atEnd = markers.some(x => Math.abs(x - tEnd) <= eps)
  if(markers.some(x=>x<t0-eps||x>tEnd+eps))
    warnings.unshift('Beacon outside sample coverage. Incomplete edge laps are excluded from comparison.')
  const crossings = markers.filter(x => x > t0 + eps && x < tEnd - eps)
  const bounds = [t0, ...crossings, tEnd]
  // A whole-session export ends with a marker at the end of the recording,
  // so its last segment is an in lap. An export cut on the line starts with
  // a marker at its first sample; then the final marker is a crossing too.
  const lapAligned = atStart && atEnd && !/session/i.test(md.segment ?? '')
  const firstFull = atStart
  const lastFull = lapAligned
  const out: Segment[] = []
  let n = firstFull ? 1 : 0
  for (let i = 0; i + 1 < bounds.length; i++) {
    const last = i + 2 === bounds.length
    const kind = i === 0 && !firstFull ? 'out' : last && !lastFull ? 'in' : 'lap'
    out.push({ start: bounds[i], end: bounds[i + 1], number: n++, kind })
  }
  // A single segment that is both out and in: the line was never crossed.
  if (out.length === 1 && !firstFull && !lastFull) out[0].kind = 'whole'
  return out
}

// Only estimate positions between two paired, plausible fixes. Work before
// clipping laps, so a beacon inside a gap cannot turn one long outage into
// two short ones. Never replace the measured channels.
function estimatePath(t:Float64Array,lat:Float64Array,lon:Float64Array,limit:number,segs:Segment[]){
  let previous=-1,span=0,fastest=Infinity,first=0
  const spans=new Float64Array(segs.length)
  let path:{lat:Float64Array,lon:Float64Array}|undefined
  for(let i=0;i<t.length;i++){
    if(!Number.isFinite(lat[i])||!Number.isFinite(lon[i]))continue
    const j=previous
    previous=i
    if(j<0)continue
    const dt=t[i]-t[j]
    fastest=Math.min(fastest,dt)
    if(i===j+1)continue
    if(dt>limit+1e-9||Math.abs(lon[i]-lon[j])>180||
      haversine(lat[j],lon[j],lat[i],lon[i])>20+160*dt)continue
    path??={lat:lat.slice(),lon:lon.slice()}
    span=Math.max(span,dt)
    while(first<segs.length&&segs[first].end<=t[j])first++
    for(let k=first;k<segs.length&&segs[k].start<t[i];k++)spans[k]=Math.max(spans[k],dt)
    for(let k=j+1;k<i;k++){
      const f=(t[k]-t[j])/dt
      path.lat[k]=lat[j]+f*(lat[i]-lat[j])
      path.lon[k]=lon[j]+f*(lon[i]-lon[j])
    }
  }
  return path&&{...path,span,spans,fastest}
}

// A slow out lap can dominate the session median. Tighten the local limit
// only after five consecutive original intervals support a faster cadence.
// A lone short interval or an interpolated beacon must not set the rate.
function rowTiming(time:Float64Array,seg:Segment,interval:number){
  const first=lower(time,seg.start),after=lower(time,seg.end)
  const end=time[after]===seg.end?after:after-1
  let step=interval,span=Math.max(seg.counterWindow?.start??0,seg.counterWindow?.finish??0)
  // Count entire brackets straddling a beacon, without mixing in slower
  // GPS fixes. Only complete intervals inside this lap establish cadence.
  for(let i=time[first]===seg.start?first+1:first;i<=after;i++){
    span=Math.max(span,time[i]-time[i-1])
    if(i<first+5||i>end)continue
    let longest=0
    for(let j=i;j>i-5&&longest<step;j--)longest=Math.max(longest,time[j]-time[j-1])
    step=Math.min(step,longest)
  }
  const limit=1.5*step+1e-8
  return {limit,uneven:span>limit}
}

function buildLaps(inp: LapInput,cuts?:ReturnType<typeof clip>['cut'][]){
  const counter=inp.columns.find(c=>/^lap(?:[ _]?(?:number|num|count|no))?$/i.test(c.name))
  const segs=segments(inp,counter)
  const stepCounter=counter&&inp.series.get(counter)!.every(v=>Number.isSafeInteger(v)&&v>=0)?counter:undefined
  const {time,pressureIds:ids}=inp
  // A skipped pressure tick can occur inside a usable lap. Inspect only
  // the original crossing intervals before inserting off-grid beacons.
  const limits=new Map(segs.map(seg=>[seg.start,rowTiming(time,seg,inp.interval)]))
  const pressureLimit=(start:number)=>Math.min(.5+1e-8,limits.get(start)!.limit)
  const unsafePressureCuts=new Map<number,string[]>()
  if(ids.length){
    const sensors=inp.columns.filter(c=>ids.includes(c.id))
    for(const {start,end} of segs)for(const t of [start,end]){
      const i=lower(time,t)
      if(!i||i===time.length||time[i]===t)continue
      // A crossing has a single shared value. A skipped tick on either
      // side must leave the pressure blank for both adjoining laps.
      if(time[i]-time[i-1]>pressureLimit(start)){
        unsafePressureCuts.set(t,ids)
        continue
      }
      if(unsafePressureCuts.has(t))continue
      const bad=sensors.filter(c=>{
        const raw=inp.series.get(c)!
        return raw[i-1]<0||raw[i]<0
      })
      if(bad.length)unsafePressureCuts.set(t,bad.map(c=>c.id))
    }
  }
  const gpsSpeed=!!inp.canon.speed&&/^gps[ _]?speed$/i.test(inp.canon.speed.name)
  const history:ScaleHistory={interval:inp.interval}
  const laps=buildTimedLaps({...inp,packCsv:true,cuts,unsafePressureCuts,gpsSpeed,stepCounter,history},segs)
  if(ids.length)for(const lap of laps)lap.pressureLimit={ids,seconds:pressureLimit(lap.start)}
  // Timing confidence is separate from marker validity. Keep the same
  // inspectable intervals and preserve the scale of earlier saved views.
  const changed=laps.filter(l=>!l.invalid&&!l.uneven&&limits.get(l.start)!.uneven)
  let cadenceBasis:number|undefined
  if(changed.length){
    const {a,b}=suggestLaps(laps)
    if(a&&b)cadenceBasis=last(a.distance)
    for(const lap of changed)lap.uneven=true
    inp.warnings.unshift('Sampling intervals vary within a lap. Check the gaps before comparing sections.')
  }
  return {laps,counterBasis:history.basis,overlapBasis:history.overlap,priorBasis:history.prior,crossingBasis:history.crossing,cadenceBasis}
}

type ScaleHistory={interval:number,basis?:Session['counterBasis'],overlap?:Session['overlapBasis'],prior?:Session['priorBasis'],crossing?:Session['crossingBasis']}

// Measure outages on the original timeline. A beacon inside a hole must
// not turn a single long estimate into two permissible short estimates.
function blindSpans(time:Float64Array,speed:Float64Array,segs:Segment[],lat?:Float64Array,lon?:Float64Array){
  const spans=new Float64Array(segs.length)
  let start=0,first=0
  for(let i=1;i<=time.length;i++){
    if(i<time.length&&!(Number.isFinite(speed[i-1])&&Number.isFinite(speed[i]))&&
      !(lat&&lon&&Number.isFinite(lat[i-1]+lon[i-1]+lat[i]+lon[i])))continue
    if(start<i-1){
      const from=time[start],to=time[i-1]
      while(first<segs.length&&segs[first].end<=from)first++
      for(let j=first;j<segs.length&&segs[j].start<to;j++)spans[j]=Math.max(spans[j],to-from)
    }
    start=i
  }
  return spans
}

// Both readers supply seconds and canonical units. Keep beacon clipping,
// integration and outlier exclusions identical across recording formats.
export function buildTimedLaps<T extends {id:string}>(inp: {
  time:Float64Array
  gapLimit:number
  resets:number[]
  overlapAt?:number
  warnings:string[]
  columns:T[]
  series:Map<T,Float64Array>
  canon:Partial<Record<Canon,T>>
  cumulative?:{id:string,unit:string}
  mapPath?:{lat:Float64Array,lon:Float64Array}
  packCsv?:boolean
  stepCounter?:T
  history?:ScaleHistory
  unsafePressureCuts?:Map<number,string[]>
  gpsSpeed?:boolean
  cuts?:ReturnType<typeof clip>['cut'][]
},segs:Segment[]):Lap[] {
  const { time, gapLimit, resets, warnings, columns, series, canon } = inp
  const speed = canon.speed && series.get(canon.speed)
  const lat = canon.lat && series.get(canon.lat)
  const lon = canon.lon && series.get(canon.lon)
  let path=lat&&lon?estimatePath(time,lat,lon,gapLimit,segs):undefined
  if(path)warnings.push(`Map positions are estimated between GPS fixes up to ${Math.ceil(path.span*1000-1e-6)} ms apart. Raw coordinates keep their gaps.`)
  // A repeated fix followed by an impossible one-tick catch-up is not
  // evidence of a stationary car. Mask the path before clipping laps,
  // keeping the raw receiver samples available for inspection.
  if(lat&&lon&&!inp.mapPath){
    let held=0,excluded=false,zeros=0
    const maskZero=(i:number)=>{
      if(inp.gpsSpeed&&speed&&speed[i]===0){speed[i]=NaN;zeros++}
    }
    if(!Number.isFinite(lat[0]+lon[0]))maskZero(0)
    for(let i=1;i<=time.length;i++){
      const tail=i===time.length
      if(!tail&&!Number.isFinite(lat[i]+lon[i]))maskZero(i)
      if(!tail&&lat[i]===lat[i-1]&&lon[i]===lon[i-1])continue
      const span=time[tail?i-1:i]-time[held]
      // Even a receiver that never recovers can contradict its own
      // coordinates. Require at least 5 m implied travel to allow jitter.
      const frozen=i>held+1&&inp.gpsSpeed&&speed&&span>gapLimit+1e-9&&speed[held]*span/3.6>5&&
        speed.subarray(held+1,i).every(v=>v===speed[held])
      if(i>held+1&&((!tail&&span>=.5&&
        haversine(lat[held],lon[held],lat[i],lon[i])>160*(time[i]-time[i-1]))||frozen)){
        path??={lat:lat.slice(),lon:lon.slice(),span:0,spans:new Float64Array(segs.length),fastest:Infinity}
        path.lat.fill(NaN,held+1,i)
        path.lon.fill(NaN,held+1,i)
        for(let j=held+1;j<i;j++)maskZero(j)
        excluded=true
      }
      held=i
    }
    if(excluded)warnings.push('Repeated GPS fixes conflict with movement. Check GPS reception. The map leaves these intervals blank.')
    if(zeros)warnings.push('Ignored zero GPS speed without a reliable position. Check the speed trace and receiver coverage.')
    if(inp.gpsSpeed&&speed){
      // A nonzero receiver value may also freeze. Do not apply this to
      // independent speed channels or bounded estimates between sparse fixes.
      const y=path?.lat??lat,x=path?.lon??lon
      let masked=false
      for(let i=0;i<time.length;){
        if(Number.isFinite(y[i]+x[i])||!(speed[i]>0)){i++;continue}
        const from=i
        while(i<time.length&&!Number.isFinite(y[i]+x[i])&&speed[i]===speed[from])i++
        if(time[Math.min(i,time.length-1)]-time[Math.max(0,from-1)]>gapLimit+1e-9){
          speed.fill(NaN,from,i)
          masked=true
        }
      }
      if(masked)warnings.push('Ignored unchanged GPS speed during a position outage. Check GPS reception or export an independent speed channel.')
    }
  }
  const track=inp.mapPath??path
  const spans=speed&&blindSpans(time,speed,segs,track?.lat??lat,track?.lon??lon)
  // Capture the original brackets before the packed CSV path inserts
  // crossings. A zero just outside a cut can affect both interpolated laps.
  const gpsZeros=new Set<number>()
  // CSV coordinates can be held by the same receiver. They do not
  // independently establish that a zero is a genuine stop.
  if(inp.history&&inp.gpsSpeed&&speed&&speed.includes(0)){
    for(const {start,end} of segs){
      const i=lower(time,start),j=lower(time,end)
      if(speed.subarray(time[i]===start?i:Math.max(i-1,0),j+1).includes(0))gpsZeros.add(start)
    }
  }
  const skippedCuts=new Set<number>()
  const checkBeacons=inp.history&&!segs.some(s=>s.counterWindow)
  const ticks=checkBeacons&&inp.stepCounter?counterTicks(time,series.get(inp.stepCounter)!,
    Math.min(gapLimit,1.5*inp.history!.interval+1e-8),segs):undefined
  let sparseLaps=0
  const laps: Array<Lap & { kind: Segment['kind']; end: number }> = []
  let tooShort = 0

  // Native channel storage is immutable and may have an excluded tail.
  // CSV storage can be expanded in place if the entire session fits.
  const share=segs.every(s=>time[lower(time,s.start)]===s.start&&time[lower(time,s.end)]===s.end)
  const offsets=!share&&inp.packCsv?insertCrossings(time,segs,series,gapLimit,inp.stepCounter):undefined
  for (const [index,seg] of segs.entries()) {
    const cut = clip(time, seg.start, seg.end, gapLimit,share)
    if (cut.observed < 2) {
      if(seg.kind==='lap'){skippedCuts.add(seg.start);skippedCuts.add(seg.end)}
      tooShort++
      continue
    }
    inp.cuts?.push(cut.cut)
    const tl = cut.elapsed
    let gap = cut.gap
    const values: Record<string, Float64Array> = Object.create(null)
    const noStartFix=inp.mapPath&&time[lower(time,seg.start)]!==seg.start
    const noEndFix=inp.mapPath&&time[lower(time,seg.end)]!==seg.end
    for (const c of columns) {
      const source=series.get(c)!
      const data=values[c.id]=offsets?source.subarray(offsets[index],offsets[index+1]+1):cut.cut(source,undefined,c===inp.stepCounter)
      // The drawing path can estimate an off-grid crossing, the recorded
      // receiver channels cannot. Off-grid cuts always own their buffers.
      if(inp.mapPath&&(c.id==='lat'||c.id==='lon'||c.id.startsWith('gps_'))){
        if(noStartFix)data[0]=NaN
        if(noEndFix)data[data.length-1]=NaN
      }
    }

    for(const id of inp.unsafePressureCuts?.get(seg.start)??[])values[id][0]=NaN
    for(const id of inp.unsafePressureCuts?.get(seg.end)??[])values[id][tl.length-1]=NaN
    const reasons: string[] = []
    if (cut.incomplete) reasons.push('beacon crossing within a data gap')
    const overlap=inp.overlapAt!==undefined&&seg.end>inp.overlapAt+1e-9
    if(overlap)reasons.push('uncertain timing after overlapping clock readings')
    if (resets.some(r => r <= seg.start)) reasons.push('beacon timing after logger restart is uncertain')
    if (seg.kind === 'out') reasons.push('out lap: recording start to first line crossing')
    if (seg.kind === 'in') reasons.push('in lap: last line crossing to recording end')
    if (seg.kind === 'whole') reasons.push('no lap markers: whole recording as one segment')
    if (resets.some(r => r > seg.start && r <= seg.end)) reasons.push('logger timer restarted inside the lap')
    const crossing=seg.counterWindow
    const crossingGap=crossing?Math.max(crossing.start,crossing.finish):0
    if(crossingGap>gapLimit)reasons.push(`lap number changed across a data gap of ${fmt(crossingGap)} s`)
    if (gap > gapLimit && (!crossing||gap>crossing.finish)) reasons.push(`data gap of ${fmt(gap)} s`)

    const map=inp.mapPath??path
    const position=map?{lat:cut.cut(map.lat),lon:cut.cut(map.lon)}:undefined
    let missing=0
    if(speed)for(const value of values.speed)if(!Number.isFinite(value))missing++
    const sparse=!!speed&&missing/tl.length>AIM_LIMITS.maxSpeedMissing
    const integrate=!!speed&&!sparse
    const recorded=!integrate&&inp.cumulative?recordedDistance(tl,values[inp.cumulative.id],distanceFactor(inp.cumulative.unit)!):undefined
    const dist=recorded??distance(tl,integrate?values.speed:undefined,position?.lat??values.lat,position?.lon??values.lon)
    if(integrate&&spans)dist.blind=Math.max(dist.blind,spans[index])
    if(!integrate&&inp.cumulative&&!recorded&&!dist.ok)reasons.push('recorded distance unavailable, implausible or reset')
    if(sparse&&!dist.ok)reasons.push(`speed missing in ${Math.round(missing/tl.length*100)}% of samples`)
    if (!dist.ok) reasons.push('no speed or GPS position to measure distance')
    else if ('jump' in dist&&dist.jump) reasons.push('implausible change in GPS position')
    else if (!integrate&&dist.blind>0) reasons.push('incomplete GPS coverage for distance')
    else if (dist.blind > gapLimit+1e-9) reasons.push(`speed missing for ${fmt(dist.blind)} s with no GPS to bridge it`)
    gap = Math.max(gap, dist.blind)
    // Compare GPS intervals with other fixes, not a faster logger channel.
    // Keep the full fix interval for Easy's threshold on either side of a
    // beacon, without applying a single outage to every lap in the file.
    const gpsSpan=path&&!recorded&&(!integrate||missing)?path.spans[index]:0
    const uneven=inp.history&&(Math.max(gap,crossingGap)>1.5*inp.history.interval+1e-8||
      gpsSpan>1.5*(path?.fastest??Infinity)+1e-8)
    gap=Math.max(gap,gpsSpan)
    const metres = dist.d[dist.d.length - 1]
    if (dist.ok && seg.kind === 'lap' && !(metres > 0 && Number.isFinite(metres))) {
      reasons.push(`lap covers only ${Math.round(metres)} m (stationary logger?)`)
    }
    const lap: Lap & { kind: Segment['kind']; end: number } = {
      number: seg.number, start: seg.start, time: tl, distance: dist.d, values, gap, gapLimit,
      position,distanceSource:recorded?'Recorded distance':integrate?(missing?'Speed with gap estimates':'Integrated speed'):'GPS positions', kind: seg.kind, end: seg.end,
    }
    if(uneven)lap.uneven=true
    if(overlap&&seg.kind==='lap'&&reasons.length===1)lap.excludedByClockOverlap=true
    if(crossing){
      lap.counterWindow=crossing
      if(crossing.start>gapLimit&&crossing.finish<=gapLimit&&reasons.length===1)lap.excludedByStartGap=true
    }
    if(inp.stepCounter)lap.counterId=inp.stepCounter.id
    if(sparse&&!reasons.length)sparseLaps++
    if (reasons.length) lap.invalid = reasons.join('; ')
    laps.push(lap)
  }
  if(sparseLaps)warnings.unshift(`Speed was sparse on ${plural(sparseLaps,'lap')}. Used independent distance or GPS positions. Missing speed samples stay blank.`)
  if (tooShort) warnings.push(`Skipped ${plural(tooShort, 'lap segment')} with fewer than two samples.`)

  // Old saves used the fastest eligible lap's length unless they stored
  // the suggested pair's scale explicitly. A missed crossing can change
  // both, even if neither selected lap touched it. Replay only the old
  // eligibility rules on shallow copies before changing the distance axis.
  const threshold=inp.history?1.5*inp.history.interval+1e-8:Infinity
  // Only offer recovery for laps the previous clock rule could accept.
  // Recheck outliers with the old population, without changing today's axis.
  if(inp.history&&laps.some(l=>l.excludedByClockOverlap)){
    const prior=laps.map(l=>({...l,invalid:l.excludedByClockOverlap?undefined:l.invalid}))
    excludeOutliers(prior,[])
    for(const [i,l] of prior.entries())if(l.invalid)delete laps[i].excludedByClockOverlap
    const {a,b,fastest}=suggestLaps(prior)
    if(a&&b)inp.history.overlap={fastest:last(fastest.distance),anchor:last(a.distance)}
  }
  if(inp.history&&laps.some(l=>l.counterWindow&&l.counterWindow.start>threshold)){
    const old=laps.map(l=>({...l,invalid:l.excludedByStartGap?undefined:l.invalid,uneven:(l.gap??0)>threshold}))
    excludeOutliers(old,[])
    for(const [i,l] of old.entries())if(l.invalid)delete laps[i].excludedByStartGap
    const {a,b,fastest}=suggestLaps(old)
    if(a&&b)inp.history.basis={fastest:last(fastest.distance),anchor:last(a.distance)}
  }
  for(const lap of laps)if(lap.counterWindow)lap.gap=Math.max(lap.gap??0,lap.counterWindow.start,lap.counterWindow.finish)
  const suspect=inp.history?possibleSplits(laps,skippedCuts):undefined
  // Capture only intervals that passed the raw clock, gap, edge and
  // distance checks. A marker review must never revive those exclusions.
  const full=checkBeacons?laps.filter(l=>l.kind==='lap'&&!l.invalid):[]
  const typical=median(full.map(l=>l.end-l.start))
  const weakEdges=new Set(checkBeacons?skippedCuts:[])
  if(checkBeacons&&full.length){
    for(const l of laps)if(l.kind==='lap'&&l.invalid&&l.end-l.start<=typical*.15){
      weakEdges.add(l.start)
      weakEdges.add(l.end)
    }
  }
  const review=reviewCrossings(full,ticks,gpsZeros,typical*AIM_LIMITS.lapShortRatio,weakEdges)
  const oldWarnings=review?[]:warnings
  excludeOutliers(laps,oldWarnings)
  // If two markers surround fewer than two actual samples, neither
  // adjacent interval can be ranked on that evidence. Keep neighbours
  // matching another observation available for inspection.
  const shared=new Set<Lap>()
  if(checkBeacons&&!review&&skippedCuts.size){
    const candidates=full.filter(l=>!l.invalid)
    const lengths=Float64Array.from(candidates,l=>last(l.distance)).sort()
    for(const l of candidates){
      if(!skippedCuts.has(l.start)&&!skippedCuts.has(l.end))continue
      const d=last(l.distance)
      if(lower(lengths,d*1.02+1e-8)-lower(lengths,d/1.02-1e-8)>=2)shared.add(l)
    }
  }
  if(inp.history&&(suspect?.size||gpsZeros.size)){
    const {a,b,fastest}=suggestLaps(laps)
    if(a&&b)inp.history.prior={fastest:last(fastest.distance),anchor:last(a.distance)}
    let split=0,zeros=0
    for(const lap of laps){
      if(lap.invalid)continue
      if(suspect?.has(lap)){
        lap.invalid='possible split lap. Check for an extra beacon or a missed crossing.'
        lap.excludedBySplit=true
        if(!shared.has(lap))split++
      }else if(gpsZeros.has(lap.start)&&lap.distanceSource==='Integrated speed'){
        lap.unverifiedGpsZero=true
        zeros++
      }
    }
    if(zeros)oldWarnings.unshift('GPS speed reached zero. Check video for a stop or signal loss before comparing sections.')
    if(split)oldWarnings.unshift('Possible split lap. Check for an extra beacon or a missed crossing. Excluded '+plural(split,'additional lap')+'.')
  }
  if((review||weakEdges.size)&&inp.history){
    const {a,b,fastest}=suggestLaps(laps)
    if(a&&b)inp.history.crossing={fastest:last(fastest.distance),anchor:last(a.distance)}
  }
  if(!review&&weakEdges.size){
    for(const l of shared){
      delete l.invalid
      delete l.excludedBySplit
      if(gpsZeros.has(l.start)&&l.distanceSource==='Integrated speed')l.unverifiedGpsZero=true
    }
    // A dropout can remove the evidence needed to add the pieces.
    // Keep the neighbours inspectable, but do not rank them as clean.
    for(const l of full)if(!l.invalid&&(weakEdges.has(l.start)||weakEdges.has(l.end)))l.uncertainCrossings=true
    if(full.some(l=>l.uncertainCrossings))warnings.unshift('Check crossings next to a short, invalid interval. The line may have been recorded twice.')
  }
  if(review){
    let excluded=0
    for(const l of full){
      if(!review.keep.has(l)&&!review.uncertain.has(l)){
        if(!l.invalid)l.excludedBySplit=true
        l.invalid=review.keep.size?'beacons disagree with lap numbers or the confirmed distance':'distance outside the possible lap lengths'
        excluded++
        continue
      }
      delete l.invalid
      delete l.excludedBySplit
      if(review.uncertain.has(l))l.uncertainCrossings=true
      if(gpsZeros.has(l.start)&&l.distanceSource==='Integrated speed')l.unverifiedGpsZero=true
    }
    if(full.some(l=>!l.invalid&&l.unverifiedGpsZero))warnings.unshift('GPS speed reached zero. Check video for a stop or signal loss before comparing sections.')
    if(excluded)warnings.unshift('Check the crossings. Excluded '+plural(excluded,'interval')+' with possible extra or missed markers.')
    if(review.uncertain.size)warnings.unshift('Unconfirmed crossings. Review the markers and lap numbers before comparing laps.')
  }
  if (!laps.some(l=>!l.invalid)) warnings.push('No valid complete lap in this file.')
  return laps.map(({ kind: _kind, end: _end, ...lap }) => lap)
}

// A median alone can prefer two halves to one whole lap, or keep a
// 99% fragment while rejecting only the short piece. Never join markers.
// Look for an independent length witness, excluding the two pieces
// themselves. Sorted bounds keep this O(n log n) even for long exports.
function possibleSplits(laps:Array<Lap & {kind:Segment['kind'],end:number}>,skipped:Set<number>){
  const full=laps.filter(l=>l.kind==='lap'&&!l.invalid)
  const marked=new Set<Lap>()
  for(const l of full)if(skipped.has(l.start)||skipped.has(l.end))marked.add(l)
  if(full.length<3)return marked
  const lengths=Float64Array.from(full,l=>last(l.distance)).sort()
  for(let i=1;i<full.length;i++){
    const a=full[i-1],b=full[i]
    if(a.end!==b.start)continue
    const x=last(a.distance),y=last(b.distance)
    function witnessed(d:number,tolerance:number){
      const lo=d/(1+tolerance)-1e-8,hi=d*(1+tolerance)+1e-8
      const count=lower(lengths,hi)-lower(lengths,lo)
      return count>Number(x>=lo&&x<hi)+Number(y>=lo&&y<hi)
    }
    if(!witnessed(x+y,.02))continue
    // A third lap like the two shorter ones supports a missed beacon
    // on the long lap. A sliver can implicate either neighbouring cut.
    if(Math.min(x,y)>(x+y)*AIM_LIMITS.lapDistanceTolerance&&
      witnessed(x,AIM_LIMITS.lapDistanceTolerance)&&witnessed(y,AIM_LIMITS.lapDistanceTolerance))continue
    marked.add(a);marked.add(b)
  }
  return marked
}

function excludeOutliers(laps:Array<Lap & {kind:Segment['kind'],end:number}>,warnings:string[]){
  // Lap-time outliers among otherwise valid complete laps.
  const full = laps.filter(l => l.kind === 'lap' && !l.invalid)
  if (full.length >= 3) {
    const dur = (l: { start: number; end: number }) => l.end - l.start
    const med = median(full.map(dur))
    let flagged = 0
    for (const l of full) {
      const r = dur(l) / med
      if (r < AIM_LIMITS.lapShortRatio) l.invalid = `lap ${Math.round(r * 100)}% of the median lap time (extra beacon or cut)`
      else if (r > AIM_LIMITS.lapLongRatio) l.invalid = `lap ${Math.round(r * 100)}% of the median lap time (pit, red flag or missed beacon)`
      else continue
      flagged++
    }
    if (flagged) warnings.push(`${plural(flagged, 'lap')} marked invalid for an outlying lap time.`)
  }
  // Validate raw lengths before alignment. A false beacon can produce a
  // plausible time and still select a fragment as the fastest lap.
  const candidates=full.filter(l=>!l.invalid)
  if(candidates.length>=2){
    const length=(l:Lap)=>l.distance[l.distance.length-1]
    const typical=median(candidates.map(length))
    const outliers=candidates.filter(l=>Math.abs(length(l)/typical-1)>AIM_LIMITS.lapDistanceTolerance)
    if(outliers.length){
      // With no majority there is no reliable way to pick the real circuit.
      const ambiguous=outliers.length*2>=candidates.length
      const excluded=ambiguous?candidates:outliers
      const reason=ambiguous?'lap distances disagree with no reliable reference':
        'distance differs by more than 15% from the median lap length'
      for(const l of excluded)l.invalid=reason+'. Check the beacons and distance channels.'
      warnings.unshift(`Excluded ${plural(excluded.length,'lap')} because ${reason}. Check the beacons and distance channels.`)
    }
  }
}

const EARTH = 6_371_008.8
function haversine(la1: number, lo1: number, la2: number, lo2: number): number {
  const r = Math.PI / 180
  const dla = (la2 - la1) * r
  const dlo = (lo2 - lo1) * r
  const h = Math.sin(dla / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin(dlo / 2) ** 2
  return 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(h)))
}

/**
 * Metres since lap start (t[0] = 0). A step is measured when speed is known at
 * both ends (trapezoid) or GPS is known at both ends (haversine). Unmeasured
 * steps use speed linearly interpolated across the hole; `blind` is the longest
 * run of them in seconds, so callers can refuse holes too long to bridge.
 */
function distance(t: Float64Array, v?: Float64Array, lat?: Float64Array, lon?: Float64Array) {
  const n = t.length
  const d = new Float64Array(n)
  const fin = Number.isFinite
  // Speed with holes filled linearly (edges held) for unmeasured steps only.
  let filled: Float64Array | undefined
  if (v) {
    filled = Float64Array.from(v)
    let prev = -1
    for (let i = 0; i <= n; i++) {
      if (i < n && !fin(v[i])) continue
      if (prev < 0 && i < n) for (let k = 0; k < i; k++) filled[k] = v[i]
      else if (prev >= 0 && i === n) for (let k = prev + 1; k < n; k++) filled[k] = v[prev]
      else if (prev >= 0) {
        for (let k = prev + 1; k < i; k++) filled[k] = v[prev] + ((t[k] - t[prev]) / (t[i] - t[prev])) * (v[i] - v[prev])
      }
      prev = i
    }
    if (prev < 0) filled = undefined // no speed at all in this lap
  }
  let ok = false
  let run = 0
  let blind = 0
  let jump = false
  for (let i = 1; i < n; i++) {
    const dt = t[i] - t[i - 1]
    let step: number
    if (v && fin(v[i]) && fin(v[i - 1])) {
      step = ((v[i] + v[i - 1]) / 2 / 3.6) * dt
      ok = true
      run = 0
    } else if (lat && lon && fin(lat[i]) && fin(lon[i]) && fin(lat[i - 1]) && fin(lon[i - 1])) {
      step = haversine(lat[i - 1], lon[i - 1], lat[i], lon[i])
      if(step>20+160*dt)jump=true
      ok = true
      run = 0
    } else {
      step = filled ? ((filled[i] + filled[i - 1]) / 2 / 3.6) * dt : 0
      run += dt
      blind = Math.max(blind, run)
    }
    d[i] = d[i - 1] + (step > 0 ? step : 0)
  }
  return { d, ok, blind, jump }
}
