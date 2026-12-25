import {useCallback,useEffect,useRef,useState} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {listen} from '@tauri-apps/api/event'
import ReaderWorker from './reader.worker?worker&inline'
import {requireMatch} from './courses'
import {cssPoint,type DropPoint} from './pointer'
import type {Edits,Entry} from './catalog'
import {pooled,Recent,type Decoded} from './decoding'
import {assign,initialView,recording,validateView,type Role,type View,type Recording,type FileInfo,type Update} from './analysis'

export type Summary={id:number;name:string}
type Saved={files:FileInfo[];view:View;name:string}
type SourceRef={name:string;movie:boolean;missing:boolean}
type RepairItem=SourceRef & {id:number;slot?:number}
type Repair={items:RepairItem[];retry:()=>Promise<boolean>}
export type Workspace={
  recordings:Recording[];movie?:FileInfo;view:View;saved?:Summary;check:boolean
}
const idsOf=(w:Workspace)=>[...w.recordings.map(r=>r.file.id),...(w.movie?[w.movie.id]:[])]
const message=(e:unknown)=>e instanceof Error?e.message:typeof e==='string'?e:'Could not open these files.'
const release=(ids:string[])=>ids.length?invoke('release',{ids}).catch(()=>{}):Promise.resolve()
const pick=(video=false,single=false,catalog=false)=>invoke<FileInfo[]>('choose_files',{video,single,catalog})

async function decode(file:FileInfo,summary:boolean) {
  const response=await invoke<ArrayBuffer|number[]>('read_recording',{id:file.id})
  const bytes=response instanceof ArrayBuffer?response:new Uint8Array(response).buffer
  const worker=new ReaderWorker()
  try {
    return await new Promise<Decoded>((resolve,reject)=>{
      worker.onmessage=e=>e.data.error?reject(Error(e.data.error)):resolve(e.data.decoded)
      worker.onerror=()=>reject(Error('The recording reader could not start.'))
      worker.postMessage({format:file.format,bytes,summary},[bytes])
    })
  } finally {worker.terminate()}
}

