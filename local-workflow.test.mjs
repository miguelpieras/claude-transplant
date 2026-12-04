import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, writeFile, readFile, readdir, realpath, rm, stat, symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import childProcess, {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {syncBuiltinESMExports} from 'node:module'
import {accountIdentity, accounts, cloudClient, layout, resolveDesktopProfile, signedIn} from './transplant.js'
import {collection, selectSource, planLocal, moveRecords, recoverLocal, resumeReason, runLocal, assertDesktopStopped, readLocalProfile, rememberLocalProfile, localProfileMismatch} from './local-workflow.mjs'

const uuid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const name=n=>`local_${uuid(n)}.json`
const hash=value=>createHash('sha256').update(value).digest('hex')
const put=async(file,value)=>{await mkdir(path.dirname(file),{recursive:true});await writeFile(file,JSON.stringify(value)+'\n')}
const get=async file=>JSON.parse(await readFile(file,'utf8'))
const stopped=async()=>{}

async function fixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'transplant-test-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const paths={home:root,state:path.join(root,'state'),records:path.join(root,'records'),pool:path.join(root,'pool'),desktop:layout(root).desktop}
  const from={account:uuid(1),org:uuid(2),label:'source@example.com · Personal Max',identityKnown:true,personal:true,active:false}
  const to={account:uuid(3),org:uuid(4),label:'target@example.com · Personal Max',identityKnown:true,personal:true,active:true}
  const src=path.join(paths.records,from.account,from.org),dst=path.join(paths.records,to.account,to.org)
  for(const dir of [src,dst,paths.state,paths.pool])await mkdir(dir,{recursive:true})
  await put(paths.desktop,{})
  const original=[]
  for(let n=10;n<13;n++){
    const data={sessionId:name(n).slice(0,-5),cliSessionId:uuid(n+100),title:`Conversation ${n}`,lastActivityAt:Date.now(),...(n===11?{scheduledTaskId:'deleted-routine'}:{}),...(n===12?{forkedFromSessionId:uuid(300)}:{})}
    await put(path.join(src,name(n)),data)
    original.push(await readFile(path.join(src,name(n)),'utf8'))
  }
  await put(path.join(dst,name(20)),{sessionId:name(20).slice(0,-5),cliSessionId:uuid(120),title:'Pre-existing destination conversation'})
  const history=path.join(paths.pool,'project',`${uuid(110)}.jsonl`)
  await put(history,{type:'user',timestamp:new Date().toISOString(),message:{content:'Continue existing work'}})
  const sidecar=path.join(paths.pool,'project',uuid(110),'tasks','result.txt')
  await mkdir(path.dirname(sidecar),{recursive:true});await writeFile(sidecar,'existing result\n')
  await selectSource(paths,`${from.account}/${from.org}`,{allAccounts:[from,to]})
  const plan=await planLocal(paths,{allAccounts:[from,to]})
  return {paths,from,to,src,dst,plan,original,history,sidecar}
}

test('identity uses chat memberships and distinguishes Max from Team',()=>{
  const identity=accountIdentity({account:uuid(1),email:'new@example.com',organizations:[
    {org:uuid(2),name:'Personal organization',capabilities:['chat','claude_max']},
    {org:uuid(3),name:'Company',capabilities:['chat','raven']},
    {org:uuid(4),name:'API',capabilities:['api']}
  ]})
  assert.deepEqual(identity.organizations,[{org:uuid(2),label:'Personal Max',personal:true},{org:uuid(3),label:'Company',personal:false}])
  assert.throws(()=>accountIdentity({account:uuid(1),email:'unknown',organizations:[]}),/verified/)
})

test('account verification receives the identity fetched from Claude',async t=>{
  const selected={account:uuid(1),org:uuid(2),state:'known'}
  const requested=[]
  t.mock.method(globalThis,'fetch',async url=>{
    const endpoint=new URL(url).pathname
    requested.push(endpoint)
    if(endpoint==='/api/account')return Response.json({uuid:selected.account,email_address:'personal@example.com'})
    assert.equal(endpoint,'/api/organizations')
    return Response.json([{uuid:selected.org,capabilities:['chat','claude_max']},{uuid:uuid(3),name:'Company',capabilities:['chat','raven']}])
  })
  const client=await cloudClient({},selected,{active:selected,cookies:new Map([['sessionKey','fixture']]),userAgent:'fixture'})
  const verified=accountIdentity(client.identity)
  assert.equal(verified.email,'personal@example.com')
  assert.deepEqual(verified.organizations,[{org:selected.org,label:'Personal Max',personal:true},{org:uuid(3),label:'Company',personal:false}])
  assert.deepEqual(requested,['/api/account','/api/organizations'])
})

