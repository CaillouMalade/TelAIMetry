import {useEffect,useState} from 'react'
import {invoke} from '@tauri-apps/api/core'

export function UpdateButton({disabled}:{disabled:boolean}) {
  const [version,setVersion]=useState<string|null>(null)
  const [phase,setPhase]=useState<'ready'|'installing'|'failed'>('ready')
  useEffect(()=>{
    void invoke<string|null>('check_update').then(setVersion).catch(()=>{})
  },[])
  if (!version) return null
  const running=phase==='installing'
  async function install() {
    setPhase('installing')
    try { await invoke('install_update') }
    catch { setPhase('failed') }
  }
  return <button disabled={disabled||running} onClick={()=>void install()}
    title={phase==='failed'?'Update failed. Check your connection, then retry.':
      'Install '+version+' and restart. Save your comparison first.'}>
    {running?'Updating…':phase==='failed'?'Retry update':'Update available'}
  </button>
}
