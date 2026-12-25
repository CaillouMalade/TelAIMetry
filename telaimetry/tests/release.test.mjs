import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {load} from 'js-yaml'
import {checkDispatch} from './hosted.mjs'
import {checkTag,manifest} from '../release.mjs'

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
  const sig=Buffer.from('untrusted comment: fixture').toString('base64')
  add('Telaimetry-arm64.dmg')
  add(win); add(win+'.sig',sig); add(mac)
  assert.throws(()=>manifest('0.2.0',dir))
  add(mac+'.sig',sig)
  const {platforms}=manifest('0.2.0',dir)
  assert.ok(platforms['windows-x86_64'].url.endsWith('/v0.2.0/'+win))
  assert.ok(platforms['darwin-aarch64'].url.endsWith('/v0.2.0/'+mac))
  assert.equal(platforms['darwin-aarch64'].signature,sig)
  add('session.xrk')
  assert.throws(()=>manifest('0.2.0',dir))
})
