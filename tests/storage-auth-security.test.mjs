import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import {PGlite} from '@electric-sql/pglite'
const ids=[1,2,3,4].map(n=>`40000000-0000-4000-8000-${String(n).padStart(12,'0')}`)
const [driver,operations,finance,other]=ids
const migration=()=>fs.readFileSync('supabase/migrations/'+fs.readdirSync('supabase/migrations').find(n=>n.endsWith('_storage_access_hardening.sql')),'utf8')
async function database(){
 const db=new PGlite()
 await db.exec(fs.readFileSync('tests/fixtures/admin-schema.sql','utf8'))
 await db.query("insert into users(id,role) values($1,'driver'),($2,'admin'),($3,'admin'),($4,'customer')",ids)
 await db.exec('insert into surge_pricing_settings(id) values(true)')
 await db.query("insert into driver_profiles(id,status) values($1,'approved')",[driver])
 await db.exec(fs.readFileSync('supabase/migrations/20261031193847_admin_remaining_batches.sql','utf8'))
 await db.query("update users set admin_access=jsonb_build_object('owner',false,'scopes',jsonb_build_array('operations')) where id=$1",[operations])
 await db.query("update users set admin_access=jsonb_build_object('owner',false,'scopes',jsonb_build_array('finance')) where id=$1",[finance])
 await db.exec(`create schema storage;
 create table storage.objects(id uuid default gen_random_uuid(),bucket_id text,name text);
 create table storage.buckets(id text primary key,public boolean,file_size_limit bigint,allowed_mime_types text[]);
 create function storage.foldername(text) returns text[] language sql immutable as $$select string_to_array($1,'/')$$;
 grant usage on schema storage to authenticated;grant select,insert on storage.objects to authenticated;
 alter table storage.objects enable row level security;
 create policy "Owner or admin reads driver files" on storage.objects for select to authenticated using(bucket_id='driver-documents' and ((storage.foldername(name))[1]=auth.uid()::text or exists(select 1 from public.users where id=auth.uid() and role='admin')));
 insert into storage.buckets values('driver-documents',false,null,null),('delivery-item-photos',false,null,null);`)
 await db.query("insert into storage.objects(bucket_id,name) values('driver-documents',$1),('delivery-item-photos',$2)",[driver+'/identity.pdf',driver+'/item.jpg'])
 return db
}
async function asUser(db,id,aal='aal2'){await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[id,JSON.stringify({aal})]);await db.exec('set role authenticated')}
const documents=db=>db.query("select name from storage.objects where bucket_id='driver-documents'")
test('Storage regression reproduces finance staff access, then blocks it while preserving authorized owner/operations reads',async()=>{
 const db=await database();try{
  await asUser(db,finance);assert.equal((await documents(db)).rows.length,1)
  await db.exec('reset role');await db.exec(migration())
  await asUser(db,finance);assert.equal((await documents(db)).rows.length,0)
  for(const id of [driver,operations]){await asUser(db,id);assert.equal((await documents(db)).rows.length,1)}
  await asUser(db,other);assert.equal((await documents(db)).rows.length,0)
 }finally{await db.close()}
})
test('Direct storage reads enforce configured MFA and suspension, including owners',async()=>{
 const db=await database();try{
  await db.exec(migration());await db.exec(`update surge_pricing_settings set operational_settings='{"requireAdminMfa":true}'`)
  await asUser(db,operations,'aal1');assert.equal((await documents(db)).rows.length,0)
  await asUser(db,operations,'aal2');assert.equal((await documents(db)).rows.length,1)
  await db.exec('reset role');await db.query("update users set account_status='suspended' where id in ($1,$2)",[driver,operations])
  for(const id of [driver,operations]){await asUser(db,id);assert.equal((await documents(db)).rows.length,0)}
 }finally{await db.close()}
})
test('Uploads reject foreign folders, suspended owners and non-driver document uploads; bucket limits reject unrestricted formats by configuration',async()=>{
 const db=await database();try{
  await db.exec(migration());const buckets=(await db.query('select * from storage.buckets order by id')).rows
  assert.equal(Number(buckets[0].file_size_limit),5242880);assert.equal(Number(buckets[1].file_size_limit),10485760)
  assert.equal(buckets[1].allowed_mime_types.includes('application/pdf'),true);assert.equal(buckets[1].allowed_mime_types.includes('text/html'),false)
  await asUser(db,driver);await db.query("insert into storage.objects(bucket_id,name) values('driver-documents',$1)",[driver+'/new.pdf'])
  await assert.rejects(db.query("insert into storage.objects(bucket_id,name) values('driver-documents',$1)",[other+'/forged.pdf']),/row-level security/)
  await asUser(db,other);await assert.rejects(db.query("insert into storage.objects(bucket_id,name) values('driver-documents',$1)",[other+'/own.pdf']),/row-level security/)
  await db.query("insert into storage.objects(bucket_id,name) values('delivery-item-photos',$1)",[other+'/own.jpg'])
  await db.exec('reset role');await db.query("update users set account_status='suspended' where id=$1",[driver]);await asUser(db,driver)
  await assert.rejects(db.query("insert into storage.objects(bucket_id,name) values('driver-documents',$1)",[driver+'/blocked.pdf']),/row-level security/)
 }finally{await db.close()}
})
function compile(file,imports){const exports={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,require:n=>imports[n],Response,URL,console});return exports}
test('Password change uses user-scoped Auth, preserves password whitespace and propagates security policy rejection',async()=>{
 let changed,calls=0,failure=null
 const api=compile('app/actions/driver.ts',{'@/lib/supabase/server':{createClient:async()=>({auth:{getUser:async()=>({data:{user:{id:driver}}}),updateUser:async input=>{changed=input;calls++;return{error:failure}}}})},'@/lib/supabase/admin':{createAdminClient:()=>{throw Error('privileged password bypass')}}})
 const form=new FormData();form.set('new_password','  secure password  ');form.set('confirm_password','  secure password  ')
 assert.equal((await api.changeDriverPassword(form)).success,true);assert.equal(changed.password,'  secure password  ')
 failure={message:'Reauthentication required'};assert.equal((await api.changeDriverPassword(form)).error,failure.message)
 form.set('new_password','x'.repeat(257));assert.match((await api.changeDriverPassword(form)).error,/8 and 256/);assert.equal(calls,2)
})
test('Incident evidence denies suspended owners before any ticket or storage access',async()=>{
 let ticketReads=0
 const api=compile('app/api/support/incident-photo/route.ts',{
  '@/lib/short-request':{boundedFetch:()=>()=>{}},'@/lib/admin-access':{getAdminActor:async()=>null},
  '@/lib/supabase/server':{createClient:async()=>({auth:{getUser:async()=>({data:{user:{id:driver}}})}})},
  '@/lib/supabase/admin':{createAdminClient:()=>({from:table=>{if(table!=='users')ticketReads++;const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:{role:'driver',account_status:'suspended'}})};return q}})},
 })
 assert.equal((await api.GET(new Request('https://godrop.uk/api/support/incident-photo?id='+other))).status,403);assert.equal(ticketReads,0)
})
