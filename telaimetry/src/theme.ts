function luminance(rgb:number[]) {
  const [r,g,b]=rgb.map(v=>v<11?v/3294.6:((v/255+.055)/1.055)**2.4)
  return .2126*r+.7152*g+.0722*b
}
// Adjust ink only. User colours stored in the library and saved view are
// never replaced when the appearance changes.
export function traceInk(hex:string,dark:boolean) {
  const channels=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16))
  const end=dark?255:0
  for (let step=0;step<=20;step++) {
    const rgb=channels.map(v=>Math.round(v+(end-v)*step/20))
    const y=luminance(rgb)
    if (dark?y>=.36:y<=.155) return '#'+rgb.map(v=>v.toString(16).padStart(2,'0')).join('')
  }
  return hex
}
