import {useEffect,useRef,useState} from 'react'
import {convertFileSrc} from '@tauri-apps/api/core'
import {Link2,Unlink2,StepBack,StepForward,X} from 'lucide-react'
import {stamp} from '../../src/core/analysis'
import {frameStep,sourceName,videoPin,videoTime,windowAt,type FileInfo,type Trace,type Update,type View} from './analysis'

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
  const target=useRef<number|null>(null)
  // Newest pin waiting behind a running seek. Older ones are dropped.
  const queued=useRef<number|null>(null)
  // Pins published by the player and not yet seen by the effect below. React
  // may commit one after the next frame has already published its successor.
  const published=useRef(new Set<number>())
  // Timestamp of the frame on screen. currentTime can be up to a frame away.
  const shown=useRef<number|null>(null)
  // A frame step seeks between two timestamps. The pin must land on the frame.
  const stepping=useRef(false)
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
    queued.current=null
    if (!sync.open || !active || !ready) {
      if (!sync.open || sync.linked&&!active) v.pause()
      target.current=null
      published.current.clear()
      setOutside('')
      return
    }
    if (published.current.has(view.pin)) {
      for (const pin of published.current) {
        published.current.delete(pin)
        if (pin===view.pin) break
      }
      return
    }
    published.current.clear()
    stepping.current=false
    v.pause()
    const t=videoTime(base.data,view.pin,sync.offset)
    if (!(t>=0&&t<=v.duration)) {
      setOutside('Pin outside clip')
      // Keep an unfinished seek marked as ours, so it cannot pull the pin back.
      if (!v.seeking) target.current=null
      return
    }
    setOutside('')
    // A seek to an exact frame boundary is truncated to the frame before it.
    const seek=Math.min(t+.0001,v.duration)
    if (Math.abs(v.currentTime-seek)<=.0001) return
    // Let the current seek present its frame, then jump to the newest pin.
    if (v.seeking) {queued.current=seek;return}
    target.current=seek
    v.currentTime=seek
  },[active,sync.linked,sync.open,sync.offset,view.pin,base.data,ready,videoRef])

  function follow(seeked=false,at=videoRef.current!.currentTime) {
    const v=videoRef.current!
    if (!ready||v.seeking) return
    if (seeked&&stepping.current&&shown.current!==null) at=shown.current
    setTime(at)
    if (!active||!sync.open) return
    if (queued.current!==null) {
      const next=queued.current
      queued.current=null
      target.current=next
      v.currentTime=next
      return
    }
    if (target.current!==null) {
      if (!seeked) return
      const expected=target.current
      target.current=null
      if (Math.abs(expected-v.currentTime)<.05) return
    }
    const pin=videoPin(base.data,at,sync.offset)
    if (!Number.isFinite(pin)) {setOutside('Outside selected lap');return}
    setOutside('')
    const [a,b]=view.span
    if (pin===view.pin) return
    published.current.add(pin)
    update({pin,span:pin<a||pin>b?windowAt(pin,b-a,.2):view.span},false)
  }

  // Follow presented frames while playing. Native timeupdate and seeked
  // remain the fallback when frame callbacks are unavailable.
  const callback=useRef(follow)
  callback.current=follow
  useEffect(()=>{
    const v=videoRef.current!
    if (!sync.open||!v.requestVideoFrameCallback) return
    let handle=0
    function presented(_:number,{mediaTime}:VideoFrameCallbackMetadata) {
      // While steps are still queued, an earlier frame must not reset the count.
      if (!stepping.current||!v.seeking||Math.abs(mediaTime-(shown.current??mediaTime))<.6/sync.fps) shown.current=mediaTime
      if (!v.paused&&active) callback.current(false,mediaTime)
      else if (stepping.current&&!v.seeking) {
        stepping.current=false
        callback.current(false,mediaTime)
      }
      handle=v.requestVideoFrameCallback(presented)
    }
    handle=v.requestVideoFrameCallback(presented)
    return ()=>v.cancelVideoFrameCallback(handle)
  },[videoRef,active,sync.open,sync.fps])

  function bind(offset:number) {
    if (!Number.isFinite(offset)||Math.abs(offset)>1e7) return setDraft(String(sync.offset))
    const clean=Number(offset.toFixed(6))
    setDraft(String(clean))
    videoRef.current!.pause()
    published.current.clear()
    queued.current=null
    stepping.current=false
    patch({source:base.source,linked:true,offset:clean})
  }
  // Stepping moves the frame, and the pin with it when linked. Only trim
  // changes the calibration.
  function step(sign:number) {
    const v=videoRef.current!
    v.pause()
    target.current=queued.current=null
    const {frame,seek}=frameStep(shown.current??v.currentTime,sign,sync.fps,v.duration)
    shown.current=frame
    stepping.current=true
    v.currentTime=seek
  }
  const trim=(sign:number)=>bind(sync.offset+sign/sync.fps)
  const status=outside||(active?'Linked to '+base.label:sync.linked?
    'Linked to '+sourceName(sync.source,view.panels)+' · Select its baseline to follow':'Pin a point, scrub to its frame, then match')
  return <div className="onboard" hidden={!sync.open} style={{height:view.sizes.video}}>
    <video ref={videoRef} src={convertFileSrc(movie.id,'onboard')} playsInline controls preload="auto"
      controlsList="nodownload noremoteplayback" disablePictureInPicture
      onLoadedData={()=>{setReady(true);setTime(videoRef.current!.currentTime)}}
      onError={()=>{setFailed(true);setReady(false)}}
      onSeeked={()=>follow(true)} onTimeUpdate={()=>{
        // Presented frames carry an exact timestamp. Do not mix in this clock.
        if (!active||!videoRef.current!.requestVideoFrameCallback) follow()
      }}
      onPlay={()=>{target.current=queued.current=null;stepping.current=false;follow()}} onPause={()=>setTime(videoRef.current!.currentTime)}/>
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
              else bind((shown.current??videoRef.current!.currentTime)-videoTime(base.data,view.pin,0))
            }}>{active?<><Unlink2/> Unlink</>:<><Link2/> Match frame to pin</>}</button>
            <label>Offset (s)<input type="number" aria-label="Video offset in seconds" step=".001" value={draft}
              onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')bind(e.currentTarget.valueAsNumber)}}/></label>
            <button disabled={!ready||!draft} onClick={()=>bind(Number(draft))}>Apply</button>
          </div>
          <div className="sync-row">
            <button disabled={!ready} title="Step back one frame" onClick={()=>step(-1)}><StepBack/> −1f</button>
            <button disabled={!ready} title="Step forward one frame" onClick={()=>step(1)}>+1f <StepForward/></button>
            <label><input aria-label="Frames per second" type="number" min={1} max={240} step="any" value={fps}
              onChange={e=>setFps(e.target.value)} onBlur={()=>{
                const next=Number(fps)
                if (next>=1&&next<=240) patch({fps:next})
                else setFps(String(sync.fps))
              }}/> fps</label>
          </div>
          <div className="sync-row"><small className="grow">Video = session + offset</small>
            {active&&<>
              <button disabled={!ready} title="Change sync: show one frame earlier at this pin" onClick={()=>trim(-1)}>Sync −1f</button>
              <button disabled={!ready} title="Change sync: show one frame later at this pin" onClick={()=>trim(1)}>Sync +1f</button>
            </>}
          </div>
        </>}
    </div>
  </div>
}
