import {memo} from 'react'
import type {Span,Trace} from './analysis'
import {insights} from './insights'

export const RangeReadout=memo(function RangeReadout({traces,span,units}:{
  traces:Trace[];span:Span;units:Record<string,string>
}) {
  const result=insights(traces,span,units)
  if (!result) return null
  if ('reason' in result) return <span className="insights">{result.reason} · {result.trace.label}</span>
  return <div className="insights" aria-label="Speed in measurement"
    title="Recorded speed samples in this range. Margins compare the two highest values at display precision. Gear is shown at the first occurrence.">
    {(['max','min'] as const).map(k=>{
      const {fastest,margin}=result[k]
      return <span key={k}>
        <strong>{k==='max'?'Vmax':traces.length>1?'Higher Vmin':'Vmin'}</strong>
        {fastest.length>1&&<>Tie</>}
        {fastest.map(({trace,gear})=><span key={trace.label} style={{color:trace.color}}>
          {trace.label}{gear!==undefined&&(gear===0?' · N':' · G'+gear)}</span>)}
        <strong>{fastest[0].speed.toFixed(1)} {result.unit}</strong>
        {margin!==undefined&&<span>+{margin.toFixed(1)}</span>}
      </span>
    })}
  </div>
})
