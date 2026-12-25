import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {deflateSync} from 'node:zlib'
import {loggerFixture,ringCsv} from './synthetic'
import {trackCsv} from './track'

const dir=process.argv[2]
if (!dir) throw Error('Provide a new temporary directory.')
mkdirSync(dir)
const {raw}=loggerFixture()
writeFileSync(join(dir,'ring.xrk'),raw,{flag:'wx'})
writeFileSync(join(dir,'ring.xrz'),deflateSync(raw),{flag:'wx'})
writeFileSync(join(dir,'export.csv'),ringCsv(),{flag:'wx'})
// Four known corners. The reference brakes later and starts its lap 60 m on.
writeFileSync(join(dir,'track.csv'),trackCsv([{},{brakes:[104,92,90,84]},{}]),{flag:'wx'})
writeFileSync(join(dir,'track-ref.csv'),trackCsv([{brakes:[84,86,88,85]},{}],{from:120,name:'Driver B'}),{flag:'wx'})