test('local workflow uses the running Desktop profile and keeps its state separate',async t=>{
  const f=await fixture(t), base=layout(f.paths.home)
  const custom=path.join(base.home,'repaired Claude')
  const exe=path.join(base.claudeApp,'Contents/MacOS/Claude')
  const [weekday,month,day,year,time]=new Date(Date.now()-60_000).toString().split(' ')
  const started=`${weekday} ${month} ${String(Number(day)).padStart(2)} ${time} ${year}`
  const processes=` 123 1 ${started}     ${exe}\n`
  const inspect=(flag='')=>args=>args.includes('-p')?`${started}     ${exe}${flag}\n`:processes
  await put(base.desktop,{lastKnownAccountUuid:f.from.account})
  await put(path.join(custom,'config.json'),{lastKnownAccountUuid:f.to.account})
  await mkdir(base.logs,{recursive:true})
  const date=new Date(Date.now()-30_000)
  const stamp=new Date(date.getTime()-date.getTimezoneOffset()*60_000).toISOString().slice(0,19).replace('T',' ')
  await writeFile(path.join(base.logs,'main.log'),`${stamp} [info] [LocalSessionManager] Initialization succeeded accountId=${f.to.account}, orgId=${f.to.org}\n`)
  const resolved=resolveDesktopProfile(base,inspect(` --user-data-dir=${custom} --other-flag`))
  assert.equal(resolved.records,path.join(resolved.profile,'claude-code-sessions'))
  assert.equal(resolved.cookies,path.join(resolved.profile,'Cookies'))
  assert.equal(resolved.pool,base.pool)
  assert.equal(path.dirname(resolved.state),path.join(base.state,'profiles'))
  const table=[{pid:123,started,executable:exe}]
  assert.equal((await signedIn(resolved,table)).account,f.to.account)
  assert.equal((await signedIn(base,table)).state,'unknown')
  assert.equal(resolveDesktopProfile(base,inspect()).state,base.state)
  assert.throws(()=>resolveDesktopProfile(base,inspect(` --user-data-dir=${custom} --user-data-dir=${custom}`)),/identify the Claude Desktop profile/)
})

test('planning follows the active Personal plan and refuses a Team plan',async t=>{
  const f=await fixture(t)
  assert.equal(f.plan.count,3);assert.equal(f.plan.moving,true)
  const same=await planLocal(f.paths,{allAccounts:[{...f.from,active:true},{...f.to,active:false}]})
  assert.equal(same.moving,false)
  await assert.rejects(planLocal(f.paths,{allAccounts:[f.from,{...f.to,personal:false}]}),/Personal Max or Pro/)
  for(const personal of [true,false]) {
    await assert.rejects(planLocal(f.paths,{allAccounts:[f.from,{...f.to,identityKnown:false,personal}]}),error=>{
      assert.match(error.message,/Could not verify your Claude account/)
      assert.doesNotMatch(error.message,/Select.*plan|not Personal/)
      return true
    })
  }
})

test('fresh setup requires an explicit source and does not need an old receipt',async t=>{
  const f=await fixture(t)
  await rm(path.join(f.paths.state,'local-workflow.json'))
  assert.equal(await collection(f.paths),null)
  assert.deepEqual(await planLocal(f.paths,{allAccounts:[f.from,f.to]}),{setup:true})
  assert.deepEqual(await readdir(f.paths.state),['local-profile.json'])
  await assert.rejects(selectSource(f.paths,'unknown',{allAccounts:[f.from,f.to]}),/Select a source/)
  await selectSource(f.paths,`${f.from.account}/${f.from.org}`,{allAccounts:[f.from,f.to]})
  assert.equal((await planLocal(f.paths,{allAccounts:[f.from,f.to]})).count,3)
  assert.deepEqual((await readdir(f.paths.state)).sort(),['local-profile.json','local-workflow.json'])
})

test('move-only planning omits continuation requests and keeps the same account token',async t=>{
  const f=await fixture(t)
  assert(f.plan.resume.length>0)
  const plan=await planLocal(f.paths,{allAccounts:[f.from,f.to],includeResume:false})
  assert.deepEqual(plan.resume,[])
  assert.equal(plan.token,f.plan.token)
  await moveRecords(f.paths,plan,{checkStopped:stopped})
  assert.deepEqual((await collection(f.paths)).resume,[])
  const output=[]
  await runLocal(f.paths,'local-status',null,row=>output.push(row))
  assert.deepEqual(output,[{rows:[]}])
})

test('unreadable records stop a plan before any move',async t=>{
  const f=await fixture(t)
  await assert.rejects(planLocal(f.paths,{allAccounts:[{...f.from,unreadable:[{file:'broken.json'}]},f.to]}),/unreadable/)
  await assert.rejects(selectSource(f.paths,`${f.from.account}/${f.from.org}`,{allAccounts:[{...f.from,taskError:'invalid JSON'},f.to]}),/unreadable/)
})

test('new source conversations join the saved collection',async t=>{
  const f=await fixture(t)
  await put(path.join(f.src,name(31)),{sessionId:name(31).slice(0,-5),cliSessionId:uuid(131)})
  const plan=await planLocal(f.paths,{allAccounts:[f.from,f.to]})
  assert.equal(plan.count,4);assert(plan.records.includes(name(31)))
})