export function useWorkspace() {
  const [state,setState]=useState<Workspace>({recordings:[],view:initialView([]),check:false})
  const live=useRef(state),history=useRef<View[]>([])
  const [busy,setBusy]=useState(''),pending=useRef(false)
  const [error,setError]=useState(''),[sessions,setSessions]=useState<Summary[]>([])
  const [entries,setEntries]=useState<Entry[]>([]),[repair,setRepair]=useState<Repair>()
  // An unread library must never look like an empty one.
  const [status,setStatus]=useState<'loading'|'ready'|'failed'>('loading')
  const [page,setPage]=useState<'sessions'|'analysis'>('sessions')
  const [target,setTarget]=useState<Role>(),[hidden,setHidden]=useState(false)
  const [focus,setFocus]=useState<{role:Role}>()
  const [folders,setFolders]=useState<Summary[]>([]),[folder,setFolder]=useState<number>()
  const [selection,setSelection]=useState<number[]>([])
  const [recent]=useState(()=>new Recent())
  const install=useCallback((next:Workspace)=>{live.current=next;setState(next)},[])
  const snapshot=useCallback(()=>{
    history.current.push(live.current.view)
    if (history.current.length>40) history.current.shift()
  },[])
  const update=useCallback<Update>((patch,remember=true)=>{
    if (remember) snapshot()
    install({...live.current,view:{...live.current.view,...patch}})
  },[install,snapshot])
  const undo=useCallback(()=>{
    const prev=history.current.pop()
    if (prev) install({...live.current,view:prev})
  },[install])
  const refresh=useCallback(async()=>{
    try {
      const [list,names]=await Promise.all([invoke<Entry[]>('recordings'),invoke<Summary[]>('folders')])
      setFolders(names)
      setEntries(list)
      setStatus('ready')
      return list
    } catch (e) {
      // Keep showing the last good list if a later refresh fails.
      setStatus(s=>s==='ready'?s:'failed')
      throw e
    }
  },[])
  const savedList=useCallback(async()=>setSessions(await invoke<Summary[]>('sessions')),[])
  const dismiss=useCallback(()=>{setError('');setRepair(undefined)},[])
  const reload=useCallback(()=>{
    dismiss()
    setStatus(s=>s==='failed'?'loading':s)
    void Promise.all([refresh(),savedList()]).catch(e=>setError(message(e)))
  },[dismiss,refresh,savedList])
  const analysis=useCallback((role?:Role)=>{
    if (!live.current.recordings.length) return
    dismiss()
    setTarget(undefined)
    setPage('analysis')
    if (role!==undefined) {
      setHidden(false)
      const folds=[...live.current.view.folds] as View['folds']
      if (folds[role]) {folds[role]=false;update({folds},false)}
      setFocus({role})
    }
  },[dismiss,update])
  const library=useCallback((role?:Role)=>{
    document.querySelector('video')?.pause()
    dismiss()
    setTarget(role)
    setPage('sessions')
    if (role!==undefined) {setFolder(undefined);setSelection([])}
    void refresh().catch(e=>setError(message(e)))
  },[dismiss,refresh])

  // Only one operation can mutate the workspace. Every failure keeps the
  // previous capabilities, selection and comparison history intact.
  const run=useCallback(async(task:()=>Promise<boolean>)=>{
    if (pending.current) return false
    pending.current=true
    setBusy('Opening local files…')
    try {return await task()}
    catch (e) {setError(message(e));return false}
    finally {pending.current=false;setBusy('')}
  },[])
  const save=useCallback(async(name:string,copy=false)=>run(async()=>{
    const current=live.current
    setBusy('Saving comparison…')
    const id=await invoke<number>('save_session',{name,id:copy?null:current.saved?.id??null,
      ids:idsOf(current),view:current.view})
    install({...live.current,saved:{name:name.trim(),id}})
    dismiss()
    await savedList()
    return true
  }),[install,run,savedList,dismiss])

  const edit=useCallback((id:number,edits:Edits)=>run(async()=>{
    setBusy('Saving session details…')
    await invoke('edit_recording',{id,edits})
    setEntries(list=>list.map(e=>e.id===id?{...e,edits}:e))
    const w=live.current
    if (w.recordings.some(r=>r.entry?.id===id)) {
      const recordings=w.recordings.map(r=>r.entry?.id===id?{...r,entry:{...r.entry,edits}}:r)
      install({...w,recordings})
    }
    dismiss()
    return true
  }),[install,dismiss,run])

  const saveFolder=useCallback((name:string,id?:number)=>run(async()=>{
    setBusy('Saving folder…')
    await invoke('save_folder',{name,id:id??null})
    setFolders(await invoke<Summary[]>('folders'))
    dismiss()
    return true
  }),[dismiss,run])
  const fileIn=useCallback((ids:number[],folder:number)=>run(async()=>{
    setBusy('Organizing sessions…')
    await invoke('file_recordings',{ids,folder})
    setEntries(list=>list.map(e=>ids.includes(e.id)?{...e,folder:folder||null}:e))
    dismiss()
    return true
  }),[dismiss,run])
  const color=useCallback(async(id:number,value:string)=>{
    try {
      await invoke('set_recording_color',{id,color:value})
      setEntries(list=>list.map(e=>e.id===id?{...e,color:value}:e))
      const w=live.current,source=w.recordings.findIndex(r=>r.entry?.id===id)
      if (source<0) return
      const recordings=w.recordings.slice()
      const rec=recordings[source]
      recordings[source]={...rec,entry:{...rec.entry!,color:value}}
      const primary=w.view.picks.findIndex(p=>p.source===source)
      const picks=w.view.picks.map((p,i)=>i===primary?{...p,color:value}:p)
      install({...w,recordings,view:{...w.view,picks}})
    } catch(e){setError(message(e))}
  },[install])

  const load=useCallback(async(files:FileInfo[],opts:{role?:Role;saved?:Saved&{id:number};check?:boolean;catalog?:boolean;alone?:boolean;folder?:number}={})=>{
    if (!files.length) return false
    const {role,saved,check=false,catalog=false}=opts
    try {
      const telemetry=files.filter(f=>!f.movie),video=files.find(f=>f.movie)
      if ((catalog||role!==undefined)&&video) throw Error('Choose an XRK, XRZ or CSV recording here. Add video from Onboard.')
      if (!catalog&&telemetry.length>2) throw Error('Open at most two recordings in Analysis.')
      if (!catalog&&role!==undefined&&telemetry.length>1)
        throw Error('Choose one recording for this role. Open both from All sessions to replace the pair.')
      // The host has just hashed each file. A known digest maps to a stable
      // library ID, so the same content can reuse its decoded samples.
      const known=catalog||!telemetry.length?[]:
        await invoke<(number|null)[]>('known_recordings',{tokens:telemetry.map(f=>f.id)})
      const keyFor=(id:number,file:FileInfo)=>id+'|'+file.format
      // Two workers at most. Each one holds a whole file while it decodes.
      const decoded=await pooled(telemetry,2,async(file,i)=>{
        const id=known[i]??null
        const hit=id===null?undefined:recent.get(keyFor(id,file))
        if (hit) return hit
        setBusy('Reading recording '+(i+1)+' of '+telemetry.length+'…')
        return decode(file,catalog)
      })
      const items=telemetry.map((file,i)=>({id:file.id,details:decoded[i].details}))
      const incoming:Recording[]=catalog?[]:telemetry.map((file,i)=>recording(file,decoded[i].session!))
      const current=live.current
      const previous=opts.alone?{...current,recordings:[],view:initialView([]),movie:undefined}:current
      if (saved) validateView(incoming,saved.view)
      if (incoming.length&&(incoming.length===2||previous.recordings.length)) {
        if (known.some(id=>id!==null)) {
          const prior=await refresh()
          for (const [i,r] of incoming.entries()) r.entry=prior.find(e=>e.id===known[i])
        }
        // Check the prospective pair *before* changing library paths, selections
        // or the running comparison. Restores replace the entire workspace.
        requireMatch(saved?incoming:assign(previous,incoming,role,video).recordings)
      }
      if (items.length) {
        const other=role===undefined?null:previous.view.panels[1-role]
        const reserved=other===null?null:previous.recordings[other]?.entry?.id
        const ids=await invoke<number[]>('index_recordings',{items,pair:!catalog,reserved,folder:opts.folder??null})
        const list=await refresh()
        if (catalog) {
          setSelection(current=>current.length?current:[...new Set(ids)].slice(0,role===undefined?2:1))
          dismiss()
          return true
        }
        for (const [i,r] of incoming.entries()) {
          recent.put(keyFor(ids[i],r.file),decoded[i])
          r.entry=list.find(e=>e.id===ids[i])
          if (!r.entry) throw Error('Could not retrieve this recording from the library.')
        }
      }
      const next=saved?{recordings:incoming,view:saved.view,movie:video}:assign(previous,incoming,role,video)
      if (next!==previous) {
        const summary=saved?{name:saved.name,id:saved.id}:!incoming.length?previous.saved:undefined
        const workspace={...next,saved:summary,check}
        history.current=[]
        install(workspace)
        await release(idsOf(current).filter(id=>!idsOf(workspace).includes(id)))
      }
      analysis(role)
      return true
    } finally {
      // Also release duplicate opens, library-only imports and failed decodes.
      const kept=idsOf(live.current)
      await release(files.map(f=>f.id).filter(id=>!kept.includes(id)))
    }
  },[analysis,dismiss,install,recent,refresh])

  const chooseFiles=useCallback((video=false,role?:Role)=>run(async()=>{
    const files=await pick(video,role!==undefined)
    if (!files.length) return false
    dismiss()
    return load(files,{role})
  }),[load,run,dismiss])
  const importSessions=useCallback(()=>run(async()=>{
    const files=await pick(false,false,true)
    if (!files.length) return false
    dismiss()
    return load(files,{catalog:true,role:target,folder})
  }),[run,load,dismiss,target,folder])

  const openEntries=useCallback((ids:number[],role?:Role,alone=false)=>run(async function open():Promise<boolean>{
    dismiss()
    let files:FileInfo[]
    try {files=await invoke<FileInfo[]>('open_recordings',{ids})}
    catch(e) {
      const list=await refresh()
      const items=list.filter(f=>ids.includes(f.id)).map(f=>({...f,movie:false}))
      setRepair({items,retry:open})
      throw e
    }
    return load(files,{role,alone})
  }),[load,run,refresh,dismiss])
  const restore=useCallback((id:number)=>run(async function reopen():Promise<boolean>{
    dismiss()
    let saved:Saved
    try {saved=await invoke<Saved>('restore_session',{id})}
    catch(e){
      const refs=await invoke<SourceRef[]>('comparison_files',{id})
      setRepair({items:refs.map((file,slot)=>({...file,id,slot})),retry:reopen})
      throw e
    }
    return load(saved.files,{saved:{...saved,id}})
  }),[load,run,dismiss])
  const locate=useCallback((item:RepairItem)=>run(async()=>{
    if (!repair) return false
    const candidates=await pick(item.movie,true)
    if (!candidates.length) return false
    try {
      await invoke('relink',{id:item.id,slot:item.slot??null,token:candidates[0].id})
    } finally {await release(candidates.map(f=>f.id))}
    await refresh()
    return repair.retry()
  }),[run,repair,refresh])

  // Keep one native subscription for the window, including while users move
  // between folders. A drop must never be consumed with a stale destination.
  // The first-run page promises that dropped files open for comparison.
  const first=status==='ready'&&!entries.length&&folder===undefined
  const dropContext=useRef({page,target,folder,first})
  dropContext.current={page,target,folder,first}
  useEffect(()=>{
    let hover:HTMLElement|undefined
    const hit=(p:DropPoint)=>document.elementFromPoint(...cssPoint(p,devicePixelRatio))?.closest<HTMLElement>('[data-folder],[data-role],[data-drop]')
    const clear=()=>{hover?.classList.remove('drop');hover=undefined}
    const listeners=[
      listen<DropPoint|null>('drop-position',e=>{
        clear()
        if (e.payload) hover=hit(e.payload)??undefined
        hover?.classList.add('drop')
      }),
      listen<[FileInfo[],DropPoint]>('files-opened',e=>{
        clear()
        const {page,target,folder,first}=dropContext.current
        const [files,point]=e.payload
        if (pending.current) {void release(files.map(f=>f.id));return}
        dismiss()
        const dest=hit(point)?.dataset
        const role=dest?.role===undefined?target:Number(dest.role) as Role
        const into=dest?.folder!==undefined?Number(dest.folder):page==='sessions'&&dest?.role===undefined?folder:undefined
        const catalog=into!==undefined||page==='sessions'&&role===undefined&&!files.some(f=>f.movie)&&!(first&&files.length<=2)
        void run(()=>load(files,{role,catalog,folder:into}))
      }),
      listen<string>('files-error',e=>{clear();dismiss();setError(e.payload)})
    ]
    return ()=>{clear();for (const l of listeners) void l.then(off=>off())}
  },[load,run,dismiss])

  useEffect(()=>{
    reload()
    void invoke<[boolean,FileInfo[]]>('startup').then(async([check,files])=>{
      const ok=files.length&&await run(()=>load(files,{check}))
      if (!ok&&check) await invoke('smoke_complete',{passed:false})
    }).catch(e=>{
      setError(message(e))
      void invoke('smoke_complete',{passed:false})
    })
  },[load,reload,run])

  return {state,update,snapshot,undo,canUndo:history.current.length>0,save,restore,chooseFiles,
    busy,error,setError,sessions,entries,status,reload,importSessions,edit,color,openEntries,repair,locate,dismiss,
    folders,folder,setFolder,saveFolder,fileIn,page,analysis,library,target,hidden,setHidden,focus,selection,setSelection}
}
export type Controller=ReturnType<typeof useWorkspace>
