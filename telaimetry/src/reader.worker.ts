import {readRecording,transfers,type Format} from './reader'
import {describe} from './catalog'
import {course} from './courses'
import type {Decoded} from './decoding'

// The engine reports failed allocations and reads past the end as RangeError.
// Its text means nothing to someone opening a recording.
function message(e:unknown) {
  if (e instanceof RangeError) return 'This recording is incomplete or too large to decode. Export fewer laps or channels.'
  return e instanceof Error&&e.message?e.message:'Could not decode this recording.'
}

self.onmessage=async ({data}:MessageEvent<{bytes:ArrayBuffer,format:Format,summary:boolean}>)=>{
  try {
    const session=await readRecording(new Uint8Array(data.bytes),data.format)
    const details={...describe(session),course:course(session)}
    if (data.summary) {
      self.postMessage({decoded:{details,bytes:0} satisfies Decoded})
      return
    }
    const transfer=transfers(session)
    const bytes=transfer.reduce((n,b)=>n+b.byteLength,0)
    self.postMessage({decoded:{details,session,bytes} satisfies Decoded},{transfer})
  } catch (e) {
    self.postMessage({error:message(e)})
  }
}