async function savedProfile(f) {
  const profile=path.join(f.paths.home,'saved Claude')
  await put(path.join(profile,'config.json'),{})
  const paths={...f.paths,baseState:f.paths.state,profile,profileId:hash(profile),
    state:path.join(f.paths.state,'profiles',hash(profile)),desktop:path.join(profile,'config.json'),records:path.join(profile,'claude-code-sessions')}
  await put(path.join(paths.records,f.from.account,f.from.org,name(40)),{sessionId:name(40).slice(0,-5),cliSessionId:uuid(140)})
  return paths
}

test('a saved profile blocks a stale default collection before account reads or any move',async t=>{
  const f=await fixture(t),saved=await savedProfile(f),events=[]
  await rememberLocalProfile(saved)
  const before=await readFile(path.join(f.paths.state,'local-workflow.json'),'utf8')
  const pin=await readFile(path.join(f.paths.state,'local-profile.json'),'utf8')
  const mismatch=await planLocal(f.paths)
  assert.deepEqual(mismatch,{profileMismatch:true,savedProfile:await realpath(saved.profile),currentProfile:await realpath(path.dirname(f.paths.desktop))})
  let planned=false,quit=false
  for(const moving of [true,false]) {
    await assert.rejects(runLocal(f.paths,'local-move',f.plan.token,row=>events.push(row),{io:{
      plan:async()=>{planned=true;return {...f.plan,moving}},quitDesktop:async()=>{quit=true}
    }}),/different profile/)
  }
  await assert.rejects(runLocal(f.paths,'local-status',null,row=>events.push(row)),/different profile/)
  assert.equal(planned,false);assert.equal(quit,false);assert.deepEqual(events,[])
  assert.equal(await readFile(path.join(f.paths.state,'local-workflow.json'),'utf8'),before)
  assert.equal(await readFile(path.join(f.paths.state,'local-profile.json'),'utf8'),pin)
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8'))),f.original)
})

test('explicit source selection changes the saved profile and canonical aliases match',async t=>{
  const f=await fixture(t),saved=await savedProfile(f)
  await selectSource(saved,`${f.from.account}/${f.from.org}`,{allAccounts:[f.from,f.to]})
  assert.equal((await readLocalProfile(f.paths)).profile,await realpath(saved.profile))
  assert.equal(await localProfileMismatch(saved),null)
  const alias=path.join(f.paths.home,'profile alias')
  await symlink(saved.profile,alias)
  assert.equal(await localProfileMismatch({...saved,profile:alias}),null)
  await selectSource(f.paths,`${f.from.account}/${f.from.org}`,{allAccounts:[f.from,f.to]})
  assert.equal(await localProfileMismatch(f.paths),null)
  assert.equal((await readLocalProfile(saved)).profile,await realpath(path.dirname(f.paths.desktop)))
})

test('missing and invalid saved profile markers cannot start a restore',async t=>{
  const f=await fixture(t),marker=path.join(f.paths.state,'local-profile.json')
  await rm(marker)
  assert.equal(await readLocalProfile(f.paths),null)
  await assert.rejects(runLocal(f.paths,'local-open-profile',null,()=>{}),/No different saved/)
  for(const value of ['{invalid','null','{}',JSON.stringify({version:1,profile:'relative'}),JSON.stringify({version:1,profile:path.join(f.paths.home,'missing')})]) {
    await writeFile(marker,value)
    await assert.rejects(planLocal(f.paths),/profile/i)
    await assert.rejects(runLocal(f.paths,'local-open-profile',null,()=>{}),/profile/i)
  }
  const saved=await savedProfile(f)
  await rememberLocalProfile(saved)
  await rm(saved.desktop)
  await assert.rejects(planLocal(f.paths),/profile is missing/)
})

test('a failed saved-profile write restores the previous source selection',async t=>{
  const f=await fixture(t),before=await collection(f.paths),marker=path.join(f.paths.state,'local-profile.json')
  await rm(marker);await mkdir(marker)
  await assert.rejects(selectSource(f.paths,`${f.to.account}/${f.to.org}`,{allAccounts:[f.from,f.to]}))
  assert.deepEqual(await collection(f.paths),before)
})

test('open saved profile checks workers and retains record and collection bytes',async t=>{
  const f=await fixture(t),saved=await savedProfile(f),events=[],calls=[]
  await rememberLocalProfile(saved)
  const files=[path.join(f.paths.state,'local-workflow.json'),path.join(f.paths.state,'local-profile.json'),path.join(f.src,name(10)),path.join(saved.records,f.from.account,f.from.org,name(40))]
  const before=await Promise.all(files.map(file=>readFile(file,'utf8')))
  await runLocal(f.paths,'local-open-profile',null,row=>events.push(row),{io:{
    quitDesktop:async paths=>{assert.equal(paths,f.paths);calls.push('quit')},
    checkStopped:async(_paths,rows)=>{calls.push('workers');assert(rows.some(row=>row.data.cliSessionId===uuid(110)));assert(rows.some(row=>row.data.cliSessionId===uuid(140)))},
    openDesktop:async paths=>{calls.push('open');assert.equal(paths.profile,await realpath(saved.profile));assert.equal(paths.desktop,await realpath(saved.desktop))}
  }})
  assert.deepEqual(calls,['quit','workers','open'])
  assert.deepEqual(events,[{opened:true,profile:await realpath(saved.profile)}])
  assert.deepEqual(await Promise.all(files.map(file=>readFile(file,'utf8'))),before)
})

