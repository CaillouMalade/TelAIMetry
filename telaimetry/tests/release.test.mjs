import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash,generateKeyPairSync,randomBytes,sign} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {load} from 'js-yaml'
import {checkDispatch} from './hosted.mjs'
import {checkTag,checkVersions,manifest} from '../release.mjs'

// A throwaway key in the same minisign layout that the Tauri CLI writes.
function signer() {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519'),id=randomBytes(8)
  const raw=Buffer.from(publicKey.export({format:'jwk'}).x,'base64url')
  const wrap=text=>Buffer.from(text).toString('base64')
  return {
    pubkey:wrap('untrusted comment: test key\n'+Buffer.concat([Buffer.from('Ed'),id,raw]).toString('base64')+'\n'),
    sign(data,version) {
      const sig=sign(null,createHash('blake2b512').update(data).digest(),privateKey)
      const trusted='timestamp:1\tfile:fixture'+(version?'\tversion:'+version:'')
      return wrap(['untrusted comment: test signature',Buffer.concat([Buffer.from('ED'),id,sig]).toString('base64'),
        'trusted comment: '+trusted,sign(null,Buffer.concat([sig,Buffer.from(trusted)]),privateKey).toString('base64'),''].join('\n'))
    }
  }
}

test('public release requires a matching fresh tag and hosted Mac with spending blocked',()=>{
  const workflow=load(readFileSync('.github/workflows/telaimetry-release.yml','utf8'))
  assert.deepEqual(workflow.on.push.tags,['v[0-9]+.[0-9]+.[0-9]+'])
  assert.deepEqual(workflow.jobs.build.strategy.matrix.include.map(x=>x.os),['macos-15','windows-2025'])
  assert.equal(workflow.jobs.publish.needs,'build')
  assert.equal(workflow.permissions.contents,'read')
  assert.equal(workflow.jobs.publish.permissions.contents,'write')
  checkTag('v0.2.0','0.2.0')
  for(const tag of ['v0.2.1','v0.2.0-beta','0.2.0']) assert.throws(()=>checkTag(tag,'0.2.0'))
  const repo='CaillouMalade/TelAIMetry',head='b'.repeat(40),ref='refs/tags/v0.2.0'
  const env={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'macOS',RUNNER_ARCH:'ARM64',
    GITHUB_EVENT_NAME:'push',GITHUB_RUN_ATTEMPT:'1',GITHUB_REPOSITORY:repo,GITHUB_REF:ref,GITHUB_SHA:head,
    GITHUB_WORKFLOW_REF:repo+'/.github/workflows/telaimetry-release.yml@'+ref,GITHUB_WORKFLOW_SHA:head,FREE_ONLY:'true'}
  const event={repository:{private:true,full_name:repo},ref,created:true,deleted:false}
  const run=(e=env,p=event)=>checkDispatch(e,p,'darwin','arm64',head)
  assert.throws(()=>run())
  assert.throws(()=>run({...env,FREE_ONLY:'false'}))
  assert.throws(()=>run(env,{...event,created:false}))
  const pub={...event,repository:{...event.repository,private:false}}
  const approved={...env,TAG_PROTECTED:'true',PUBLIC_RELEASE_APPROVED:'true',TELAIMETRY_PUBLIC:'true'}
  assert.throws(()=>run(env,pub))
  assert.throws(()=>run({...approved,TAG_PROTECTED:'false'},pub))
  assert.throws(()=>run({...approved,PUBLIC_RELEASE_APPROVED:'false'},pub))
  assert.throws(()=>run({...approved,FREE_ONLY:"false"},pub))
  run(approved,pub)
  const main='refs/heads/main'
  const local={...env,GITHUB_REF:main,GITHUB_ACTOR:'CaillouMalade',
    GITHUB_WORKFLOW_REF:repo+'/.github/workflows/offline-signing.yml@'+main}
  const push={...pub,ref:main,after:head}
  run(local,push)
  run({...local,GITHUB_ACTOR:'openbotgit[bot]',GITHUB_ACTOR_ID:'335604065'},push)
  assert.throws(()=>run({...local,GITHUB_ACTOR:'other'},push))
  assert.throws(()=>run(local,{...push,after:'c'.repeat(40)}))
  const offline=load(readFileSync('.github/workflows/offline-signing.yml','utf8'))
  assert.deepEqual(offline.permissions,{contents:'read'})
  assert.deepEqual(Object.keys(offline.jobs),['build'])
})

