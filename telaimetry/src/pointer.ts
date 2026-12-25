import {useEffect,useLayoutEffect,useRef,useState,type PointerEvent as ReactPointer} from 'react'

// Native drops arrive in device pixels on Windows and in points on macOS.
export type DropPoint=[x:number,y:number,points:boolean]
export const cssPoint=([x,y,points]:DropPoint,ratio:number):[number,number]=>
  points?[x,y]:[x/ratio,y/ratio]

export function drag(e:ReactPointer<HTMLElement>,move:(event:PointerEvent,done:boolean)=>void,cancel?:()=>void) {
  if (e.button!==0) return
  e.preventDefault()
  const el=e.currentTarget
  const id=e.pointerId
  el.setPointerCapture(id)
  const update=(m:PointerEvent)=>{if (m.pointerId===id) move(m,false)}
  function clear() {
    el.removeEventListener('pointermove',update)
    el.removeEventListener('pointerup',finish)
    el.removeEventListener('lostpointercapture',lost)
  }
  function finish(m:PointerEvent) {
    if (m.pointerId!==id) return
    clear()
    move(m,true)
  }
  function lost(m:PointerEvent) {
    if (m.pointerId!==id) return
    clear()
    cancel?.()
  }
  el.addEventListener('pointermove',update)
  el.addEventListener('pointerup',finish)
  el.addEventListener('lostpointercapture',lost)
}

export function useCanvas() {
  const ref=useRef<HTMLCanvasElement>(null)
  const [box,setBox]=useState({w:0,h:0,scale:1})
  useLayoutEffect(()=>{
    const el=ref.current!
    const measure=()=>{
      const w=el.clientWidth,h=el.clientHeight,scale=window.devicePixelRatio||1
      setBox(b=>b.w===w&&b.h===h&&b.scale===scale?b:{w,h,scale})
    }
    const obs=new ResizeObserver(measure)
    obs.observe(el)
    window.addEventListener('resize',measure)
    // A GPU reset or resume from sleep blanks the canvas. A new box repaints it.
    const restore=()=>setBox(b=>({...b}))
    el.addEventListener('contextrestored',restore)
    measure()
    return ()=>{
      obs.disconnect()
      window.removeEventListener('resize',measure)
      el.removeEventListener('contextrestored',restore)
    }
  },[])
  return {ref,box,setBox}
}
export function paint(el:HTMLCanvasElement,box:{w:number;h:number;scale:number}) {
  const {w,h,scale}=box
  const g=el.getContext('2d')!
  const width=Math.round(w*scale),height=Math.round(h*scale)
  if (el.width!==width) el.width=width
  if (el.height!==height) el.height=height
  g.setTransform(1,0,0,1,0,0)
  g.clearRect(0,0,width,height)
  g.globalAlpha=1
  g.setLineDash([])
  g.setTransform(scale,0,0,scale,0,0)
  g.font='11px system-ui'
  g.lineJoin='round'
  g.lineCap='round'
  return g
}
export function useWheel(ref:React.RefObject<HTMLElement|null>,action:(e:WheelEvent,first:boolean)=>void) {
  const current=useRef(action),previous=useRef(-Infinity)
  current.current=action
  useEffect(()=>{
    const el=ref.current!
    const listener=(e:WheelEvent)=>{
      e.preventDefault()
      // One continuous gesture is one undo step, not one per wheel event.
      const first=e.timeStamp-previous.current>400
      previous.current=e.timeStamp
      current.current(e,first)
    }
    el.addEventListener('wheel',listener,{passive:false})
    return ()=>el.removeEventListener('wheel',listener)
  },[ref])
}