test('open saved profile restores the old profile after quit or worker failure',async t=>{
  const f=await fixture(t),saved=await savedProfile(f)
  await rememberLocalProfile(saved)
  const calls=[]
  await assert.rejects(runLocal(f.paths,'local-open-profile',null,()=>{assert.fail('No success result expected')},{io:{
    quitDesktop:async()=>{calls.push('quit');throw Error('An open dialog stopped quit')},
    checkStopped:async()=>calls.push('workers'),openDesktop:async paths=>{assert.equal(paths,f.paths);calls.push('restore')}
  }}),/open dialog/)
  assert.deepEqual(calls,['quit','restore'])
  calls.length=0
  await assert.rejects(runLocal(f.paths,'local-open-profile',null,()=>{assert.fail('No success result expected')},{io:{
    quitDesktop:async()=>calls.push('quit'),
    checkStopped:async()=>{calls.push('workers');throw Error('A worker is still running')},
    openDesktop:async paths=>{assert.equal(paths,f.paths);calls.push('restore')}
  }}),/worker is still running/)
  assert.deepEqual(calls,['quit','workers','restore'])
})

test('a successful move remembers its profile after Desktop gets a new process identity',async t=>{
  const f=await fixture(t),base=layout(f.paths.home),events=[]
  let pid=123
  const started='Thu Nov 12 10:00:00 2026',executable=path.join(base.claudeApp,'Contents/MacOS/Claude')
  t.mock.method(childProcess,'spawnSync',(_command,args)=>({status:0,stdout:args.includes('-p')?`${started} ${executable}\n`:`${pid} 1 ${started} ${executable}\n`}))
  syncBuiltinESMExports()
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()})
  f.paths.desktopInstance=resolveDesktopProfile(base).desktopInstance
  await runLocal(f.paths,'local-move',f.plan.token,row=>events.push(row),{io:{
    plan:async()=>f.plan,quitDesktop:async()=>{},checkStopped:stopped,openDesktop:async()=>{pid++}
  }})
  assert.notEqual(resolveDesktopProfile(base).desktopInstance,f.paths.desktopInstance)
  assert.equal(events.at(-1).done,true)
  assert.equal(events.at(-1).ok,true)
  assert.equal((await readLocalProfile(f.paths)).profile,await realpath(path.dirname(f.paths.desktop)))
})

test('new active accounts appear before they have a session directory',async t=>{
  const f=await fixture(t)
  const paths={...f.paths,claudeApp:'/Applications/Claude.app',desktop:path.join(f.paths.home,'desktop.json'),logs:path.join(f.paths.home,'logs'),login:path.join(f.paths.home,'.claude.json'),switchAccounts:path.join(f.paths.home,'switch'),backups:path.join(f.paths.home,'backups'),agentSessions:path.join(f.paths.home,'agent')}
  await rm(f.dst,{recursive:true})
  await put(paths.desktop,{lastKnownAccountUuid:f.to.account})
  const identity={email:'new@example.com',checkedAt:new Date().toISOString(),organizations:[{org:f.to.org,label:'Personal Max',personal:true}]}
  await put(path.join(paths.state,'identities.json'),{accounts:{[f.to.account]:identity}})
  await mkdir(paths.logs)
  await writeFile(path.join(paths.logs,'main.log'),`${new Date(Date.now()-4*3600_000).toISOString().slice(0,19).replace('T',' ')} [info] [LocalSessionManager] Initialization succeeded accountId=${f.to.account}, orgId=${f.to.org}\n`)
  const processes=[{executable:'/Applications/Claude.app/Contents/MacOS/Claude',started:new Date(Date.now()-24*3600_000).toISOString()}]
  const list=await accounts(paths,processes)
  const active=list.filter(row=>row.active)
  assert.equal(active.length,1);assert.equal(active[0].email,'new@example.com');assert.equal(active[0].orgName,'Personal Max');assert.equal(active[0].sessions.length,0)
  assert.equal(active[0].identityKnown,true)
  identity.checkedAt=new Date(Date.now()-6*60_000).toISOString()
  await put(path.join(paths.state,'identities.json'),{accounts:{[f.to.account]:identity}})
  assert.equal((await accounts(paths,processes)).find(row=>row.active).identityKnown,false)
})

