import assert from 'node:assert/strict'
import {createHash,createPublicKey,verify} from 'node:crypto'
import {copyFileSync,mkdirSync,readFileSync,readdirSync,realpathSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const win='Telaimetry-x64-setup.exe', mac='Telaimetry-arm64.app.tar.gz', dmg='Telaimetry-arm64.dmg'
const output='release/packages'
const read=file=>readFileSync(file,'utf8').trim()

export function checkTag(tag,version) {
  assert.match(tag,/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  assert.equal(tag,'v'+version,'Tag must match tauri.conf.json')
}

// Every file listed in RELEASING.md must carry the version that is being tagged.
export function checkVersions(version,read) {
  const lock=JSON.parse(read('package-lock.json'))
  const cargo=/^\[package\][^[]*?^version = "([^"]+)"/m.exec(read('telaimetry/src-tauri/Cargo.toml'))
  const crate=/^name = "telaimetry"\r?\nversion = "([^"]+)"/m.exec(read('telaimetry/src-tauri/Cargo.lock'))
  for(const [file,found] of [
    ['package.json',JSON.parse(read('package.json')).version],
    ['package-lock.json',lock.version],
    ['package-lock.json root package',lock.packages[''].version],
    ['Cargo.toml',cargo?.[1]],
    ['Cargo.lock',crate?.[1]]
  ]) assert.equal(found,version,file+' version differs from tauri.conf.json')
}

// Tauri writes base64 around a minisign text file. The key and signature lines
// hold a 2 byte algorithm, an 8 byte key id, then the raw Ed25519 value.
const lines=text=>Buffer.from(text,'base64').toString().split(/\r?\n/)
export function verifySignature(data,signature,pubkey,version) {
  assert.ok(pubkey,'Set PUBLIC_KEY to the updater public key that ships in the application')
  const [,keyLine]=lines(pubkey),[,sigLine,comment,globalLine]=lines(signature)
  assert.ok(keyLine&&sigLine&&globalLine&&comment?.startsWith('trusted comment: '),'Malformed key or signature')
  const key=Buffer.from(keyLine,'base64'),sig=Buffer.from(sigLine,'base64')
  assert.equal(key.length,42)
  assert.equal(sig.length,74)
  assert.equal(key.toString('latin1',0,2),'Ed')
  assert.equal(sig.toString('latin1',0,2),'ED','Expected a prehashed signature')
  assert.ok(key.subarray(2,10).equals(sig.subarray(2,10)),
    'Update was signed with a different key than TAURI_SIGNING_PUBLIC_KEY')
  const publicKey=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:key.subarray(10).toString('base64url')}})
  const trusted=comment.slice('trusted comment: '.length)
  assert.ok(verify(null,createHash('blake2b512').update(data).digest(),publicKey,sig.subarray(10)),'Update signature is invalid')
  assert.ok(verify(null,Buffer.concat([sig.subarray(10),Buffer.from(trusted)]),publicKey,Buffer.from(globalLine,'base64')),
    'Trusted comment signature is invalid')
  // requireSignedVersion makes installed apps reject anything else.
  assert.ok(trusted.split('\t').includes('version:'+version),'Update was not signed for version '+version)
}

export function manifest(version,dir,pubkey) {
  const tag='v'+version
  checkTag(tag,version)
  assert.deepEqual(readdirSync(dir).sort(),[win,mac,dmg,win+'.sig',mac+'.sig'].sort())
  for(const name of [win,mac,dmg]) assert.ok(statSync(join(dir,name)).size>0)
  function platform(name) {
    const signature=read(join(dir,name+'.sig'))
    assert.match(signature,/^[A-Za-z0-9+/]+={0,2}$/)
    verifySignature(readFileSync(join(dir,name)),signature,pubkey,version)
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

// Compare real paths. Node resolves links in import.meta.url but not in argv.
if(process.argv[1]&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))) {
  const {version}=JSON.parse(read('telaimetry/src-tauri/tauri.conf.json'))
  checkTag(process.env.GITHUB_REF_NAME,version)
  const pubkey=process.env.PUBLIC_KEY?.trim()
  switch(process.argv[2]) {
    case 'configure': {
      checkVersions(version,read)
      assert.ok(pubkey&&Buffer.from(pubkey,'base64').toString().startsWith('untrusted comment:'))
      mkdirSync('.cache',{recursive:true})
      writeFileSync('.cache/update.json',JSON.stringify({bundle:{createUpdaterArtifacts:true},plugins:{updater:{pubkey}}}))
      break
    }
    case 'stage': stage(); break
    case 'manifest': writeFileSync(join(output,'latest.json'),JSON.stringify(manifest(version,output,pubkey),null,2)); break
    default: throw Error('Expected configure, stage or manifest')
  }
}
