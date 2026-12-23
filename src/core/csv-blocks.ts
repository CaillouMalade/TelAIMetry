// Plan bounded Papa Parse calls without decoding the whole recording first.
// Keep the original parser for mixed newlines, multiline quoted fields,
// UTF-16, NULs and non-ASCII beyond the first block. The first block contains
// all encoding-sensitive bytes and uses the usual UTF-8 / Windows fallback.
export function csvBlocks(bytes:Uint8Array<ArrayBuffer>){
  const target=1024*1024
  if(bytes.length<2*target)return
  const ends:number[]=[]
  let start=0,rows=0,quoted=false,newline=''
  for(let i=0;i<bytes.length;i++){
    const c=bytes[i]
    if(c===0||(ends.length&&c>127))return
    if(c===34)quoted=!quoted
    if(c!==10&&c!==13)continue
    if(quoted)return
    if(i>start)rows++
    const style=c===10?'\n':bytes[i+1]===10?'\r\n':'\r'
    if(newline&&style!==newline)return
    newline=style
    if(style.length===2)i++
    start=i+1
    if(start-(ends.at(-1)??0)>=target)ends.push(start)
  }
  if(quoted||!ends.length||ends[0]===bytes.length)return
  if(start<bytes.length)rows++
  if(ends.at(-1)!==bytes.length)ends.push(bytes.length)
  return {rows,ends,newline,bytes}
}