test('resume verification requires activity and reports a missing or changed destination record',async t=>{
  const f=await fixture(t)
  await moveRecords(f.paths,f.plan,{checkStopped:stopped})
  const group=await collection(f.paths)
  group.lastResumeAt='2000-01-01T00:00:00.000Z'
  await put(path.join(f.paths.state,'local-workflow.json'),group)
  await put(f.history,{type:'assistant',timestamp:new Date().toISOString(),message:{content:[{type:'tool_use',name:'Read'}]}})
  let output
  const check=async()=>{await runLocal(f.paths,'local-status',null,row=>{output=row});return output.rows[0]}
  assert.equal((await check()).activity,true)
  assert.equal((await check()).error,null)
  await rm(path.join(f.dst,name(10)))
  assert.match((await check()).error,/record is missing/)
  await put(path.join(f.dst,name(10)),{cliSessionId:uuid(999)})
  assert.match((await check()).error,/identity changed/)
})

test('move retains exact records, missing-history records, orphan metadata and existing destination data',async t=>{
  const f=await fixture(t)
  const before=await Promise.all([f.history,f.sidecar,path.join(f.dst,name(20))].map(file=>readFile(file,'utf8')))
  const inode=(await stat(path.join(f.src,name(10)))).ino
  assert.deepEqual(await moveRecords(f.paths,f.plan,{checkStopped:stopped}),{moved:3})
  assert.equal((await stat(path.join(f.dst,name(10)))).ino,inode)
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.dst,name(n)),'utf8'))),f.original)
  assert.deepEqual(await Promise.all([f.history,f.sidecar,path.join(f.dst,name(20))].map(file=>readFile(file,'utf8'))),before)
  assert.deepEqual((await readdir(f.src)).filter(n=>n.startsWith('local_')),[])
  assert.equal((await collection(f.paths)).current.account,f.to.account)
  await put(path.join(f.dst,name(30)),{sessionId:name(30).slice(0,-5),cliSessionId:uuid(130)})
  const next=await planLocal(f.paths,{allAccounts:[{...f.to,active:false},{...f.from,active:true}]})
  assert.equal(next.count,4);assert(!next.records.includes(name(20)))
  await moveRecords(f.paths,next,{checkStopped:stopped})
  assert.deepEqual((await readdir(f.dst)).filter(n=>n.startsWith('local_')),[name(20)])
})

test('local move ignores failed project captures and keeps shared history unchanged',async t=>{
  for(const projectState of ['{invalid old project state',JSON.stringify({version:1,lastBatch:'/missing/failed-project-capture'})]) {
    const f=await fixture(t),stateFile=path.join(f.paths.state,'account-projects.json')
    await writeFile(stateFile,projectState,{mode:0o600})
    const files=[f.history,f.sidecar,path.join(f.dst,name(20))]
    const before=await Promise.all(files.map(file=>readFile(file,'utf8')))
    const events=[],desktop=[]
    await runLocal(f.paths,'local-move',f.plan.token,row=>events.push(row),{io:{
      plan:()=>planLocal(f.paths,{allAccounts:[f.from,f.to]}),
      quitDesktop:async()=>desktop.push('close'),
      checkStopped:stopped,
      openDesktop:async()=>desktop.push('open')
    }})
    assert.deepEqual(desktop,['close','open'])
    assert.deepEqual(events.at(-1),{done:true,ok:true,moved:3,resume:f.plan.resume,target:f.plan.to})
    assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.dst,name(n)),'utf8'))),f.original)
    assert.deepEqual(await Promise.all(files.map(file=>readFile(file,'utf8'))),before)
    assert.equal(await readFile(stateFile,'utf8'),projectState)
    assert.equal((await collection(f.paths)).current.account,f.to.account)
    assert.deepEqual((await readdir(f.src)).filter(n=>n.startsWith('local_')),[])
    assert(!((await readdir(f.paths.state)).includes('local-workflow-pending.json')))
  }
})

test('a move keeps destination copies of matching conversations and reports the records that moved',async t=>{
  const f=await fixture(t),events=[],desktop=[]
  const first=await get(path.join(f.src,name(10)))
  const missingHistory=await get(path.join(f.src,name(11)))
  const alias=await get(path.join(f.src,name(12)))
  delete missingHistory.cliSessionId
  await put(path.join(f.src,name(11)),{...missingHistory,transcriptUnavailable:true})
  const duplicates=[
    [name(10),{...first,isArchived:true}],
    [name(11),{...missingHistory,cliSessionId:uuid(111)}],
    [name(21),{...alias,sessionId:name(21).slice(0,-5)}]
  ]
  for (const [file,data] of duplicates) await put(path.join(f.dst,file),data)
  await put(path.join(f.src,name(30)),{sessionId:name(30).slice(0,-5),cliSessionId:uuid(130),lastActivityAt:Date.now(),error:'Weekly limit reached'})
  const group=await collection(f.paths),destination=`${f.to.account}/${f.to.org}`
  group.preserve[destination]=[name(20)]
  await put(path.join(f.paths.state,'local-workflow.json'),group)
  const sourceCopies=await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8')))

  const plan=()=>planLocal(f.paths,{allAccounts:[f.from,f.to]})
  const preview=await plan()
  assert.equal(preview.count,1)
  assert.deepEqual(preview.alreadyPresent,[name(10),name(11),name(12)])
  assert.deepEqual(preview.resume.map(item=>item.recordId),[name(30).slice(0,-5)])
  await runLocal(f.paths,'local-move',preview.token,row=>events.push(row),{io:{
    plan,quitDesktop:async()=>desktop.push('close'),checkStopped:stopped,openDesktop:async()=>desktop.push('open')
  }})
  assert.deepEqual(desktop,['close','open'])
  assert.deepEqual(events.at(-1),{done:true,ok:true,moved:1,alreadyPresent:3,resume:preview.resume,target:preview.to})
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8'))),sourceCopies)
  for (const [file,data] of duplicates) assert.deepEqual(await get(path.join(f.dst,file)),data)
  assert.deepEqual((await collection(f.paths)).records,[name(30)])
  const next=await planLocal(f.paths,{allAccounts:[{...f.to,active:false},{...f.from,active:true}]})
  assert.deepEqual(next.records,[name(30)])
})

