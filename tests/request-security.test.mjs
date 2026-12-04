import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import crypto from 'node:crypto'
import net from 'node:net'
import { z } from 'zod'
import { PGlite } from '@electric-sql/pglite'

function compile(file, imports={}, extra={}) {
  const exports={}
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true,jsx:ts.JsxEmit.ReactJSX}}).outputText,
    {exports,require:name=>{if(name in imports)return imports[name];throw Error('Missing test import '+name)},AbortSignal,URL,console,...extra})
  return exports
}
const migration=fs.readFileSync('supabase/migrations/20261204180843_request_security.sql','utf8')
async function database() {
  const db=new PGlite()
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls;')
  await db.exec(migration)
  return db
}
const ip='a'.repeat(64),identity='b'.repeat(64)
async function consume(db,kind='login',i=ip,id=identity) {
  return (await db.query('select public.consume_request_rate_limit($1,$2,$3) as result',[kind,i,id])).rows[0].result
}
test('SQL limits allow five login attempts, block the sixth and reset after cooldown',async()=>{
  const db=await database();try{
    await db.exec('set role service_role')
    const results=await Promise.all(Array.from({length:8},()=>consume(db)))
    assert.equal(results.filter(r=>r.allowed).length,5)
    assert.equal(results[5].retry_after_seconds>0,true)
    await db.exec("update public.request_rate_limits set window_started_at=now()-interval '16 minutes'")
    assert.equal((await consume(db)).allowed,true)
  }finally{await db.close()}
})
test('SQL IP limit stops rotating email identities, and contact has a separate three-message allowance',async()=>{
  const db=await database();try{
    for(let n=0;n<30;n++)assert.equal((await consume(db,'login',ip,crypto.createHash('sha256').update(String(n)).digest('hex'))).allowed,true)
    assert.equal((await consume(db,'login',ip,'c'.repeat(64))).allowed,false)
    for(let n=0;n<3;n++)assert.equal((await consume(db,'contact')).allowed,true)
    assert.equal((await consume(db,'contact')).allowed,false)
    assert.equal((await consume(db,'contact','d'.repeat(64))).allowed,true)
  }finally{await db.close()}
})
test('Public and signed-in callers cannot read or reset limiter counters or execute its RPC',async()=>{
  const db=await database();try{
    for(const role of ['anon','authenticated']){
      await db.exec('set role '+role)
      await assert.rejects(consume(db),/permission denied/)
      await assert.rejects(db.query('select * from public.request_rate_limits'),/permission denied/)
      await assert.rejects(db.query('delete from public.request_rate_limits'),/permission denied/)
      await db.exec('reset role')
    }
  }finally{await db.close()}
})
function limiterFixture({ipHeader='203.0.113.10',response={data:{allowed:true}},throws=false}={}) {
  let args,calls=0
  const api=compile('lib/request-rate-limit.ts',{
    'node:crypto':crypto,'node:net':net,
    'next/headers':{headers:async()=>new Headers({'x-vercel-forwarded-for':ipHeader,'x-forwarded-for':'attacker-controlled'})},
    '@/lib/short-request':{boundedFetch:()=>()=>{}},
    '@/lib/supabase/admin':{createAdminClient:()=>({rpc:async(name,value)=>{calls++;args={name,...value};if(throws)throw Error('offline');return response}})},
  },{process:{env:{VERCEL:'1',NODE_ENV:'production',SUPABASE_SERVICE_ROLE_KEY:'test-only-key'}},Headers})
  return {api,get args(){return args},get calls(){return calls}}
}
test('Server limiter uses trusted edge IP, normalizes email, hashes identifiers and fails closed',async()=>{
  const f=limiterFixture();assert.equal(await f.api.checkRequestRateLimit('login',' USER@example.com '),null)
  assert.equal(f.args.p_ip_hash.length,64);assert.equal(f.args.p_identity_hash.length,64)
  const first=f.args.p_identity_hash;await f.api.checkRequestRateLimit('login','user@example.com');assert.equal(f.args.p_identity_hash,first)
  assert.equal(f.args.p_identity_hash.includes('example'),false)
  const missing=limiterFixture({ipHeader:''});assert.match(await missing.api.checkRequestRateLimit('login','a@b.test'),/could not verify/);assert.equal(missing.calls,0)
  assert.match(await limiterFixture({throws:true}).api.checkRequestRateLimit('login'),/temporarily unavailable/)
  assert.match(await limiterFixture({response:{data:{allowed:false,retry_after_seconds:61}}}).api.checkRequestRateLimit('contact'),/2 minutes/)
})
test('Both password login entry points stop before auth when rate limited',async()=>{
  let calls=0
  const api=compile('app/actions/auth.ts',{
    '@/lib/supabase/server':{createClient:()=>{calls++;throw Error('must not authenticate')}},
    '@/lib/supabase/admin':{},'@/lib/get-app-origin':{},'@/lib/uk-phone':{},'@/lib/auth-profile':{},'@/lib/signup-email':{},'next/navigation':{},
    '@/lib/request-rate-limit':{checkRequestRateLimit:async()=> 'Too many sign-in attempts.'},
  })
  const form=new FormData();form.set('email','user@example.test');form.set('password','test-password')
  assert.match((await api.signIn(form)).error,/Too many/)
  assert.match((await api.signInAsDriver(form)).error,/Too many/)
  assert.equal(calls,0)
})
test('Contact submissions reject malformed/oversize input and honeypots, respect throttling, and persist normalized messages',async()=>{
  let inserts=0,stored,blocked=false
  const schema=compile('lib/contact-form.ts',{zod:{z}})
  const api=compile('app/(public)/contact/actions.ts',{
    '@/lib/contact-form':schema,
    '@/lib/request-rate-limit':{checkRequestRateLimit:async()=>blocked?'Too many messages.':null},
    '@/lib/short-request':{boundedFetch:()=>()=>{}},
    '@/lib/supabase/admin':{createAdminClient:()=>({from:table=>{assert.equal(table,'contact_requests');return {insert:async row=>{inserts++;stored=row;return {error:null}}}}})},
  })
  const valid={firstName:' First ',lastName:' Last ',email:' user@example.test ',subject:' Support ',message:' Hello ',website:''}
  for(const payload of [null,{...valid,message:'x'.repeat(5001)},{...valid,website:'spam'},{...valid,email:42},{...valid,message:' '}])assert.ok((await api.submitContactForm(payload)).error)
  assert.equal(inserts,0);blocked=true;assert.match((await api.submitContactForm(valid)).error,/Too many/);assert.equal(inserts,0)
  blocked=false;assert.equal((await api.submitContactForm(valid)).error,undefined);assert.equal(inserts,1);assert.equal(stored.message,'Hello');assert.equal(stored.email,'user@example.test')
})
test('Stripe diagnostics enforce actual shared finance/suspension/MFA checks before reading payment data',async()=>{
  let role='admin',status='active',scopes=['finance'],mfa=false,aal='aal2',reads=0
  const session={auth:{getUser:async()=>({data:{user:{id:'staff'}}}),mfa:{getAuthenticatorAssuranceLevel:async()=>({data:{currentLevel:aal}})}}}
  const access=compile('lib/admin-access.ts',{
    './short-request':{boundedFetch:()=>()=>{}},react:{cache:fn=>fn},
    '@/lib/supabase/server':{createClient:async()=>session},
    '@/lib/supabase/admin':{createAdminClient:()=>({from:table=>{const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:{role,account_status:status,admin_access:{owner:false,scopes}}}),single:async()=>({data:{operational_settings:{requireAdminMfa:mfa}}})};return q}})},
  })
  const q={select:()=>q,eq:()=>q,order:()=>q,limit:async()=>({data:[]}),not:async()=>({count:0}),maybeSingle:async()=>({data:null})}
  const {GET}=compile('app/api/stripe/debug/route.ts',{
    '@/lib/admin-access':access,'next/server':{NextResponse:{json:(body,options)=>Response.json(body,options)}},
    '@/lib/stripe/server':{isStripeConfigured:()=>false},
    '@/lib/supabase/admin':{createAdminClient:()=>{reads++;return {rpc:async()=>({data:false}),from:()=>q}}},
  },{process:{env:{}}})
  for(const scenario of ['suspended','wrong-scope','missing-mfa','customer']){
    status=scenario==='suspended'?'suspended':'active';scopes=scenario==='wrong-scope'?['support']:['finance'];mfa=scenario==='missing-mfa';aal='aal1';role=scenario==='customer'?'customer':'admin'
    assert.equal((await GET()).status,403)
  }
  assert.equal(reads,0);role='admin';status='active';scopes=['finance'];mfa=true;aal='aal2'
  const response=await GET();assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(reads,1)
})

