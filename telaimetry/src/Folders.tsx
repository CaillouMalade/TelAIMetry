import {useMemo,useState,type PointerEvent} from 'react'
import {Check,Folder,FolderOpen,FolderPlus,Pencil,X} from 'lucide-react'
import {drag} from './pointer'
import type {Controller,Summary} from './workspace'

export function Folders({c,select}:{c:Controller;select:(id:number)=>void}) {
  const [draft,setDraft]=useState<Summary>()
  const counts=useMemo(()=>{
    const result=new Map<number,number>()
    for (const e of c.entries) {
      const id=e.folder??0
      result.set(id,(result.get(id)??0)+1)
    }
    return result
  },[c.entries])
  return <>
    <h2 className="folder-title">Folders<span className="grow"/>
      <button aria-label="New folder" title="New folder" disabled={!!c.busy} onClick={()=>setDraft({id:0,name:''})}><FolderPlus/></button>
    </h2>
    {draft&&<form className="new-folder" onSubmit={async e=>{
      e.preventDefault()
      if (await c.saveFolder(draft.name,draft.id||undefined)) setDraft(undefined)
    }}>
      <input autoFocus required maxLength={64} aria-label="Folder name" placeholder="Folder name" value={draft.name}
        onChange={e=>setDraft({...draft,name:e.target.value})} onKeyDown={e=>{if(e.key==='Escape') setDraft(undefined)}}/>
      <button aria-label="Save folder" disabled={!!c.busy||!draft.name.trim()}><Check/></button>
      <button type="button" aria-label="Cancel folder" onClick={()=>setDraft(undefined)}><X/></button>
    </form>}
    <div className="folders">
      {[{id:0,name:'Unfiled'},...c.folders].map(f=>{
        const active=c.folder===f.id
        return <div key={f.id} data-folder={f.id} className={'folder'+(active?' current':'')}>
          <button onClick={()=>select(f.id)} aria-label={'Show '+f.name} aria-current={active?'page':undefined}
            title={f.name+' · Drop sessions or telemetry files here'}>
            {active?<FolderOpen/>:<Folder/>}<span>{f.name}</span><small>{counts.get(f.id)??0}</small>
          </button>
          {!!f.id&&<button aria-label={'Rename '+f.name} className="folder-edit" onClick={()=>setDraft(f)}><Pencil/></button>}
        </div>
      })}
    </div>
  </>
}

export function MoveTo({c}:{c:Controller}) {
  if (!c.selection.length||!c.folders.length) return null
  return <select aria-label="Move to folder" value="" disabled={!!c.busy}
    onChange={e=>void c.fileIn(c.selection,Number(e.target.value))}>
    <option value="" disabled>Move to…</option>
    <option value="0">Unfiled</option>
    {c.folders.map(f=><option key={f.id} value={f.id}>{f.name}</option>)}
  </select>
}

export function dragSession(e:PointerEvent<HTMLTableRowElement>,c:Controller,id:number,suppress:{current:boolean}) {
  suppress.current=false
  if (c.busy||(e.target as Element).closest('button,input,select')) return
  const row=e.currentTarget
  let folder:HTMLElement|null=null
  const clear=()=>{folder?.classList.remove('drop');row.classList.remove('moving')}
  drag(e,(m,end)=>{
    if (Math.hypot(m.clientX-e.clientX,m.clientY-e.clientY)>5) suppress.current=true
    if (!suppress.current) return
    clear()
    folder=document.elementFromPoint(m.clientX,m.clientY)?.closest<HTMLElement>('[data-folder]')??null
    if (!end) {
      row.classList.add('moving')
      folder?.classList.add('drop')
    } else if (folder) {
      void c.fileIn(c.selection.includes(id)?c.selection:[id],Number(folder.dataset.folder))
    }
  },clear)
}
