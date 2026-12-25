import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {ArrowDown,ArrowLeftRight,ArrowRight,ArrowUp,ChartNoAxesCombined,Check,ChevronRight,
  FileClock,FolderOpen,FolderSearch,Import,Library,Pencil,Plus,Save,Search,X} from 'lucide-react'
import {stamp} from '../../src/core/analysis'
import {displayName,filterKeys,indexEntries,matchingRows,sessionInfo,stem,
  type Column,type Entry,type FilterKey,type Filters,type LibraryRow,type Sort} from './catalog'
import {dragSession,Folders,MoveTo} from './Folders'
import {relevance} from './courses'
import {SessionEditor} from './SessionEditor'
import {roleName,sessionColor,type Role} from './analysis'
import type {Controller} from './workspace'

const columns:[Column,string][]=[
  ['name','Session'],['tags','Tags'],['date','Date / time'],['track','Track'],['driver','Driver'],['number','Car #'],['car','Vehicle model'],
  ['best','Best lap'],['laps','Laps'],['kind','Type'],['championship','Championship']
]
const roles=[0,1] as const

function Swatch({entry,controller}:{entry:Entry;controller:Controller}) {
  return <input type="color" className="swatch session-color" value={sessionColor(entry)}
    aria-label={'Session colour for '+displayName(entry)} title="Set session colour"
    onClick={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
    onChange={e=>void controller.color(entry.id,e.target.value)}/>
}
function Sidebar({controller:c,reset,select}:{controller:Controller;reset:()=>void;select:(id:number)=>void}) {
  const {state:{recordings,view,saved},sessions,entries,busy,target}=c
  return <aside className="library-nav">
    <h2>Library</h2>
    <button className="all-sessions" aria-current={c.folder===undefined?'page':undefined} onClick={reset}>
      <Library/> All sessions<span className="grow"/><b>{c.status==='ready'?entries.length.toLocaleString():'—'}</b>
    </button>
    <Folders c={c} select={select}/>
    <h2>Open sessions</h2>
    {roles.map(role=>{
      const source=view.panels[role],entry=source===null?undefined:recordings[source]?.entry
      const label=roleName(role)
      return entry?<div className="open-entry" data-role={role} key={role}>
        <Swatch entry={entry} controller={c}/>
        <button title={[displayName(entry),sessionInfo(entry),entry.name].filter(Boolean).join('\n')}
          onClick={()=>c.analysis(role)} aria-label={'Show '+label+' in analysis'}>
          <span><small>{label}</small><b>{displayName(entry)}</b>
            {sessionInfo(entry)&&<small>{sessionInfo(entry)}</small>}
            <small>{entry.details.valid?entry.details.valid+' valid laps · '+stamp(entry.details.best):'Details unreadable'}</small></span>
          <ChevronRight/>
        </button>
      </div>:<button key={role} data-role={role} className={'vacant'+(target===role?' selected':'')} onClick={()=>c.library(role)}>
        <Plus/>Choose {role?'reference':'my laps'}
      </button>
    })}
    <h2>Saved comparisons</h2>
    <div className="comparison-list">
      {!sessions.length&&<small>Save a comparison in Analysis to keep its layout and video sync.</small>}
      {sessions.map(s=><button key={s.id} disabled={!!busy} title={s.name} className={saved?.id===s.id?'current':''}
        onClick={()=>void c.restore(s.id)}><FileClock/><span>{s.name}</span><ChevronRight/></button>)}
    </div>
    <div className="nav-bottom"><span className="offline">Local library</span></div>
  </aside>
}

const filterNames:Record<FilterKey,string>={
  track:'Track',date:'Date',number:'Car number',driver:'Driver',kind:'Type',tags:'Tag'
}
const rowHeight=28
const overscan=12

export function Sessions({controller:c,toolbar}:{controller:Controller;toolbar:HTMLDivElement|null}) {
  const {entries,busy,selection:ids,setSelection,openEntries,target,state:{view,recordings}}=c
  const [query,setQuery]=useState(''),[sort,setSort]=useState<Sort>({key:'date',descending:true})
  const [filters,setFilters]=useState<Filters>({})
  const [editing,setEditing]=useState<Entry>()
  const [offset,setOffset]=useState(0),[height,setHeight]=useState(window.innerHeight)
  const suppress=useRef(false)
  const table=useRef<HTMLDivElement>(null),scroll=useRef(0)
  const scope=useMemo(()=>c.folder===undefined?entries:entries.filter(e=>(e.folder??0)===c.folder),[entries,c.folder])
  const index=useMemo(()=>indexEntries(scope),[scope])
  const other=target===undefined?null:view.panels[1-target]
  const anchor=other===null?undefined:recordings[other]?.entry
  const [matching,setMatching]=useState(true)
  const ranks=useMemo(()=>anchor?new Map(entries.map(e=>[e.id,relevance(anchor,e)])):undefined,[anchor,entries])
  const rows=useMemo(()=>{
    const result=matchingRows(index,query,sort,filters)
    if (!ranks) return result
    const rank=(r:LibraryRow)=>ranks.get(r.entry.id)??0
    return result.filter(r=>r.entry.id!==anchor?.id&&(!matching||rank(r)>0)).sort((a,b)=>rank(b)-rank(a))
  },[index,query,sort,filters,ranks,matching,anchor])
  const active=filterKeys.filter(k=>filters[k]).length
  useLayoutEffect(()=>{
    const el=table.current
    if (!el) {setEditing(undefined);return}
    if (target!==undefined) {setMatching(true);clear()}
    el.scrollTop=scroll.current
    const ro=new ResizeObserver(()=>setHeight(el.clientHeight))
    ro.observe(el)
    return ()=>ro.disconnect()
  },[c.page,target])
  if (c.page!=='sessions') return null

  // Retain native table scrolling while mounting only nearby rows and inputs.
  const limit=Math.ceil(height/rowHeight)+2*overscan
  const first=Math.max(0,Math.min(offset-overscan,rows.length-limit))
  const end=Math.min(rows.length,first+limit)
  const selected=ids.map(id=>entries.find(e=>e.id===id)).filter((e):e is Entry=>!!e)
  const preferred:Role=target??(view.panels[0]===null?0:1)
  const activeRole=(entry:Entry)=>{
    const i=recordings.findIndex(r=>r.entry?.id===entry.id)
    return i<0?-1:view.panels.indexOf(i)
  }
  const choose=(id:number,toggle:boolean)=>{
    setSelection(!toggle||target!==undefined?[id]:ids.includes(id)?ids.filter(i=>i!==id):ids.length<2?[...ids,id]:[ids[0],id])
  }
  function edit(entry:Entry) {
    c.dismiss()
    setEditing(entry)
  }
  function open(entry:Entry) {
    const existing=activeRole(entry)
    if (existing>=0) c.analysis(existing as Role)
    else void openEntries([entry.id],preferred)
  }
  function top() {
    scroll.current=0
    setOffset(0)
    table.current?.scrollTo({top:0})
  }
  function clear() {
    setQuery('')
    setFilters({})
    top()
  }
  function order(key:Column) {
    setSort({key,descending:key===sort.key?!sort.descending:key==='date'})
    top()
  }
  function field({entry,title,d,tags}:LibraryRow,key:Column) {
    const role=activeRole(entry)
    switch(key) {
      case 'name':return <div className="entry-title">
        <div><b title={title+'\n'+entry.name}>{title}</b></div>
        {entry.unreadable?<span className="missing" title="Some saved details could not be read. Import the same file again to restore its laps. Your own edits are kept.">Unreadable</span>:entry.missing?<span className="missing">Missing</span>:role>=0&&<span>{role?'Ref':'My'}</span>}
        <button className="row-edit" title="Edit session" aria-label={'Edit '+title} disabled={!!busy}
          onDoubleClick={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();edit(entry)}}><Pencil/></button>
      </div>
      case 'date':return <div className="file-time" title={[d.date,d.time].filter(Boolean).join(' ')}>{d.date||'—'} <small>{d.time||'—'}</small></div>
      case 'track':return <span title={[d.track,d.layout].filter(Boolean).join(' · ')}>{d.track||'—'}</span>
      case 'number':return d.number?<b title={d.number}>#{d.number}</b>:'—'
      case 'best':return <b>{d.valid?stamp(d.best):'—'}</b>
      case 'laps':return !d.laps?'—':<span title={d.valid+' valid laps out of '+d.laps+' records'}>{d.valid}<small> / {d.laps}</small></span>
      case 'tags':return tags.length?<span title={tags.join(', ')}>{tags.join(', ')}</span>:'—'
      default:return <span title={d[key]||undefined}>{d[key]||'—'}</span>
    }
  }
  function spacer(n:number) {
    return n>0?<tr className="spacer" aria-hidden="true"><td colSpan={columns.length+2} style={{height:n*rowHeight}}/></tr>:null
  }
  return <main className="sessions-page">
    <Sidebar controller={c} reset={()=>{clear();c.setFolder(undefined);setSelection([]);c.library()}}
      select={id=>{clear();c.setFolder(id)}}/>
    <section className="session-library">
      {toolbar&&createPortal(<div className="library-header">
        <h1>{c.folder===undefined?'All sessions':c.folders.find(f=>f.id===c.folder)?.name||'Unfiled'}</h1>
        <span className="count" aria-live="polite">{c.status!=='ready'?'':<>{active||query||anchor||c.folder!==undefined?rows.length.toLocaleString()+' of ':''}{entries.length.toLocaleString()}</>}</span>
        <span className="grow"/>
        <label className="search"><Search/><input type="search" placeholder="Search sessions, #, tags…" aria-label="Search sessions"
          value={query} onChange={e=>{setQuery(e.target.value);top()}}/></label>
        <button className="primary" onClick={()=>void c.importSessions()} disabled={!!busy}><Import/>Import Sessions</button>
      </div>,toolbar)}
      {entries.length>0&&<div className="session-filters" role="group" aria-label="Session filters">
        {filterKeys.map(key=>{
          const name=filterNames[key],current=filters[key]??'',choices=index.choices.get(key)!
          return <label key={key} className={current?'applied':''}>
            <select aria-label={'Filter by '+name.toLowerCase()} value={current} title={current||'All'}
              onChange={e=>{setFilters({...filters,[key]:e.target.value});top()}}>
              <option value="">{name}</option>
              {current&&!choices.includes(current)&&<option>{current}</option>}
              {choices.map(v=><option key={v} value={v}>{key==='number'?'#'+v:v}</option>)}
            </select>
          </label>
        })}
        <button disabled={!active&&!query} onClick={clear}>Clear all{active>0&&' ('+active+')'}</button>
      </div>}
      {target!==undefined&&<div className="role-prompt">Choose a session for <b>{roleName(target)}</b>
        {anchor&&<label><input type="checkbox" checked={matching} onChange={e=>{setMatching(e.target.checked);top()}}/>
          Same track &amp; layout · {[anchor.details.track,anchor.details.layout].filter(Boolean).join(' · ')||'GPS match'}</label>}
        {anchor&&<small>Checked again on open</small>}
        <span className="grow"/><button onClick={()=>recordings.length?c.analysis():c.library()}>Cancel</button></div>}
      <div className="table-scroll" ref={table} onScroll={e=>{
        scroll.current=e.currentTarget.scrollTop
        setOffset(Math.floor(scroll.current/rowHeight))
      }}>
        <table className="sessions-table" aria-label="Recording library" aria-rowcount={rows.length+1}>
          <colgroup><col className="col-check"/><col className="col-color"/>
            {columns.map(([key])=><col className={'col-'+key} key={key}/>)}</colgroup>
          <thead><tr><th aria-label="Select"/><th aria-label="Colour"/>
            {columns.map(([key,label])=><th key={key} scope="col" aria-sort={sort.key===key?sort.descending?'descending':'ascending':'none'}>
              <button onClick={()=>order(key)} title={key==='laps'?'Valid laps / all lap records':label}>
                {label}{sort.key===key&&(sort.descending?<ArrowDown/>:<ArrowUp/>)}
              </button></th>)}
          </tr></thead>
          <tbody>{spacer(first)}{rows.slice(first,end).map((row,i)=>{
            const {entry,title}=row
            const checked=ids.includes(entry.id)
            return <tr key={entry.id} className={checked?'selected':''} aria-selected={checked} style={{'--session':sessionColor(entry)} as React.CSSProperties} aria-rowindex={first+i+2}
              onPointerDown={e=>dragSession(e,c,entry.id,suppress)}
              onClick={e=>{if (!suppress.current) choose(entry.id,e.ctrlKey||e.metaKey||e.shiftKey)}}
              onDoubleClick={()=>open(entry)} tabIndex={0} onKeyDown={e=>{
                if (e.target!==e.currentTarget) return
                if (e.key==='Enter') open(entry)
                if (e.key===' ') {e.preventDefault();choose(entry.id,true)}
              }}>
              <td><input type="checkbox" aria-label={'Select '+title} checked={checked}
                onClick={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()} onChange={()=>choose(entry.id,true)}/></td>
              <td><Swatch entry={entry} controller={c}/></td>
              {columns.map(([key])=><td key={key} className={'cell-'+key}>{field(row,key)}</td>)}
            </tr>
          })}{spacer(rows.length-end)}</tbody>
        </table>
        {!rows.length&&<section className="library-empty" data-drop={c.status==='ready'&&!query&&!active?'':undefined}>
          {c.status==='loading'?<p className="library-loading" role="status">Reading your library…</p>:
          c.status==='failed'?<><h2>Your library could not be read</h2>
            <p>Your recordings are untouched. Close any other Telaimetry window, then try again.</p>
            <button onClick={c.reload} disabled={!!busy}>Try again</button></>:
          !scope.length&&c.folder!==undefined?<><FolderOpen/><h2>Empty folder</h2>
            <p>Drop telemetry files here, or drag sessions from All sessions onto the folder.</p></>:
          entries.length?<><Search/><h2>No matching sessions</h2>
            {anchor&&matching?<button onClick={()=>{setMatching(false);clear()}}>Show all · check layout on open</button>:
              <button onClick={clear}>Clear search and filters</button>}</>:<>
            <div className="file-icon"><FolderOpen/></div>
            <h2>Open your first recording</h2>
            <p>Drop one or two local files here to compare laps. Import Sessions adds recordings to this library.</p>
            <button className="primary" onClick={()=>void c.chooseFiles(false,target)} disabled={!!busy}><FolderOpen/>Open telemetry…</button>
            <small>XRK · XRZ · Race Studio CSV</small>
          </>}
        </section>}
      </div>
      <div className="library-actions">
        <MoveTo c={c}/>
        {selected.length===2?<>
          <div className="assignment"><b>My laps</b><span>{displayName(selected[0])}</span></div>
          <button title="Swap roles" onClick={()=>setSelection([ids[1],ids[0]])}><ArrowLeftRight/></button>
          <div className="assignment"><b>Reference</b><span>{displayName(selected[1])}</span></div>
          <span className="grow"/>
          <button className="primary" disabled={!!busy} onClick={()=>void openEntries(ids)}><ChartNoAxesCombined/>Open both</button>
        </>:<>
          {selected[0]?<div className="selected-summary"><b title={selected[0].name}>{displayName(selected[0])}</b>
            <small>{selected[0].details.valid?selected[0].details.valid+' valid laps · Best '+stamp(selected[0].details.best):'Details unreadable'}</small></div>:
            <small>Select a session or check two to compare.</small>}
          <span className="grow"/>
          {selected[0]&&<button disabled={!!busy} onClick={()=>edit(selected[0])}><Pencil/>Edit</button>}
          {selected[0]&&recordings.length>0&&target===undefined&&<button disabled={!!busy}
            title="Start a separate analysis with this recording" onClick={()=>void openEntries(ids,0,true)}>Open alone</button>}
          {roles.map(role=>{
            const current=selected.length?activeRole(selected[0]):-1
            const present=current===role
            const other=current>=0&&!present
            return <button key={role} disabled={!!busy||!selected.length||other}
              title={other?'Already open in '+roleName(current):undefined}
              className={role===preferred&&!other?'primary':''}
              onClick={()=>present?c.analysis(role):void openEntries(ids,role)}>
              {present?<Check/>:<ArrowRight/>}{present?'Show ':'Open as '}{roleName(role)}
            </button>
          })}
        </>}
      </div>
    </section>
    {editing&&<SessionEditor controller={c} entry={editing} close={()=>{c.dismiss();setEditing(undefined)}}/>}
  </main>
}