test('when every conversation is already present, the move leaves Claude open',async t=>{
  const f=await fixture(t),events=[]
  for (const n of [10,11,12]) await writeFile(path.join(f.dst,name(n)),f.original[n-10])
  const plan=()=>planLocal(f.paths,{allAccounts:[f.from,f.to]})
  const preview=await plan()
  assert.equal(preview.count,0)
  const before=await collection(f.paths)
  await runLocal(f.paths,'local-move',preview.token,row=>events.push(row),{io:{plan,quitDesktop:()=>assert.fail('Claude should stay open')}})
  assert.deepEqual(events,[{done:true,ok:true,moved:0,alreadyPresent:3,resume:[],target:preview.to}])
  assert.deepEqual(await collection(f.paths),before)
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8'))),f.original)
})

for(const collision of ['filename','different transcript','invalid alias','deleted'])test(`refuses ${collision} collision before moving any record`,async t=>{
  const f=await fixture(t)
  if(collision==='filename')await put(path.join(f.dst,name(10)),{unrelated:true})
  if(collision==='different transcript')await put(path.join(f.dst,name(10)),{sessionId:name(10).slice(0,-5),cliSessionId:uuid(999)})
  if(collision==='invalid alias')await put(path.join(f.dst,name(21)),{cliSessionId:uuid(110)})
  if(collision==='deleted')await writeFile(path.join(f.dst,`deleted_${uuid(10)}`),'')
  const before=await readdir(f.dst)
  await assert.rejects(planLocal(f.paths,{allAccounts:[f.from,f.to]}),/Destination collision/)
  await assert.rejects(moveRecords(f.paths,f.plan,{checkStopped:stopped}),/Destination collision/)
  assert.deepEqual(await readdir(f.dst),before)
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8'))),f.original)
})

test('a match that appears after approval stops the move',async t=>{
  const f=await fixture(t),desktop=[]
  await assert.rejects(runLocal(f.paths,'local-move',f.plan.token,()=>{},{io:{
    plan:async()=>f.plan,
    quitDesktop:async()=>{
      desktop.push('close')
      await writeFile(path.join(f.dst,name(10)),f.original[0])
    },
    checkStopped:stopped,openDesktop:async()=>desktop.push('open')
  }}),/conversations on the destination changed/)
  assert.deepEqual(desktop,['close','open'])
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8'))),f.original)
})

test('a stale worker registration whose PID another user reused does not block a move',async t=>{
  const f=await fixture(t)
  t.mock.method(childProcess,'spawnSync',()=>({status:0,stdout:'1 /sbin/launchd\n'}))
  syncBuiltinESMExports()
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()})
  const rows=[{data:{cliSessionId:uuid(110),title:'Conversation 10'}}]
  const register=pid=>put(path.join(f.paths.home,'.claude/sessions',`${pid}.json`),{pid,sessionId:uuid(110),cwd:'/Users/example/project'})
  assert.throws(()=>process.kill(1,0),{code:'EPERM'},'launchd must belong to another user')
  await register(1)
  await assertDesktopStopped(f.paths,rows)
  await register(process.pid)
  await assert.rejects(assertDesktopStopped(f.paths,rows),/external Claude worker still uses Conversation 10/)
})

test('a failed move restores the source and leaves history unchanged',async t=>{
  const f=await fixture(t),history=await readFile(f.history,'utf8')
  await assert.rejects(moveRecords(f.paths,f.plan,{checkStopped:stopped,afterRecord:()=>{throw Error('simulated failure')}}),/simulated failure/)
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8'))),f.original)
  assert.deepEqual(await readdir(f.dst),[name(20)])
  assert.equal(await readFile(f.history,'utf8'),history)
  assert.equal((await collection(f.paths)).current.account,f.from.account)
})

