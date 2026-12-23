import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {deflateSync} from 'node:zlib'
import {loggerFixture,ringCsv} from './synthetic'

const dir=process.argv[2]
if (!dir) throw Error('Provide a new temporary directory.')
mkdirSync(dir)
const {raw}=loggerFixture()
writeFileSync(join(dir,'ring.xrk'),raw,{flag:'wx'})
writeFileSync(join(dir,'ring.xrz'),deflateSync(raw),{flag:'wx'})
writeFileSync(join(dir,'export.csv'),ringCsv(),{flag:'wx'})
