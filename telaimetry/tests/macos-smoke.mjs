import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {requireHosted} from './hosted.mjs'

requireHosted()
const run=(binary,args,options={})=>{
  const result=spawnSync(binary,args,{encoding:'utf8',timeout:90_000,killSignal:'SIGKILL',...options})
  assert.equal(result.status,0,'Native check failed running '+binary.split('/').at(-1))
  return result.stdout+result.stderr
}

const dir=join(process.env.CARGO_TARGET_DIR,'release','bundle','dmg')
const images=readdirSync(dir).filter(f=>f.endsWith('.dmg'))
assert.equal(images.length,1)
const image=join(dir,images[0])
assert.ok(statSync(image).size<=64*1024**2,'Refuse an unexpectedly large package')
const stage=mkdtempSync(join(process.env.RUNNER_TEMP,'telaimetry-'))
const mount=join(stage,'mount'),apps=join(stage,'Applications'),cwd=join(stage,'empty')
const app=join(apps,'Telaimetry.app'),fixtures=join(stage,'fixtures')
for (const p of [mount,apps,cwd]) mkdirSync(p)
run(process.execPath,['--import','tsx','telaimetry/tests/fixtures.ts',fixtures])
run('/usr/bin/hdiutil',['verify',image])
run('/usr/bin/hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,image])
try {
  run('/usr/bin/ditto',[join(mount,'Telaimetry.app'),app])
} finally {
  run('/usr/bin/hdiutil',['detach',mount])
}

const plist=join(app,'Contents','Info.plist')
const value=key=>run('/usr/bin/plutil',['-extract',key,'raw',plist]).trim()
assert.equal(value('CFBundleIdentifier'),'app.telaimetry.desktop')
const executable=value('CFBundleExecutable')
assert.match(executable,/^telaimetry$/i)
const binary=join(app,'Contents','MacOS',executable)
assert.equal(run('/usr/bin/lipo',['-archs',binary]).trim(),'arm64')
const bytes=readFileSync(binary)
for (const prefix of [process.env.HOME,process.env.GITHUB_WORKSPACE])
  assert.ok(!bytes.includes(prefix+'/'),'Unexpected host path in the packaged binary')
run('/usr/bin/codesign',['--verify','--deep','--strict',app])
assert.match(run('/usr/bin/codesign',['-dvv',app]),/Signature=adhoc/)
const signature=spawnSync('/usr/bin/codesign',['-dvv',image],{encoding:'utf8'})
const status=signature.stderr
assert.match(status,/Signature=adhoc|not signed at all/)
const dmgSigning=signature.status===0?'ad hoc':'unsigned'

// Install from the mounted image, then run with the image detached and
// no IP network access. Keep local IPC to WebKit available. Fail closed
// if the runner cannot enforce the profile or the webview never reports.
const policy='(version 1) (allow default) (deny network-outbound (remote ip "*:*"))'
for (const name of ['ring.xrz','export.csv']) {
  const result=run('/usr/bin/sandbox-exec',['-p',policy,binary,'--smoke',
    join(fixtures,'ring.xrk'),join(fixtures,name)],{cwd,timeout:60_000})
  assert.ok(result.includes('TELAIMETRY_SMOKE_OK'),'Installed workspace did not confirm rendering and restore')
}

const dest='release/telaimetry',file='Telaimetry-arm64.dmg'
assert.ok(!existsSync(dest))
mkdirSync(dest,{recursive:true})
copyFileSync(image,join(dest,file))
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const checksum=digest(readFileSync(join(dest,file)))
assert.equal(checksum,digest(readFileSync(image)))
writeFileSync(join(dest,'SHA256SUMS'),checksum+'  '+file+'\n')
writeFileSync(join(dest,'signing.txt'),[
  'Apple silicon app verified with an ad hoc signature.',
  'DMG '+dmgSigning+'. No Developer ID or notarization.',
  'Synthetic offline install checks passed.',''
].join('\n'))
console.log('Installed app passed both offline checks. Ad hoc app, '+dmgSigning+' DMG. SHA-256 '+checksum)
