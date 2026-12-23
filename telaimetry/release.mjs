import assert from 'node:assert/strict'
import {copyFileSync,mkdirSync,readFileSync,readdirSync,statSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const win='Telaimetry-x64-setup.exe', mac='Telaimetry-arm64.app.tar.gz', dmg='Telaimetry-arm64.dmg'
const output='release/packages'
const read=file=>readFileSync(file,'utf8').trim()

export function checkTag(tag,version) {
  assert.match(tag,/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  assert.equal(tag,'v'+version,'Tag must match tauri.conf.json')
}

export function manifest(version,dir) {
  const tag='v'+version
  checkTag(tag,version)
  assert.deepEqual(readdirSync(dir).sort(),[win,mac,dmg,win+'.sig',mac+'.sig'].sort())
  for(const name of [win,mac,dmg]) assert.ok(statSync(join(dir,name)).size>0)
  function platform(name) {
    const signature=read(join(dir,name+'.sig'))
    assert.match(signature,/^[A-Za-z0-9+/]+={0,2}$/)
    assert.ok(Buffer.from(signature,'base64').toString().startsWith('untrusted comment:'))
    return {signature,url:'https://github.com/CaillouMalade/TelAIMetry/releases/download/'+tag+'/'+name}
  }
  return {version,platforms:{'windows-x86_64':platform(win),'darwin-aarch64':platform(mac)}}
}

function stage() {
  mkdirSync(output,{recursive:true})
  const root=join(process.env.CARGO_TARGET_DIR,'release','bundle')
  function copy(folder,suffix,to,signed) {
    const dir=join(root,folder)
    const files=readdirSync(dir).filter(name=>name.endsWith(suffix))
    assert.equal(files.length,1)
    for(const ext of signed?['','.sig']:[''])
      copyFileSync(join(dir,files[0]+ext),join(output,to+ext))
  }
  if(process.platform==='darwin'&&process.arch==='arm64') {
    copy('dmg','.dmg',dmg,false)
    copy('macos','.app.tar.gz',mac,true)
  } else {
    assert.equal(process.platform,'win32')
    assert.equal(process.arch,'x64')
    copy('nsis','-setup.exe',win,true)
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {version}=JSON.parse(read('telaimetry/src-tauri/tauri.conf.json'))
  checkTag(process.env.GITHUB_REF_NAME,version)
  switch(process.argv[2]) {
    case 'configure': {
      const pubkey=process.env.PUBLIC_KEY?.trim()
      assert.ok(pubkey&&Buffer.from(pubkey,'base64').toString().startsWith('untrusted comment:'))
      mkdirSync('.cache',{recursive:true})
      writeFileSync('.cache/update.json',JSON.stringify({bundle:{createUpdaterArtifacts:true},plugins:{updater:{pubkey}}}))
      break
    }
    case 'stage': stage(); break
    case 'manifest': writeFileSync(join(output,'latest.json'),JSON.stringify(manifest(version,output),null,2)); break
    default: throw Error('Expected configure, stage or manifest')
  }
}
