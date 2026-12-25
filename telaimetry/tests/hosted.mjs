// These entry points never build or test on a developer's Mac.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync,realpathSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const repository='CaillouMalade/TelAIMetry'
export function checkDispatch(env,event,platform,arch,head) {
  assert.equal(env.GITHUB_ACTIONS,'true')
  assert.equal(env.RUNNER_ENVIRONMENT,'github-hosted')
  assert.equal(env.RUNNER_OS,'macOS')
  assert.equal(env.RUNNER_ARCH,'ARM64')
  assert.equal(platform,'darwin')
  assert.equal(arch,'arm64')
  assert.equal(env.GITHUB_REPOSITORY,repository)
  assert.match(head,/^[0-9a-f]{40}$/)
  assert.equal(env.GITHUB_SHA,head)
  assert.equal(env.GITHUB_WORKFLOW_SHA,head)

  assert.equal(event.repository.private,false)
  assert.equal(env.GITHUB_EVENT_NAME,'push')
  if(env.GITHUB_REF==='refs/heads/main') {
    // Read-only build job. Publishing requires separate local signing and review.
    assert.equal(event.ref,env.GITHUB_REF)
    assert.equal(event.after,head)
    assert.equal(event.repository.full_name,repository)
    assert.ok(env.GITHUB_ACTOR==='CaillouMalade'||env.GITHUB_ACTOR_ID==='335604065')
    assert.equal(env.GITHUB_WORKFLOW_REF,repository+'/.github/workflows/offline-signing.yml@refs/heads/main')
    return
  }
  assert.equal(env.GITHUB_RUN_ATTEMPT,'1')
  assert.equal(env.TAG_PROTECTED,'true')
  assert.equal(env.PUBLIC_RELEASE_APPROVED,'true')
  assert.equal(env.TELAIMETRY_PUBLIC,'true')
  assert.equal(event.repository.full_name,repository)

  assert.match(env.GITHUB_REF,/^refs\/tags\/v\d+\.\d+\.\d+$/)
  assert.equal(event.ref,env.GITHUB_REF)
  assert.equal(event.created,true)
  assert.equal(event.deleted,false)
  assert.equal(env.GITHUB_WORKFLOW_REF,repository+'/.github/workflows/telaimetry-release.yml@'+event.ref)
  assert.equal(env.FREE_ONLY,'true')
}

export function requireHosted() {
  const env=process.env
  assert.equal(env.RUNNER_ENVIRONMENT,'github-hosted','Use a hosted release build on GitHub Actions.')
  assert.equal(process.version,'v22.23.1')
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
  checkDispatch(env,JSON.parse(readFileSync(env.GITHUB_EVENT_PATH,'utf8')),
    process.platform,process.arch,git('rev-parse','HEAD'))
  assert.equal(git('status','--porcelain','--untracked-files=no'),'','Tracked source changed')
  assert.equal(git('ls-files','--others','--exclude-standard','--','telaimetry','src','tests','.github'),'','Unexpected build inputs')
}

// Compare real paths. Otherwise a linked checkout skips this guard with exit code 0.
if (process.argv[1]&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))) {
  if (process.platform==='darwin'||process.argv[2]!=='--if-mac') requireHosted()
}