export function SaveComparison({controller:c,close}:{controller:Controller;close:()=>void}) {
  const {recordings,saved}=c.state
  const [name,setName]=useState(saved?.name??recordings.map(r=>r.entry?displayName(r.entry):stem(r.file.name)).join(' vs ').slice(0,64))
  const input=useRef<HTMLInputElement>(null)
  useEffect(()=>input.current?.select(),[])
  async function write(copy=false) {
    if (await c.save(name,copy)) close()
  }
  return <form className="save-comparison" onSubmit={e=>{e.preventDefault();void write()}}
    onKeyDown={e=>{if (e.key==='Escape') close()}}>
    <label>Comparison name<input ref={input} maxLength={64} value={name} onChange={e=>setName(e.target.value)}/></label>
    <button className="primary" disabled={!name.trim()||!!c.busy}><Save/>Save</button>
    {saved&&<button type="button" disabled={!name.trim()||!!c.busy} onClick={()=>void write(true)}>Save as new</button>}
    <button type="button" title="Cancel save" onClick={close}><X/></button>
  </form>
}

export function Notice({controller:c}:{controller:Controller}) {
  const items=c.repair?.items
  const missing=items?.some(f=>f.missing)
  return <div role="alert" className="notice">
    <span>{c.error}</span>
    {items?.filter(f=>!missing||f.missing).map((item,i)=><button key={i} title={item.name}
      onClick={()=>void c.locate(item)} disabled={!!c.busy}><FolderSearch/>Locate {item.name}</button>)}
    <span className="grow"/><button title="Dismiss" onClick={c.dismiss}><X/></button>
  </div>
}
