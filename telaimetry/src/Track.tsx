import {useLayoutEffect,useMemo,useRef,useState,type PointerEvent} from 'react'
import {Crosshair,Focus,Minus,Plus} from 'lucide-react'
import {clamp,fit,follow,type Trace,type Update,type View} from './analysis'
import {drag,paint,useCanvas,useWheel} from './pointer'
import {followCamera,markers,project,routes,type Camera} from './map'
import {Satellite,type Mode} from './Satellite'

interface Props {
  traces:Trace[];view:View;cursor:number;update:Update;pin:(p:number)=>void;snapshot:()=>void
  corners:{text:string;at:number;left:boolean;active:boolean}[]
}

function arrow(g:CanvasRenderingContext2D,color:string,heading:number|undefined,size:number) {
  g.fillStyle=color
  g.strokeStyle=document.documentElement.dataset.theme==='dark'?'#13171d':'#fff'
  g.lineWidth=1.15
  g.beginPath()
  if (heading===undefined) g.arc(0,0,3,0,Math.PI*2)
  else {
    g.rotate(heading)
    g.moveTo(size,0);g.lineTo(-.76*size,-.66*size);g.lineTo(-.43*size,0);g.lineTo(-.76*size,.66*size)
    g.closePath()
  }
  g.fill();g.stroke()
}