test('Contact inbox only reads enquiries for authorized support staff and renders the stored reply address',async()=>{
  let allowed=false,reads=0
  const jsx=(type,props)=>({type,...props})
  const {ContactInbox}=compile('components/admin/contact-inbox.tsx',{
    'react/jsx-runtime':{jsx,jsxs:jsx},
    '@/lib/admin-access':{getAdminActor:async scope=>{assert.equal(scope,'support');return allowed?{id:'support'}:null}},
    '@/lib/short-request':{boundedFetch:()=>()=>{}},
    '@/lib/supabase/admin':{createAdminClient:()=>{reads++;const q={select:()=>q,order:()=>q,limit:async n=>{assert.equal(n,100);return {data:[{id:'contact',subject:'Help',first_name:'Test',last_name:'Sender',email:'sender@example.test',message:'Stored enquiry',created_at:'2026-12-04T00:00:00Z'}]}}};return {from:table=>{assert.equal(table,'contact_requests');return q}}}},
  })
  assert.equal(await ContactInbox(),null);assert.equal(reads,0)
  allowed=true;const rendered=JSON.stringify(await ContactInbox());assert.match(rendered,/Stored enquiry/);assert.match(rendered,/mailto:sender%40example.test/);assert.equal(reads,1)
})

test('Contact database blocks direct public reads/writes and enforces message bounds for server writes',async()=>{
  const db=new PGlite();try{
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.contact_requests(id integer generated always as identity,first_name text not null,last_name text not null,email text not null,subject text not null,message text not null);
      grant all on public.contact_requests to anon,authenticated,service_role;
      alter table public.contact_requests enable row level security;
      create policy service_role_all on public.contact_requests for all using(true) with check(true);`)
    const path=fs.readdirSync('supabase/migrations').find(name=>name.endsWith('_contact_request_security.sql'))
    await db.exec(fs.readFileSync('supabase/migrations/'+path,'utf8'))
    for(const role of ['anon','authenticated']){
      await db.exec('set role '+role)
      await assert.rejects(db.query('select * from public.contact_requests'),/permission denied/)
      await assert.rejects(db.query("insert into public.contact_requests(first_name,last_name,email,subject,message) values('A','B','a@b.test','Help','spam')"),/permission denied/)
      await db.exec('reset role')
    }
    await db.exec('grant usage on sequence public.contact_requests_id_seq to service_role;set role service_role')
    await db.query("insert into public.contact_requests(first_name,last_name,email,subject,message) values('A','B','a@b.test','Help','Valid enquiry')")
    await assert.rejects(db.query("insert into public.contact_requests(first_name,last_name,email,subject,message) values('A','B','a@b.test','Help',$1)",['x'.repeat(5001)]),/contact_request_input_bounds/)
    assert.equal((await db.query('select count(*) n from public.contact_requests')).rows[0].n,1)
  }finally{await db.close()}
})