test('routine checks stay on free Windows runners without secrets or write access',()=>{
  const text=readFileSync('.github/workflows/checks.yml','utf8'),checks=load(text)
  assert.deepEqual(checks.permissions,{contents:'read'})
  assert.deepEqual(checks.on.push,{branches:['main']})
  assert.deepEqual(Object.values(checks.jobs).map(j=>j['runs-on']),['windows-2025'])
  for(const job of Object.values(checks.jobs)) assert.match(job.if,/!github\.event\.repository\.private/)
  assert.doesNotMatch(text,/secrets\.|macos|upload-artifact|gh release/i)
})

test('manifest excludes private files and needs both signed platform packages',()=>{
  const dir=mkdtempSync(join(tmpdir(),'telaimetry-test-'))
  const add=(name,data='fixture')=>writeFileSync(join(dir,name),data)
  const win='Telaimetry-x64-setup.exe',mac='Telaimetry-arm64.app.tar.gz'
  const key=signer(),sig=key.sign('fixture','0.2.0'),{pubkey}=key
  add('Telaimetry-arm64.dmg')
  add(win); add(win+'.sig',sig); add(mac)
  assert.throws(()=>manifest('0.2.0',dir,pubkey))
  add(mac+'.sig',sig)
  const {platforms}=manifest('0.2.0',dir,pubkey)
  assert.ok(platforms['windows-x86_64'].url.endsWith('/v0.2.0/'+win))
  assert.ok(platforms['darwin-aarch64'].url.endsWith('/v0.2.0/'+mac))
  assert.equal(platforms['darwin-aarch64'].signature,sig)
  // Each of these would be refused by every installed app, so refuse to publish it.
  assert.throws(()=>manifest('0.2.0',dir,signer().pubkey),/different key/)
  for(const [bad,reason] of [
    [key.sign('other bytes','0.2.0'),/signature is invalid/],
    [key.sign('fixture','0.1.9'),/not signed for version/],
    [key.sign('fixture'),/not signed for version/],
    [Buffer.from('untrusted comment: fixture').toString('base64'),/Malformed/]
  ]) {
    add(mac+'.sig',bad)
    assert.throws(()=>manifest('0.2.0',dir,pubkey),reason)
  }
  add(mac+'.sig',sig)
  manifest('0.2.0',dir,pubkey)
  add('session.xrk')
  assert.throws(()=>manifest('0.2.0',dir,pubkey))
})

test('all version files must agree before a build starts',()=>{
  const read=file=>readFileSync(file,'utf8')
  const {version}=JSON.parse(read('telaimetry/src-tauri/tauri.conf.json'))
  checkVersions(version,read)
  for(const name of ['package.json','package-lock.json','telaimetry/src-tauri/Cargo.toml','telaimetry/src-tauri/Cargo.lock'])
    assert.throws(()=>checkVersions(version,file=>file===name?read(file).replaceAll(version,'9.9.9'):read(file)),/differs/,name)
})

test('entry points still run through a linked checkout',()=>{
  const dir=mkdtempSync(join(tmpdir(),'telaimetry-link-')),link=join(dir,'linked')
  symlinkSync(resolve('telaimetry'),link,'junction')
  try {
    const run=(...args)=>spawnSync(process.execPath,args,{encoding:'utf8',env:{...process.env,GITHUB_REF_NAME:'v999.0.0',RUNNER_ENVIRONMENT:'none'}})
    assert.notEqual(run(join(link,'release.mjs'),'configure').status,0)
    assert.notEqual(run(join(link,'tests','hosted.mjs')).status,0)
  } finally { rmSync(link,{recursive:true,force:true}) }
})
