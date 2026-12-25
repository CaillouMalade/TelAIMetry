import {useEffect,useState} from 'react'
import {invoke} from '@tauri-apps/api/core'

export function UpdateButton({disabled}:{disabled:boolean}) {
  const [version,setVersion]=useState<string|null>(null)
  const [phase,setPhase]=useState<'ready'|'working'|'failed'>('ready')
  const [downloaded,setDownloaded]=useState(false)
  useEffect(()=>{
    void invoke<string|null>('check_update').then(setVersion).catch(()=>{})
  },[])
  if (!version) return null
  const working=phase==='working'
  async function next() {
    setPhase('working')
    try {
      await invoke(downloaded?'install_update':'download_update')
      setDownloaded(true)
      setPhase('ready')
    } catch { setPhase('failed') }
  }
  return <button disabled={working||downloaded&&disabled} onClick={()=>void next()}
    title={phase==='failed'?(downloaded?'Could not install '+version+'. Retry or download it from Releases.':
      'Update failed. Check your connection, then retry.'):
      downloaded?'Install '+version+' and restart. Save your comparison first.':
      'Download '+version+'. You choose when to restart.'}>
    {working?(downloaded?'Updating…':'Downloading…'):phase==='failed'?'Retry update':
      downloaded?'Restart to update':'Update available'}
  </button>
}