test('disabled scheduled tasks and their retry state stay disabled and intact',async t=>{
  const f=await fixture(t)
  const task={id:'retained',enabled:false,notifySessionId:name(10).slice(0,-5)}
  await put(path.join(f.src,'scheduled-tasks.json'),{scheduledTasks:[task],recordedSkips:{retained:['one']},runRetries:{retained:{attempt:1}}})
  await put(path.join(f.dst,'scheduled-tasks.json'),{scheduledTasks:[{id:'other',enabled:false}],runRetries:{other:{attempt:2}}})
  await moveRecords(f.paths,f.plan,{checkStopped:stopped})
  const target=await get(path.join(f.dst,'scheduled-tasks.json'))
  assert.deepEqual(target.scheduledTasks,[{id:'other',enabled:false},task])
  assert.deepEqual(target.recordedSkips,{retained:['one']})
  assert.deepEqual(target.runRetries,{other:{attempt:2},retained:{attempt:1}})
  assert.deepEqual((await get(path.join(f.src,'scheduled-tasks.json'))).scheduledTasks,[])
})

test('a destination match cannot split a scheduled task from its run',async t=>{
  const f=await fixture(t),sourceFile=path.join(f.src,'scheduled-tasks.json')
  const tasks={scheduledTasks:[{id:'deleted-routine',enabled:false,notifySessionId:name(10).slice(0,-5)}]}
  await put(sourceFile,tasks)
  for (const n of [10,11]) {
    await writeFile(path.join(f.dst,name(n)),f.original[n-10])
    const plan=await planLocal(f.paths,{allAccounts:[f.from,f.to]})
    await assert.rejects(moveRecords(f.paths,plan,{checkStopped:stopped}),/scheduled-task/)
    assert.deepEqual(await get(sourceFile),tasks)
    assert.deepEqual(await Promise.all([10,11,12].map(i=>readFile(path.join(f.src,name(i)),'utf8'))),f.original)
    await rm(path.join(f.dst,name(n)))
  }
})

async function crash(f) {
  const code=`import {moveRecords} from ${JSON.stringify(new URL('./local-workflow.mjs',import.meta.url).href)};await moveRecords(JSON.parse(process.argv[1]),JSON.parse(process.argv[2]),{checkStopped:async()=>{},afterRecord:()=>process.exit(99)})`
  const result=spawnSync(process.execPath,['--input-type=module','-e',code,JSON.stringify(f.paths),JSON.stringify(f.plan)],{encoding:'utf8'})
  assert.equal(result.status,99,result.stderr)
}

test('recovery after abrupt exit puts every record back before a retry',async t=>{
  const f=await fixture(t)
  await crash(f)
  assert((await readdir(f.dst)).includes(name(10)))
  const pending=await planLocal(f.paths,{allAccounts:[f.from,f.to]})
  assert.equal(pending.recovery,true)
  await assert.rejects(selectSource(f.paths,`${f.from.account}/${f.from.org}`,{allAccounts:[f.from,f.to]}),/Recover/)
  await recoverLocal(f.paths,{checkStopped:stopped})
  assert.deepEqual(await Promise.all([10,11,12].map(n=>readFile(path.join(f.src,name(n)),'utf8'))),f.original)
  await moveRecords(f.paths,f.plan,{checkStopped:stopped})
  assert.equal((await collection(f.paths)).current.account,f.to.account)
})

test('recovery retries a move without changing a destination copy',async t=>{
  const f=await fixture(t),events=[]
  const duplicate={...JSON.parse(f.original[1]),isArchived:true}
  await put(path.join(f.dst,name(11)),duplicate)
  const plan=()=>planLocal(f.paths,{allAccounts:[f.from,f.to]})
  await crash({...f,plan:await plan()})
  const pending=await plan()
  assert.equal(pending.recovery,true)
  assert.equal(pending.count,2)
  assert.deepEqual(pending.alreadyPresent,[name(11)])
  await runLocal(f.paths,'local-move',pending.token,row=>events.push(row),{io:{
    plan,quitDesktop:stopped,checkStopped:stopped,openDesktop:stopped
  }})
  assert.equal(events.at(-1).moved,2)
  assert.equal(events.at(-1).alreadyPresent,1)
  assert.equal(await readFile(path.join(f.src,name(11)),'utf8'),f.original[1])
  assert.deepEqual(await get(path.join(f.dst,name(11))),duplicate)
})

test('recovery refuses changed data after an abrupt exit',async t=>{
  const f=await fixture(t)
  await crash(f)
  await put(path.join(f.dst,name(10)),{changed:true})
  await assert.rejects(recoverLocal(f.paths,{checkStopped:stopped}),/record changed/)
  assert.deepEqual(await get(path.join(f.dst,name(10))),{changed:true})
})

for(const phase of ['target-written','both-written'])test(`scheduled-task recovery after ${phase} preserves disabled status and prior maps`,async t=>{
  const f=await fixture(t)
  const task={id:'retained',enabled:false,notifySessionId:name(10).slice(0,-5)}
  const other={id:'other',enabled:false}
  const source={scheduledTasks:[task,other],recordedSkips:{retained:['one'],other:['two']},runRetries:{retained:{attempt:1}}}
  const target={scheduledTasks:[]}
  await put(path.join(f.src,'scheduled-tasks.json'),source)
  await put(path.join(f.dst,'scheduled-tasks.json'),target)
  await crash(f)
  await put(path.join(f.dst,'scheduled-tasks.json'),{scheduledTasks:[task],recordedSkips:{retained:['one']},runRetries:{retained:{attempt:1}}})
  if(phase==='both-written')await put(path.join(f.src,'scheduled-tasks.json'),{scheduledTasks:[other],recordedSkips:{other:['two']},runRetries:{}})
  await recoverLocal(f.paths,{checkStopped:stopped})
  assert.deepEqual(await get(path.join(f.src,'scheduled-tasks.json')),source)
  assert.deepEqual(await get(path.join(f.dst,'scheduled-tasks.json')),target)
})

