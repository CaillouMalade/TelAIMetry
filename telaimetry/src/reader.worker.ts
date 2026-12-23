import {readRecording,transfers,type Format} from './reader'

self.onmessage=async ({data}:MessageEvent<{bytes:ArrayBuffer,format:Format}>)=>{
  try {
    const session=await readRecording(new Uint8Array(data.bytes),data.format)
    self.postMessage({session},{transfer:transfers(session)})
  } catch (e) {
    self.postMessage({error:e instanceof Error?e.message:'Could not decode this recording.'})
  }
}
