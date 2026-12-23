import {useEffect,useState} from 'react'
import {grid,tileUrl,type Online} from './tiles'
export type Mode=Online|'Offline'

export function Satellite(props:Parameters<typeof grid>[0]) {
  const {mode}=props
  const {key,left,top,size}=grid(props)
  const [visible,setVisible]=useState(key)
  const [failed,setFailed]=useState('')
  // Move loaded imagery immediately. Only request new tiles once the
  // viewport settles, never fetch a strip along the cursor's path.
  useEffect(()=>{
    if (key===visible) return
    const id=setTimeout(()=>setVisible(key),100)
    return ()=>clearTimeout(id)
  },[key,visible])
  const [z,x0,x1,y0,y1]=visible.split('/').map(Number)
  const images=[]
  if (visible&&key&&key.split('/')[0]===String(z)) {
    for (let x=x0;x<=x1;x++) for (let y=y0;y<=y1;y++) {
      const url=tileUrl(mode,z,x,y)
      const l=Math.round(left+x*size),t=Math.round(top+y*size)
      images.push(<img key={url} alt="" draggable={false} src={url} decoding="async"
        onError={()=>setFailed(visible)}
        style={{left:l,top:t,width:Math.round(left+(x+1)*size)-l,height:Math.round(top+(y+1)*size)-t}}/>)
    }
  }
  return <>
    <div className="tiles">{images}</div>
    <small className="map-credit">
      {(!key||failed===visible)&&'Map unavailable · '}
      {mode==='Street'?'© OpenStreetMap contributors · openstreetmap.org/copyright':
        mode==='IGN France'?'© IGN France · BD ORTHO':
        'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2024) · CC BY-NC-SA 4.0'}
    </small>
  </>
}
