import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'

process.chdir(fileURLToPath(new URL('.',import.meta.url)))
const read=path=>readFileSync(path,'utf8').trim()
const notices=new Map(),missing=[]
function collect(label,dir,fallback) {
  const files=readdirSync(dir,{withFileTypes:true})
    .filter(f=>f.isFile()&&/^(licen[cs]e|unlicense|copying|notice|copyright)([-_.]|$)/i.test(f.name))
    .map(f=>join(dir,f.name))
  if(!files.length&&fallback) files.push('notices/'+fallback+'.txt')
  if(!files.length) missing.push(label)
  for(const file of files.sort()) {
    const body=read(file)
    if(!body||body.includes('\0')) throw Error('Invalid notice for '+label)
    if(!notices.has(body)) notices.set(body,new Set())
    notices.get(body).add(label)
  }
}
for(const name of ['react','react-dom','scheduler','lucide-react','@tauri-apps/api','papaparse']) {
  const dir=join('../node_modules',name)
  const {version}=JSON.parse(read(join(dir,'package.json')))
  collect(name+' '+version+' https://www.npmjs.com/package/'+name+'/v/'+version,dir)
}
const extra={
  'block2-0.6.2':'objc2',
  'dispatch2-0.3.1':'objc2',
  'objc2-0.6.5':'objc2',
  'objc2-encode-4.1.0':'objc2',
  'objc2-exception-helper-0.1.1':'objc2',
  ...Object.fromEntries(['app-kit','core-foundation','foundation','osa-kit','quartz-core',
    'uniform-type-identifiers','web-kit'].map(n=>['objc2-'+n+'-0.3.2','objc2'])),
  'alloc-stdlib-0.3.0':'rust-alloc-no-stdlib',
  'selectors-0.41.0':'mpl',
  'webview2-com-0.39.1':'webview2-rs',
  'webview2-com-macros-0.8.1':'webview2-rs',
  'webview2-com-sys-0.39.1':'webview2-rs'
}
const registry=join(process.env.CARGO_HOME||join(homedir(),'.cargo'),'registry','src')
// Check the dependency inventory for another target without building it or replacing host notices.
const target=process.argv[2]
if(target&&!['aarch64-apple-darwin','x86_64-pc-windows-msvc'].includes(target)) throw Error('Unsupported target')
const tree=execFileSync('cargo',['tree','--locked',...(target?['--target',target]:[]),'--manifest-path','src-tauri/Cargo.toml',
  '--edges','normal','--prefix','none','--features','custom-protocol'],{encoding:'utf8'})
const roots=readdirSync(registry).filter(n=>n.startsWith('index.crates.io-')).map(n=>join(registry,n))
const crates=new Set(tree.trim().split(/\r?\n/).slice(1).map(s=>s.replace(/ \(\*\)$/,'')))
for(const row of [...crates].sort()) {
  const match=/^([\w-]+) v(\S+)(?: \(proc-macro\))?$/.exec(row)
  if(!match) throw Error('Unexpected dependency '+row.split(' ')[0])
  const [,name,version]=match,key=name+'-'+version
  const dir=roots.map(r=>join(r,key)).find(existsSync)
  if(!dir) throw Error('Missing source for '+key)
  collect(row+' https://crates.io/crates/'+name+'/'+version,dir,extra[key])
}
if(missing.length) throw Error('Review missing license texts: '+missing.join(', '))
const sections=['TelAIMetry third-party notices\n\nSource packages are available at the links below. The inventory includes indirect dependencies.']
sections.push('XRK layout reference: libxrk 0.14.1\n'+read('../docs/libxrk-LICENSE.txt'))
for(const [body,labels] of notices) sections.push([...labels].join('\n')+'\n\n'+body)
mkdirSync('../.cache',{recursive:true})
writeFileSync('../.cache/THIRD-PARTY-NOTICES'+(target?'-'+target:'')+'.txt',sections.join('\n\n--------------------\n\n')+'\n')
console.log('Collected notices for',crates.size,'Rust packages and 6 UI dependencies.')
