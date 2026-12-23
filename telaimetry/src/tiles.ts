import type {Camera} from './map'

export type Online='Street'|'Satellite'|'IGN France'
type Screen={mode:Online;cx:number;cy:number;scale:number;camera:Camera;w:number;h:number}

export function tileUrl(mode:Online,z:number,x:number,y:number) {
  if (mode==='Street') return 'https://tile.openstreetmap.org/'+z+'/'+x+'/'+y+'.png'
  if (mode==='IGN France') return 'https://data.geopf.fr/wmts?SERVICE=WMTS&VERSION=1.0.0&REQUEST=GetTile&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM_0_19&TILEMATRIX='+z+'&TILEROW='+y+'&TILECOL='+x
  return 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/'+z+'/'+y+'/'+x+'.jpg'
}

// Match local GPS metres per pixel at the centre of the circuit.
export function grid({mode,cx,cy,scale,camera,w,h}:Screen) {
  const rad=cy*Math.PI/180
  const pixels=360*Math.cos(rad)*scale*camera.zoom
  const z=Math.max(0,Math.min(mode==='Satellite'?16:19,Math.round(Math.log2(pixels/256))))
  const count=2**z,size=pixels/count
  const left=w/2+camera.x-pixels*(cx+180)/360
  const top=h/2+camera.y-pixels*(1-Math.asinh(Math.tan(rad))/Math.PI)/2
  const x0=Math.max(0,Math.floor(-left/size)),x1=Math.min(count-1,Math.ceil((w-left)/size)-1)
  const y0=Math.max(0,Math.floor(-top/size)),y1=Math.min(count-1,Math.ceil((h-top)/size)-1)
  const valid=Math.abs(cy)<85.05113&&Math.abs(cx)<=180&&size>0&&x1>=x0&&y1>=y0&&(x1-x0+1)*(y1-y0+1)<=64
  return {key:valid?[z,x0,x1,y0,y1].join('/'):'',left,top,size}
}