export function Track({traces,view,cursor,update,pin,snapshot,corners}:Props) {
  const route=useMemo(()=>routes(traces),[traces])
  const {ref,box,setBox}=useCanvas(),{w,h}=box,{map,span:[lo,hi]}=view
  const world=useMemo(()=>route&&project(route,w,h),[route,w,h])
  const [mode,setMode]=useState<Mode>('Offline')
  const following=map.follow??(map.zoom===1&&!map.x&&!map.y)
  const requested=map.follow==null&&following?follow.zoom:map.zoom
  const camera=useRef<Camera>(map),lastWorld=useRef<typeof world>(undefined)
  const lines=useMemo(()=>world?.paths.map(({xs,ys,p,t})=>{
    const full=new Path2D(),selected=new Path2D()
    let pen=false
    for (let i=0;i<p.length;i++) {
      if (!Number.isFinite(xs[i]+ys[i])) {pen=false;continue}
      const start=!pen||p[i]-p[i-1]>.015
      if (start) full.moveTo(xs[i],ys[i])
      else full.lineTo(xs[i],ys[i])
      if (start||p[i]<lo||p[i]>hi||p[i-1]<lo) selected.moveTo(xs[i],ys[i])
      else selected.lineTo(xs[i],ys[i])
      pen=true
    }
    return {selected,full,color:t.color}
  }),[world,lo,hi])
  const background=useRef<HTMLCanvasElement>(null)
  useLayoutEffect(()=>{
    const el=background.current!,restore=()=>setBox(b=>({...b}))
    el.addEventListener('contextrestored',restore)
    return ()=>el.removeEventListener('contextrestored',restore)
  },[setBox])
  const raster=useRef<{bitmap:HTMLCanvasElement;box:typeof box;lines:typeof lines;zoom:number;x:number;y:number}|undefined>(undefined)
  const cars=useMemo(()=>world?markers(world,cursor):[],[world,cursor])
  const tags=useMemo(()=>{
    const path=world?.paths.find(({t})=>t===traces[view.baseline])
    return world&&path?corners.flatMap(c=>markers({...world,paths:[path]},c.at).map(m=>({...c,...m}))):[]
  },[world,traces,view.baseline,corners])
  const target=useMemo(()=>following?followCamera(cars,w,h,requested)??
    (lastWorld.current===world?camera.current:fit):map,[cars,world,w,h,requested,following,map])
  useLayoutEffect(()=>{
    const g=paint(ref.current!,box)
    if (!world||!lines||!w||!h) {
      background.current!.hidden=true
      raster.current=undefined
      return
    }
    background.current!.hidden=false
    lastWorld.current=world
    camera.current=target
    const {x,y,zoom}=target
    // Keep an oversized raster around the last camera centre. Moving the
    // cursor within it only translates the layer and draws the current arrows.
    const scale=box.scale
    const cache=raster.current
    const dx=Math.round(x*scale),dy=Math.round(y*scale)
    const width=ref.current!.width,height=ref.current!.height
    const padX=Math.min(512,width>>1),padY=Math.min(512,height>>1)
    if (!cache||cache.lines!==lines||cache.zoom!==zoom||cache.box!==box||
        Math.abs(dx-cache.x)>padX||Math.abs(dy-cache.y)>padY) {
      const bitmap=background.current!
      if (bitmap.width!==width+2*padX) bitmap.width=width+2*padX
      if (bitmap.height!==height+2*padY) bitmap.height=height+2*padY
      bitmap.style.width=bitmap.width/scale+"px"
      bitmap.style.height=bitmap.height/scale+"px"
      const ctx=bitmap.getContext('2d')!
      ctx.setTransform(1,0,0,1,0,0)
      ctx.clearRect(0,0,bitmap.width,bitmap.height)
      ctx.translate(width/2+padX+dx,height/2+padY+dy)
      ctx.scale(scale*zoom,scale*zoom)
      ctx.lineJoin=ctx.lineCap='round'
      for (const [i,{selected,full,color}] of lines.entries()) {
        ctx.strokeStyle=color
        ctx.lineWidth=(i?1.9:2.5)/zoom
        ctx.setLineDash(i?[6/zoom,4/zoom]:[])
        ctx.globalAlpha=.23;ctx.stroke(full)
        ctx.globalAlpha=.98;ctx.stroke(selected)
      }
      raster.current={bitmap,box,lines,zoom,x:dx,y:dy}
    }
    const ready=raster.current!
    const tx=(dx-ready.x-padX)/scale,ty=(dy-ready.y-padY)/scale
    ready.bitmap.style.transform='translate3d('+tx+'px,'+ty+'px,0)'
    // Number each corner on its outside, the focused one first.
    const style=getComputedStyle(ref.current!),taken:[number,number][]=[]
    g.textAlign='center';g.textBaseline='middle'
    for (const c of [...tags].sort((a,b)=>Number(b.active)-Number(a.active))) {
      const side=(c.heading??0)+(c.left?1:-1)*Math.PI/2
      const tx=w/2+x+c.x*zoom+Math.cos(side)*13,ty=h/2+y+c.y*zoom+Math.sin(side)*13
      if (tx<8||ty<7||tx>w-8||ty>h-7||taken.some(([a,b])=>Math.abs(a-tx)<20&&Math.abs(b-ty)<12)) continue
      taken.push([tx,ty])
      g.font=(c.active?'bold ':'')+'10px system-ui'
      g.lineWidth=3;g.strokeStyle=style.getPropertyValue('--paper');g.strokeText(c.text,tx,ty)
      g.fillStyle=style.getPropertyValue(c.active?'--ink':'--muted');g.fillText(c.text,tx,ty)
    }
    for (let i=cars.length-1;i>=0;i--) {
      const c=cars[i]
      const close=cars.slice(0,i).filter(p=>Math.hypot(p.x-c.x,p.y-c.y)*zoom<14).length
      g.save();g.translate(w/2+x+c.x*zoom,h/2+y+c.y*zoom)
      arrow(g,c.color,c.heading,9+close*5.5)
      g.restore()
    }
  },[ref,box,w,h,lines,cars,tags,target])
  function zoom(factor:number,x=0,y=0,manual=false,remember=true) {
    const c=camera.current
    const next=clamp((following&&!manual?requested:c.zoom)*factor,1,256),k=next/c.zoom
    update({map:next===1?fit:following&&!manual?{...follow,zoom:next}:
      {zoom:next,x:x+(c.x-x)*k,y:y+(c.y-y)*k,follow:false}},remember)
  }
  useWheel(ref,(e,first)=>{if (world) zoom(Math.exp(clamp(-e.deltaY*.004,-1,1)),e.offsetX-w/2,e.offsetY-h/2,true,first)})
  function start(e:PointerEvent<HTMLCanvasElement>) {
    if (!world) return
    const rect=e.currentTarget.getBoundingClientRect(),c=camera.current
    let moved=false
    drag(e,(m,end)=>{
      const dx=m.clientX-e.clientX,dy=m.clientY-e.clientY
      if (!moved&&Math.hypot(dx,dy)>3) {moved=true;snapshot()}
      if (moved) update({map:{...c,x:c.x+dx,y:c.y+dy,follow:false}},false)
      else if (end) {
        let min=Infinity,near=NaN
        for (const {xs,ys,p} of world.paths) for (let i=0;i<p.length;i++) {
          const d=(w/2+c.x+xs[i]*c.zoom+rect.left-m.clientX)**2+(h/2+c.y+ys[i]*c.zoom+rect.top-m.clientY)**2
          if (d<min) {min=d;near=p[i]}
        }
        if (Number.isFinite(near)) pin(near)
      }
    })
  }
  return <>
    <div className="bar track-bar">
      <span className="grow"/>
      <button title="Follow cursor and pin" aria-label="Follow cursor and pin" aria-pressed={following} disabled={!route}
        onClick={()=>update({map:following?{...camera.current,follow:false}:follow})}><Crosshair/> Follow</button>
      <button title="Fit track" aria-label="Fit track" disabled={!route} onClick={()=>update({map:fit})}><Focus/></button>
      <button title="Zoom map out" disabled={!route||requested===1} onClick={()=>zoom(.5)}><Minus/></button>
      <button title="Zoom map in" disabled={!route||requested===256} onClick={()=>zoom(2)}><Plus/></button>
      <select aria-label="Track map" title="Online layers request the visible area from the map provider. Files stay local."
        value={mode} disabled={!route} onChange={e=>setMode(e.target.value as Mode)}>
        <option>Offline</option><option>Street</option><option>Satellite</option><option>IGN France</option>
      </select>
    </div>
    <div className="track" style={{height:view.sizes.track}}>
      {mode!=='Offline'&&route&&world&&w>0&&h>0&&<Satellite key={mode} mode={mode}
        cx={route.cx} cy={route.cy} scale={world.s} camera={target} w={w} h={h}/>}
      <canvas className="track-lines" ref={background} aria-hidden="true"/>
      <canvas ref={ref} aria-label="GPS trajectories" title="Click to pin · Wheel to zoom · Drag to move · Double-click to fit"
        onPointerDown={start} onDoubleClick={()=>update({map:fit})}/>
      {!route&&<span className="no-gps">No position channel on these laps</span>}
      {route&&<small className="scale-label">{following?'Follow · ':''}{requested.toFixed(1)}×</small>}
    </div>
  </>
}
