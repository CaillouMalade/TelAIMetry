import {last,sample} from '../../src/core/analysis'
import {clamp,type Trace} from './analysis'

export type Camera={zoom:number;x:number;y:number}
type Point={x:number;y:number}
export function routes(traces:Trace[]) {
  let west=Infinity,east=-Infinity,north=-Infinity,south=Infinity
  const paths=traces.flatMap(t=>{
    const l=t.data,lat=l.position?.lat??l.values.lat,lon=l.position?.lon??l.values.lon
    if (!lat||!lon) return []
    const p=Float64Array.from(l.distance,d=>d/last(l.distance))
    for (let i=0;i<lat.length;i++) {
      if (!Number.isFinite(lat[i]+lon[i])) continue
      west=Math.min(west,lon[i]);east=Math.max(east,lon[i])
      north=Math.max(north,lat[i]);south=Math.min(south,lat[i])
    }
    return [{t,p,lat,lon}]
  })
  if (!Number.isFinite(west)) return
  const cx=(west+east)/2,cy=(north+south)/2,cos=Math.cos(cy*Math.PI/180)
  return {paths,bounds:{west,east,north,south},cx,cy,cos,
    width:Math.max(1e-8,(east-west)*cos),height:Math.max(1e-8,north-south)}
}
type Route=NonNullable<ReturnType<typeof routes>>
export function project(route:Route,w:number,h:number) {
  const s=Math.max(1,Math.min((w-32)/route.width,(h-32)/route.height))
  const x=(v:number)=>(v-route.cx)*route.cos*s
  const y=(v:number)=>(route.cy-v)*s
  return {x,y,s,paths:route.paths.map(path=>({...path,xs:path.lon.map(x),ys:path.lat.map(y)}))}
}
export function markers(world:ReturnType<typeof project>,cursor:number) {
  return world.paths.flatMap(({t,lat,lon})=>{
    const l=t.data,end=last(l.distance)
    const point=(d:number)=>({x:world.x(sample(l,d,lon)),y:world.y(sample(l,d,lat))})
    const d=cursor*end,at=point(d)
    if (!Number.isFinite(at.x+at.y)) return []
    // Use the local tangent, with a one-sided bearing at the timing line.
    const radius=clamp(end*.0015,.5,4)
    const a=point(Math.max(0,d-radius)),b=point(Math.min(end,d+radius))
    const from=Number.isFinite(a.x+a.y)?a:at,to=Number.isFinite(b.x+b.y)?b:at
    const dx=to.x-from.x,dy=to.y-from.y
    return [{...at,heading:Math.hypot(dx,dy)>1e-7?Math.atan2(dy,dx):undefined,color:t.color}]
  })
}
export function followCamera(points:Point[],w:number,h:number,requested:number):Camera|undefined {
  if (!points.length) return
  const xs=points.map(p=>p.x),ys=points.map(p=>p.y)
  const l=Math.min(...xs),r=Math.max(...xs),t=Math.min(...ys),b=Math.max(...ys)
  const zoom=Math.max(1,Math.min(requested,(w-36)/Math.max(.1,r-l),(h-36)/Math.max(.1,b-t)))
  return {zoom,x:-(l+r)*zoom/2,y:-(t+b)*zoom/2}
}
