import {useEffect,useRef,useState} from 'react'
import {convertFileSrc} from '@tauri-apps/api/core'
import {Link2,Unlink2,StepBack,StepForward,X} from 'lucide-react'
import {stamp} from '../../src/core/analysis'
import {clamp,sourceName,videoPin,videoTime,windowAt,type FileInfo,type Trace,type Update,type View} from './analysis'

interface Props {
  movie:FileInfo;view:View;base:Trace;update:Update;videoRef:React.RefObject<HTMLVideoElement|null>
}

export function Onboard({movie,view,base,update,videoRef}:Props) {
  const sync=view.video,active=sync.linked&&sync.source===base.source
  const [draft,setDraft]=useState(String(sync.offset))
  const [fps,setFps]=useState(String(sync.fps))
  const [ready,setReady]=useState(false),[failed,setFailed]=useState(false)
  const [slow,setSlow]=useState(false)
  const [outside,setOutside]=useState(''),[time,setTime]=useState(0)
  const target=useRef<number|null>(null),following=useRef<number|null>(null)
  const patch=(fields:Partial<View['video']>)=>update({video:{...sync,...fields}})

  useEffect(()=>setDraft(String(sync.offset)),[sync.offset])
  useEffect(()=>setFps(String(sync.fps)),[sync.fps])
  useEffect(()=>{
    if (ready||failed||!sync.open) return
    const timer=setTimeout(()=>setSlow(true),12_000)
    return ()=>clearTimeout(timer)
  },[ready,failed,sync.open])
  useEffect(()=>{
    const v=videoRef.current!
    if (!sync.open || !active || !ready) {
      if (!sync.open || sync.linked&&!active) v.pause()
      target.current=null
      following.current=null
      setOutside('')
      return
    }
    if (following.current===view.pin) {following.current=null;return}
    v.pause()
    const t=videoTime(base.data,view.pin,sync.offset)
    if (!(t>=0&&t<=v.duration)) {setOutside('Pin outside clip');target.current=null;return}
    setOutside('')
    if (Math.abs(v.currentTime-t)>.0001) {
      target.current=t
      v.currentTime=t
    }
  },[active,sync.linked,sync.open,sync.offset,view.pin,base.data,ready,videoRef])

  function follow(seeked=false) {
    const v=videoRef.current!
    if (!ready||v.seeking) return
    setTime(v.currentTime)
    if (!active||!sync.open) return
    if (target.current!==null) {
      if (!seeked) return
      const expected=target.current
      target.current=null
      if (Math.abs(expected-v.currentTime)<.05) return
    }
    const pin=videoPin(base.data,v.currentTime,sync.offset)
    if (!Number.isFinite(pin)) {setOutside('Outside selected lap');return}
    setOutside('')
    const [a,b]=view.span
    if (pin===view.pin) return
    following.current=pin
    update({pin,span:pin<a||pin>b?windowAt(pin,b-a,.2):view.span},false)
  }

  // Follow presented frames while playing. Native timeupdate and seeked
  // remain the fallback when frame callbacks are unavailable.
  const callback=useRef(follow)
  callback.current=follow
  useEffect(()=>{
    const v=videoRef.current!
    if (!active||!sync.open||!v.requestVideoFrameCallback) return
    let handle=0
    function presented() {
      if (!v.paused) callback.current()
      handle=v.requestVideoFrameCallback(presented)
    }
    handle=v.requestVideoFrameCallback(presented)
    return ()=>v.cancelVideoFrameCallback(handle)
  },[videoRef,active,sync.open])

  function bind(offset:number) {
    if (!Number.isFinite(offset)||Math.abs(offset)>1e7) return setDraft(String(sync.offset))
    const clean=Number(offset.toFixed(6))
    setDraft(String(clean))
    videoRef.current!.pause()
    following.current=null
    patch({source:base.source,linked:true,offset:clean})
  }
  function nudge(sign:number) {
    const v=videoRef.current!
    v.pause()
    const step=sign/sync.fps
    if (active) bind(sync.offset+step)
    else v.currentTime=clamp(v.currentTime+step,0,v.duration)
  }
  const status=outside||(active?'Linked to '+base.label:sync.linked?
    'Linked to '+sourceName(sync.source,view.panels)+' · Select its baseline to follow':'Pin a point, scrub to its frame, then match')
  return <div className="onboard" hidden={!sync.open} style={{height:view.sizes.video}}>
    <video ref={videoRef} src={convertFileSrc(movie.id,'onboard')} playsInline controls preload="auto"
      controlsList="nodownload noremoteplayback" disablePictureInPicture
      onLoadedData={()=>{setReady(true);setTime(videoRef.current!.currentTime)}}
      onError={()=>{setFailed(true);setReady(false)}}
      onSeeked={()=>follow(true)} onTimeUpdate={()=>follow()}
      onPlay={()=>{target.current=null;follow()}} onPause={()=>setTime(videoRef.current!.currentTime)}/>
    <div className="sync">
      <div className="movie-title"><b title={movie.name}>{movie.name}</b>
        {movie.probe?.codec&&<small>{movie.probe.codec.toUpperCase()}</small>}
        <button title="Hide video" onClick={()=>patch({open:false})}><X/></button>
      </div>
      {failed||slow&&!ready?<div className="video-error" role="alert">
        {failed?'The system player cannot decode this clip.':'Still waiting for a decoded frame.'} Try a local H.264 MP4 with AAC audio.</div>:
        <>
          <div className="video-clock"><b>{stamp(time)}</b><span>{ready?status:'Opening video…'}</span></div>
          <div className="sync-row">
            <button disabled={!ready} className={active?'active':'primary'} onClick={()=>{
              if (active) {videoRef.current!.pause();patch({linked:false})}
              else bind(videoRef.current!.currentTime-videoTime(base.data,view.pin,0))
            }}>{active?<><Unlink2/> Unlink</>:<><Link2/> Match frame to pin</>}</button>
            <label>Offset (s)<input type="number" aria-label="Video offset in seconds" step=".001" value={draft}
              onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')bind(e.currentTarget.valueAsNumber)}}/></label>
            <button disabled={!ready||!draft} onClick={()=>bind(Number(draft))}>Apply</button>
          </div>
          <div className="sync-row">
            <button disabled={!ready} title="Earlier frame" onClick={()=>nudge(-1)}><StepBack/> −1f</button>
            <button disabled={!ready} title="Later frame" onClick={()=>nudge(1)}>+1f <StepForward/></button>
            <label><input aria-label="Frames per second" type="number" min={1} max={240} step="any" value={fps}
              onChange={e=>setFps(e.target.value)} onBlur={()=>{
                const next=Number(fps)
                if (next>=1&&next<=240) patch({fps:next})
                else setFps(String(sync.fps))
              }}/> fps</label>
          </div>
          <small>Video time = session time + offset</small>
        </>}
    </div>
  </div>
}