test('resume selection excludes finished work and user decisions',()=>{
  const record={cliSessionId:uuid(10),lastActivityAt:Date.now()}
  const request=[{type:'user',message:{content:'Continue'}}]
  const finished=[{type:'assistant',message:{stop_reason:'end_turn',content:[{type:'text',text:'Done'}]}}]
  assert.equal(resumeReason(record,request),'Unanswered request')
  assert.equal(resumeReason(record,finished),null)
  assert.equal(resumeReason({...record,postTurnSummary:{needs_action:'Please approve'}},request),null)
  assert.equal(resumeReason({...record,isArchived:true},request),null)
  assert.equal(resumeReason({...record,scheduledTaskId:'routine'},request),null)
  assert.equal(resumeReason({...record,lastActivityAt:1},request),null)
  assert.equal(resumeReason({...record,error:'Rate limit reached'},request),'Usage limit reached')
})

test('resume selection catches a task result that a Desktop quit left in the queue',()=>{
  const record={cliSessionId:uuid(10),lastActivityAt:Date.now()}
  const waiting={type:'assistant',message:{stop_reason:'end_turn',content:[{type:'text',text:'The tests run in the background.'}]}}
  const notice='<task-notification>\n<task-id>b1</task-id>\n<status>killed</status>\n</task-notification>'
  const queued={type:'queue-operation',operation:'enqueue',content:notice}
  assert.equal(resumeReason(record,[waiting,{type:'system'},queued]),'Pending task result')
  assert.equal(resumeReason(record,[waiting,queued,{type:'queue-operation',operation:'dequeue'}]),null)
  assert.equal(resumeReason(record,[waiting,queued,{type:'queue-operation',operation:'remove',content:notice}]),null)
  assert.equal(resumeReason(record,[queued,{type:'queue-operation',operation:'dequeue'},waiting]),null)
})

test('limit retry selects recent usage errors and preserves the current account',async t=>{
  const f=await fixture(t)
  const active=[{...f.from,active:true},{...f.to,active:false}]
  for(const [n,error,extra] of [
    [30,"You've hit your session limit · resets 5pm",{}],
    [31,"You've hit your weekly limit · resets Monday",{}],
    [32,'Rate limit reached',{}],
    [33,'API Error: 429 rate_limit_error',{}],
    [34,'Connection timeout',{}],
    [35,'Context window limit reached',{}],
    [36,'Cost budget limit reached',{}],
    [37,'Usage limit reached',{isArchived:true}],
    [38,'Usage limit reached',{scheduledTaskId:'routine'}],
    [39,'Usage limit reached',{postTurnSummary:{needs_action:'Approve the next step'}}],
    [40,'Usage limit reached',{lastActivityAt:Date.now()-25*3600_000}],
    [41,'',{}]
  ]) await put(path.join(f.src,name(n)),{sessionId:name(n).slice(0,-5),cliSessionId:uuid(n+100),title:`Conversation ${n}`,lastActivityAt:Date.now(),error,...extra})
  const before=await collection(f.paths)
  const regular=await planLocal(f.paths,{allAccounts:active})
  const limited=await planLocal(f.paths,{allAccounts:active,limitsOnly:true})
  assert.equal(regular.limitResumeCount,4)
  assert(regular.resume.length>limited.resume.length)
  assert.deepEqual(limited.resume.map(row=>row.recordId),[30,31,32,33].map(n=>name(n).slice(0,-5)))
  assert.equal(limited.token,regular.token)
  assert.equal(limited.moving,false)
  assert.deepEqual(limited.to,limited.from)
  await assert.rejects(planLocal(f.paths,{allAccounts:[f.from,f.to],limitsOnly:true}),/No records were moved/)
  await put(path.join(f.paths.state,'local-workflow-pending.json'),{...regular,records:[]})
  await assert.rejects(planLocal(f.paths,{allAccounts:active,limitsOnly:true}),/No records were moved/)
  assert.deepEqual(await collection(f.paths),before)
  for(let n=10;n<13;n++)assert.equal(await readFile(path.join(f.src,name(n)),'utf8'),f.original[n-10])
})

test('limit retry rejects unrelated commands and move-only mode',()=>{
  for(const args of [['accounts','--limits-only'],['local-move','--limits-only','--no-resume']]) {
    const result=spawnSync(process.execPath,['transplant.js',...args],{cwd:import.meta.dirname,encoding:'utf8'})
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/--limits-only requires local-plan or local-move without --no-resume/)
  }
})
