import {useEffect,useRef,useState} from 'react'
import {Save,X} from 'lucide-react'
import {automaticName,draftFor,editsFor,type Editable,type Entry} from './catalog'
import type {Controller} from './workspace'

export function SessionEditor({controller:c,entry,close}:{controller:Controller;entry:Entry;close:()=>void}) {
  const ref=useRef<HTMLDialogElement>(null)
  const [draft,setDraft]=useState(()=>draftFor(entry))
  useEffect(()=>{
    const dialog=ref.current!
    dialog.showModal()
    dialog.querySelector('input')?.select()
    return ()=>dialog.close()
  },[])
  function field(key:Editable,label:string,placeholder='',limit=120) {
    return <label className={'edit-'+key}>{label}
      <input name={key} type="text" autoComplete="off" maxLength={limit} value={draft[key]}
        placeholder={placeholder} onChange={e=>setDraft({...draft,[key]:e.target.value})}/>
    </label>
  }
  async function save() {
    if (await c.edit(entry.id,editsFor(entry,draft))) close()
  }
  return <dialog ref={ref} className="session-editor" aria-labelledby="edit-heading"
    onCancel={e=>{e.preventDefault();if (!c.busy) close()}}>
    <form onSubmit={e=>{e.preventDefault();void save()}} onKeyDown={e=>{
      if ((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s') {e.preventDefault();void save()}
    }}>
      <div className="editor-heading"><h2 id="edit-heading">Edit session</h2><span className="grow"/>
        <button type="button" disabled={!!c.busy} title="Close editor" onClick={close}><X/></button>
      </div>
      <p className="editor-source" title={entry.name}>{entry.name}</p>
      <div className="editor-fields">
        {field('title','Display name',automaticName(entry.name,{...draft,time:entry.details.time}))}
        {field('number','Car number','e.g. 09',24)}
        {field('car','Vehicle model','e.g. Touring GT')}
        {field('driver','Driver')}
        {field('track','Track')}
        {field('kind','Run type')}
        {field('tags','Tags','Separate tags with commas',512)}
      </div>
      <small>Leave the display name blank for automatic naming. Changes stay in this library and leave the original file untouched.</small>
      {c.error&&<p role="alert">{c.error}</p>}
      <div className="editor-actions">
        <button type="button" disabled={!!c.busy} onClick={()=>setDraft(draftFor({...entry,edits:null}))}>Use imported details</button>
        <span className="grow"/>
        <button type="button" disabled={!!c.busy} onClick={close}>Cancel</button>
        <button className="primary" disabled={!!c.busy}><Save/>Save changes</button>
      </div>
    </form>
  </dialog>
}
