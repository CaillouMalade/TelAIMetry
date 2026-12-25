import type {AimMetadata} from '../../src/core/aim'
import type {Session} from '../../src/core/model'
import {last} from '../../src/core/analysis'
import type {Course} from './courses'
import type {Exclusion,Native} from './sensors'

export type Metadata=Partial<Record<'track'|'layout'|'date'|'time'|'driver'|'car'|'number'|'kind'|'championship'|'tags',string>>
export type SessionData=Session & {metadata?:Metadata;samples?:Record<string,Native>;unsupported?:Exclusion[]}
export type Details=Metadata & {best:number;laps:number;valid:number;course?:Course}
export type Editable='title'|'number'|'track'|'driver'|'car'|'kind'|'tags'
export type Edits=Partial<Record<Editable,string|null>>
export type Entry={id:number;folder?:number|null;name:string;color:string|null;missing:boolean;unreadable?:boolean;details:Details;edits?:Edits|null}
export type Column='name'|'date'|'track'|'driver'|'car'|'number'|'best'|'laps'|'kind'|'championship'|'tags'
export type Sort={key:Column;descending:boolean}

const text=(s?:string)=>s?.replace(/[\u0000-\u001f\u007f-\u009f]+/g,' ').trim().slice(0,120)||undefined
export function csvMetadata(m:AimMetadata):Metadata {
  const get=(re:RegExp)=>Object.entries(m.raw).find(([k])=>re.test(k.trim()))?.[1].join(', ')
  const vehicle=text(m.vehicle||get(/^car$/i))
  const model=text(get(/^(?:(?:car|vehicle)[ _-]?)?model$/i))
  const explicit=text(get(/^(?:car|vehicle|race|competition)[ _-]?(?:#|no\.?|number)$/i))?.replace(/^#\s*/,'')
  return {
    date:text(m.date),time:text(m.time),track:text(m.track),driver:text(m.racer),
    layout:text(get(/^(?:track[ _-]?)?(?:layout|configuration|variant)$/i)),
    number:explicit??(model?vehicle?.match(/^#?\s*(\d{1,3})$/)?.[1]:undefined),
    car:model||vehicle,championship:text(m.championship),
    kind:text(get(/^(?:(?:session|run|event)[ _-]?)?type$/i)),
    tags:text(get(/^(?:tags?|labels?)$/i))
  }
}

// Only read bounded, known text fields of a verified, checksummed frame.
// Ignore free-form notes, device identifiers and the rest of the binary track block.
const tags:Record<string,keyof Metadata>={RCR:'driver',VEH:'car',TRK:'track',CMP:'championship',
  VTY:'kind',TMD:'date',TMT:'time',TAG:'tags',TAGS:'tags'}
export function loggerField(out:Metadata,tag:string,version:number,bytes:Uint8Array) {
  // TRK may be space-padded even when the enclosing logger uses NUL tags.
  const key=tags[tag.trimEnd()]
  if (!key||!bytes.length||bytes.length>512) return
  if (key==='track' ? version!==2||bytes.length!==96 : version>1) return
  const prefix=key==='track'?bytes.subarray(0,32):bytes
  const stop=prefix.indexOf(0)
  const raw=stop<0?prefix:prefix.subarray(0,stop)
  if (!raw.length||raw.some(b=>b<32||b===127)) return
  let value:string|undefined
  try {value=text(new TextDecoder('utf-8',{fatal:true}).decode(raw))}
  catch {value=text(new TextDecoder('windows-1252').decode(raw))}
  if (!value||value==='-'||value==='—') return
  if (key==='date') {
    const match=/^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
    if (!match) return
    const iso=match[3]+'-'+match[1]+'-'+match[2]
    const date=new Date(iso+'T00:00:00Z')
    if (!Number.isFinite(date.getTime())||!date.toISOString().startsWith(iso)) return
    value=iso
  }
  if (key==='time'&&!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value)) return
  if (!out[key]||version===1) out[key]=value
}

export function describe(session:SessionData):Details {
  let best=Infinity,valid=0
  for (const lap of session.laps) if (!lap.invalid) {
    const t=last(lap.time)
    if (Number.isFinite(t)&&t>0) {valid++;best=Math.min(best,t)}
  }
  if (!valid) throw Error('This recording has no valid timed laps.')
  return {...session.metadata,laps:session.laps.length,valid,best}
}
export const stem=(name:string)=>name.replace(/\.[^.]+$/,'')
const collator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'})
const clean=(s:string)=>s.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu,'')
export const filterKeys=['track','date','number','driver','kind','tags'] as const
export type FilterKey=typeof filterKeys[number]
export type Filters=Partial<Record<FilterKey,string>>

export function labels(value?:string) {
  const seen=new Set<string>()
  return (value??'').split(/[,;]/).map(s=>s.trim()).filter(s=>{
    const key=clean(s)
    if (!s||seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// Keep the imported header and file name intact. An explicit empty override
// clears an imported field, whereas an omitted override inherits it.
function imported(d:Details):Details {
  // A logger's Vehicle field often holds just the competition number.
  // Split only a standalone number or an explicitly marked number, never
  // digits embedded in model names. Leave both the source and overrides intact.
  const car=d.car?.trim()??''
  const match=/^(?:#\s*|(?:car|n[°o.]?)\s+)?(\d{1,3})$/i.exec(car)
    ??/(?:^|\s)#\s*(\d{1,3})(?=\s|$)/.exec(car)
  if (!match||d.number&&d.number!==match[1]) return d
  return {...d,number:match[1],car:car.replace(match[0],' ').trim()||undefined}
}
export function sessionFields(e:Entry):Details {
  const d=imported(e.details),a=e.edits
  return {...d,track:a?.track??d.track,driver:a?.driver??d.driver,car:a?.car??d.car,
    number:a?.number??d.number,kind:a?.kind??d.kind,tags:a?.tags??d.tags}
}
export function automaticName(name:string,d:Metadata) {
  const base=d.track||stem(name)
  const run=[d.time||(d.track?d.date:undefined),base,d.kind]
  return run.filter((v,i):v is string=>!!v&&(i===1||!clean(base).includes(clean(v)))).join(' · ')
}
export const displayName=(e:Entry)=>e.edits?.title||automaticName(e.name,sessionFields(e))
export function sessionInfo(e:Entry) {
  const d=sessionFields(e)
  return [d.number?'#'+d.number:'',e.edits?.title?d.time:'',d.driver||d.date].filter(Boolean).join(' · ')
}
export function draftFor(e:Entry):Record<Editable,string> {
  const d=sessionFields(e)
  return {title:e.edits?.title??'',number:d.number??'',car:d.car??'',track:d.track??'',
    driver:d.driver??'',kind:d.kind??'',tags:d.tags??''}
}
export function editsFor(e:Entry,draft:Record<Editable,string>):Edits {
  const result:Edits={},source=imported(e.details)
  if (draft.title.trim()) result.title=draft.title.trim()
  for (const key of ['number','driver','track','kind','car','tags'] as const) {
    let v=draft[key].trim()
    if (key==='tags') v=labels(v).join(', ')
    if (key==='number') v=v.replace(/^#\s*/,'')
    if (v!==(source[key]??'')) result[key]=v
  }
  return result
}
// Race Studio can write dates in French. Date.parse only knows English months.
const months:[RegExp,string][]=[[/^janv/,'Jan'],[/^fev/,'Feb'],[/^mars/,'Mar'],[/^avr/,'Apr'],[/^mai/,'May'],[/^juin/,'Jun'],
  [/^juil/,'Jul'],[/^aout/,'Aug'],[/^sept/,'Sep'],[/^oct/,'Oct'],[/^nov/,'Nov'],[/^dec/,'Dec']]
function english(date:string) {
  const match=/(?:^|\s)(\d{1,2})(?:er)?\s+([a-z]+)\.?\s+(\d{4})$/.exec(clean(date))
  const month=match&&months.find(([name])=>name.test(match[2]))?.[1]
  return month?match[1]+' '+month+' '+match[3]:date
}
function dateValue({date,time}:Metadata) {
  if (!date) return undefined
  // Do not guess the locale for ambiguous numeric export dates.
  const iso=/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(date)
  const parsed=iso||/[a-z]{3}/i.test(date)?Date.parse(english(date).replaceAll('/','-')+' '+(time||'00:00')):NaN
  return Number.isFinite(parsed)?parsed:date+' '+(time||'')
}

// Normalize metadata once per library change, outside the keystroke path.
export function indexEntries(entries:Entry[]) {
  const options=new Map(filterKeys.map(key=>[key,new Set<string>()]))
  const rows=entries.map(entry=>{
    const d=sessionFields(entry),title=displayName(entry),tags=labels(d.tags)
    for (const key of filterKeys) {
      const values=options.get(key)!
      if (key==='tags') tags.forEach(t=>values.add(t))
      else if (d[key]) values.add(d[key])
    }
    const search=clean([title,entry.name,d.number?'#'+d.number:'',d.track,d.driver,d.car,d.date,d.time,d.kind,d.championship,d.tags,d.layout].join(' '))
    return {entry,title,d,tags,search,date:dateValue(d)}
  })
  const choices=new Map(filterKeys.map(key=>{
    const list=[...options.get(key)!].sort((a,b)=>collator.compare(a,b)||a.localeCompare(b))
    return [key,key==='date'?list.reverse():list]
  }))
  return {rows,choices}
}
export type LibraryIndex=ReturnType<typeof indexEntries>
export type LibraryRow=LibraryIndex['rows'][number]
export function matchingRows(index:LibraryIndex,query:string,sort:Sort,filters:Filters={}) {
  const words=clean(query).split(/\s+/).filter(Boolean)
  const keys=filterKeys.filter(k=>filters[k])
  const selected=index.rows.filter(row=>
    keys.every(k=>k==='tags'?row.tags.includes(filters[k]!):row.d[k]===filters[k])&&
    words.every(w=>w.startsWith('#')&&w.length>1?clean(row.d.number??'')===w.slice(1):row.search.includes(w)))
  function value(row:LibraryRow) {
    if (sort.key==='name') return row.title
    if (sort.key==='date') return row.date
    return row.d[sort.key]||undefined
  }
  return selected.sort((a,b)=>{
    const l=value(a),r=value(b)
    if (l==null||r==null) return (l==null?1:0)-(r==null?1:0)||b.entry.id-a.entry.id
    const cmp=typeof l==='number'&&typeof r==='number'?l-r:collator.compare(String(l),String(r))
    return (sort.descending?-cmp:cmp)||b.entry.id-a.entry.id
  })
}
export function entriesFor(entries:Entry[],query:string,sort:Sort,filters:Filters={}) {
  return matchingRows(indexEntries(entries),query,sort,filters).map(row=>row.entry)
}
