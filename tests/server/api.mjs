// Executed via stdin inside the isolated runner. Never follow redirects or
// accept URLs, API credentials or datasets from the caller.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const mode=process.argv[2];
const names=['admin','foreman','worker','second','third','retired','revoked','unlinked'];
const tokens={anon:process.env.ANON,service:process.env.SERVICE};
const ports={auth:9999,rest:3000,storage:5000};
const bucket='tool-photos';
async function http(api,user,path,method='GET',body,headers={}){
  assert.ok(path.startsWith('/') && ports[api]);
  if(user)assert.ok(tokens[user], 'Missing test session: '+user);
  const bytes=Buffer.isBuffer(body);
  const response=await fetch('http://127.0.0.1:'+ports[api]+path,{
    redirect:'error',signal:AbortSignal.timeout(10000),method,
    headers:{...(user?{authorization:'Bearer '+tokens[user]}:{}),
      ...(body!==undefined?{'content-type':bytes?'image/png':'application/json'}:{}),...headers},
    body:bytes?body:JSON.stringify(body)
  });
  const result=Buffer.from(await response.arrayBuffer());
  let data=result;
  if(result.length&&response.headers.get('content-type')?.includes('json')) data=JSON.parse(result.toString());
  return {ok:response.ok,status:response.status,data,what:method+' '+api+path.split('?')[0]+' as '+user};
}
const success=({ok,status,what,data})=>{
  assert.ok(ok,what+' returned '+status+' '+(data?.code||data?.error_code||data?.error||''));
  return data;
};
const denied=r=>assert.ok([400,401,403,404,409].includes(r.status),r.what+' expected denial, got '+r.status);
const credentials=user=>({email:user+'@example.test',password:process.env.PASS});
const rest=(user,path,method,body,headers)=>http('rest',user,'/'+path,method,body,headers);
const rpc=(user,fn,args={})=>rest(user,'rpc/'+fn,'POST',args);
const storage=(user,path,method,body,headers)=>http('storage',user,path,method,body,headers);
const rows=async (user,path)=>success(await rest(user,path));
const state='/tmp/sessions.json';
if(mode==='seed'){
  for(const name of names){
    success(await http('auth','service','/admin/users','POST',{...credentials(name),email_confirm:true}));
  }
  success(await storage('service','/bucket','POST',{id:bucket,name:bucket,public:false,allowed_mime_types:['image/png','image/jpeg']}));
  console.log('PASS Auth Admin created 8 synthetic users and Storage created a private bucket');
  process.exit(0);
}
if(mode==='before'||mode==='restored'){
  for(const name of names){
    const session=success(await http('auth',null,'/token?grant_type=password','POST',credentials(name)));
    tokens[name]=session.access_token;
  }
  writeFileSync(state,JSON.stringify(tokens),{mode:0o600});
}else Object.assign(tokens,JSON.parse(readFileSync(state)));
const people=success(await rpc('admin','get_employees'));
const ids=Object.fromEntries(people.map(person=>[person.name,person.id]));
assert.ok(ids.admin&&ids.worker&&ids.foreman);
console.log('PASS authenticated directory',people.length);
const visible=async(user,table)=>rows(user,table+'?select=*');
const put=(user,path,bytes,headers)=>storage(user,'/object/'+bucket+'/'+path,'POST',bytes,headers);
const get=(user,path)=>storage(user,'/object/authenticated/'+bucket+'/'+path);
const sign=(user,path,expiresIn)=>storage(user,'/object/sign/'+bucket+'/'+path,'POST',{expiresIn});
const digest=b=>createHash('sha256').update(b).digest('hex');
const insert=(user,table,body)=>rest(user,table,'POST',body,{Prefer:'return=representation'});
const request=(user,tool,recipient)=>rpc(user,'request_tool_transfer',
  {p_tool_id:tool,p_recipient_id:ids[recipient],p_notes:'synthetic'});
const answer=(user,id,accept)=>rpc(user,'answer_tool_transfer',{p_transfer_id:id,p_accept:accept});
const cancel=(user,id)=>rpc(user,'cancel_tool_transfer',{p_transfer_id:id});
const holder=async tool=>(await rows('admin','tools?id=eq.'+tool))[0].holder_id;
const paths=['tool','label'].map(name=>ids.admin+'/'+name+'.png');
const card=async name=>(await rows('admin','tools?name=eq.'+name))[0];
const closed=async(user,path)=>{
  for(const table of ['employees','tools','transfers','tool_history','tool_service_events']){
    const r=await rest(user,table);
    if(r.ok)assert.deepEqual(r.data,[]);else denied(r);
  }
  denied(await insert(user,'tools',{name:'forbidden'}));
  const result=await rpc(user,'get_employees');
  if(result.ok)assert.deepEqual(result.data,[]);else denied(result);
  denied(await get(user,path));
  denied(await sign(user,path,10));
  denied(await put(user,ids.admin+'/'+user+'.png',Buffer.from('test')));
};
const saved='/tmp/objects.json';
if(mode==='before'){
  assert.equal(people.length,6);
  assert.equal(ids.retired,undefined);
  assert.equal(ids.unlinked,undefined);
  for(const [index,path] of paths.entries()){
    const data=readFileSync('/tmp/'+index+'.png');
    success(await put('admin',path,data));
    assert.equal(digest(success(await get('worker',path))),digest(data));
    denied(await put('admin',path,data,{'x-upsert':'true'}));
    denied(await put('worker',path,data,{'x-upsert':'true'}));
    denied(await storage('admin','/object/'+bucket+'/'+path,'DELETE'));
    denied(await storage(null,'/object/public/'+bucket+'/'+path));
  }
  denied(await put('admin',ids.worker+'/wrong.png',readFileSync('/tmp/0.png')));
  const wrongType=await put('admin',ids.admin+'/invalid.txt',Buffer.from('fixture'),{'content-type':'text/plain'});
  assert.ok([400,415].includes(wrongType.status),wrongType.what);
  const tool=success(await insert('admin','tools',{name:'laser',photo_path:paths[0],label_photo_path:paths[1],
    serial_number:'test-1',registration_status:'complete'}))[0].id;
  success(await rest('admin','tools?id=eq.'+tool,'PATCH',{service_due:'2027-01-15'}));
  assert.equal((await card('laser')).service_due,'2027-01-15');
  const service=(user,status,author=user)=>insert(user,'tool_service_events',
    {tool_id:tool,status,employee_id:ids[author],notes:'fixture'});
  for(const user of ['admin','foreman','worker']){
    assert.equal((await visible(user,'employees')).length,1);
    assert.equal((await visible(user,'tools')).length,1);
    denied(await rest(user,'tools?id=eq.'+tool,'PATCH',{holder_id:ids.worker}));
    denied(await insert(user,'tools',{name:'assigned',holder_id:ids.worker}));
    denied(await insert(user,'tool_history',{tool_id:tool,action:'other',employee_id:ids[user],details:{}}));
    denied(await insert(user,'transfers',{tool_id:tool,sender_id:ids[user],recipient_id:ids.second}));
    denied(await service(user,'lost','second'));
    if(user!=='admin'){
      denied(await insert(user,'tools',{name:'not-allowed'}));
      assert.deepEqual(success(await rest(user,'tools?id=eq.'+tool,'PATCH',{name:'wrong'},{Prefer:'return=representation'})),[]);
      denied(await service(user,'service'));
      denied(await put(user,ids[user]+'/snapshot.png',readFileSync('/tmp/0.png')));
      denied(await request(user,tool,'second'));
    }
    success(await service(user,'broken'));
    success(await get(user,paths[1]));
  }
  for(const status of ['service','working'])success(await service('admin',status));
  for(const user of ['anon','unlinked','retired']){
    await closed(user,paths[0]);
    denied(await request(user,tool,'worker'));
    const r=await rpc(user,'get_tool_history_participants',{p_tool_id:tool});
    if(r.ok)assert.deepEqual(r.data,[]);else denied(r);
  }
  assert.equal((await visible('admin','tool_service_events')).length,5);
  console.log('PASS API roles, service events, private photo reads and immutable uploads');
  const transfer=success(await request('admin',tool,'worker'));
  assert.equal(await holder(tool),null);
  denied(await answer('admin',transfer,true));
  denied(await answer('foreman',transfer,true));
  denied(await cancel('worker',transfer));
  assert.deepEqual(await visible('foreman','transfers'),[]);
  success(await answer('worker',transfer,true));
  denied(await answer('worker',transfer,true));
  assert.equal(await holder(tool),ids.worker);
  // A retry after a lost response must be reconciled from server state.
  assert.equal((await rows('worker','transfers?id=eq.'+transfer))[0].status,'confirmed');
  denied(await rest('worker','transfers?id=eq.'+transfer,'PATCH',{status:'pending'}));
  denied(await rest('admin','tool_history?tool_id=eq.'+tool,'DELETE'));
  denied(await rest('admin','tool_service_events?tool_id=eq.'+tool,'PATCH',{status:'lost'}));
  const rejected=success(await request('worker',tool,'foreman'));
  success(await answer('foreman',rejected,false));
  assert.equal(await holder(tool),ids.worker);
  const back=success(await request('worker',tool,'admin'));
  success(await answer('admin',back,true));
  assert.equal(await holder(tool),ids.admin);
  const history=await visible('foreman','tool_history');
  assert.equal(history.length,6);
  const participants=success(await rpc('foreman','get_tool_history_participants',{p_tool_id:tool}));
  assert.deepEqual(participants.map(row=>row.id).sort(),[ids.admin,ids.worker,ids.foreman].sort());
  console.log('PASS receipt, rejection, return, duplicate response and history RPC');
  const drill=success(await insert('admin','tools',{name:'drill'}))[0].id;
  success(await answer('revoked',success(await request('admin',drill,'revoked')),true));
  const outgoing=success(await request('revoked',drill,'worker'));
  const saw=success(await insert('admin','tools',{name:'saw'}))[0].id;
  const stale=success(await request('admin',saw,'worker'));
  const link=success(await sign('revoked',paths[0],4)).signedURL;
  assert.ok(link.startsWith('/object/sign/'));
  success(await storage(null,link));
  const pending=success(await request('admin',tool,'revoked'));
  writeFileSync('/tmp/pending.json',JSON.stringify({pending,link,tool,outgoing,drill,stale,saw,former:ids.revoked}),{mode:0o600});
}
if(mode==='revoked'){
  const {pending,link,tool,outgoing,drill,stale,saw,former}=JSON.parse(readFileSync('/tmp/pending.json'));
  await closed('revoked',paths[0]);
  assert.equal(ids.revoked,undefined);
  denied(await answer('worker',outgoing,true));
  assert.equal(await holder(drill),former);
  success(await cancel('admin',outgoing));
  const history=success(await rpc('worker','get_tool_history_participants',{p_tool_id:drill}));
  assert.ok(history.some(person=>person.id===former));
  denied(await answer('worker',stale,true));
  assert.equal(await holder(saw),ids.third);
  success(await cancel('admin',stale));
  console.log('PASS stale holder, deactivated sender and historical name');
  denied(await answer('revoked',pending,true));
  assert.equal(await holder(tool),ids.admin);
  success(await cancel('admin',pending));
  await wait(5100);
  denied(await storage(null,link));
  console.log('PASS disabled user with old session, signed link expiry, cancellation');
}
if(mode==='requests'){
  const {id:tool}=await card('laser');
  const results=await Promise.all(['worker','foreman'].map(name=>request('admin',tool,name)));
  assert.equal(results.filter(r=>r.ok).length,1);
  assert.equal(results.find(r=>!r.ok).status,409);
  const [pending]=await rows('admin','transfers?status=eq.pending');
  assert.equal(pending.id,results.find(r=>r.ok).data);
  console.log('PASS concurrent requests, one pending');
}
if(mode==='decisions'||mode==='atomic'){
  const {id:tool}=await card('laser');
  const pendingRows=await rows('admin','transfers?status=eq.pending');
  assert.equal(pendingRows.length,1);
  const [pending]=pendingRows;
  const recipient=people.find(p=>p.id===pending.recipient_id).name;
  assert.equal(await holder(tool),ids.admin);
  if(mode==='atomic'){
    const failure=await answer(recipient,pending.id,true);
    assert.equal(failure.data.code,'23514');
    assert.equal(await holder(tool),ids.admin);
    assert.equal((await rows('admin','transfers?id=eq.'+pending.id))[0].status,'pending');
    console.log('PASS failed journal write rolls back holder and decision');
    process.exit(0);
  }
  const decisions=await Promise.all([answer(recipient,pending.id,true),cancel('admin',pending.id)]);
  assert.equal(decisions.filter(r=>r.ok).length,1);
  denied(decisions.find(r=>!r.ok));
  const result=decisions[0].ok?'confirmed':'cancelled';
  const [transfer]=await rows('admin','transfers?id=eq.'+pending.id);
  assert.equal(transfer.status,result);
  assert.equal(await holder(tool),result==='confirmed'?ids[recipient]:ids.admin);
  denied(await answer(recipient,pending.id,true));
  denied(await cancel('admin',pending.id));
  const history=await rows('admin','tool_history?order=created_at.asc');
  const transfers=await visible('admin','transfers');
  assert.equal(history.length,transfers.length*2);
  for(const t of transfers){
    const events=history.filter(e=>e.details.transfer_id===t.id);
    assert.deepEqual(events.map(e=>e.action),['transfer_requested','transfer_'+t.status]);
    assert.equal(events[0].employee_id,t.sender_id);
    assert.equal(events[0].details.to,t.recipient_id);
    assert.equal(events[0].details.from,t.previous_holder);
    assert.equal(events[1].employee_id,t.status==='cancelled'?ids.admin:t.recipient_id);
    assert.ok(events.every(e=>e.tool_id===t.tool_id));
  }
  console.log('PASS competing requests, confirmation vs cancellation, retries and audit pairs:',result);
}
if(mode==='export'){
  const tool=await card('laser');
  const list=success(await storage('service','/object/list/'+bucket,'POST',{prefix:ids.admin+'/',limit:100}));
  assert.deepEqual(list.map(row=>ids.admin+'/'+row.name).sort(),[tool.photo_path,tool.label_photo_path].sort());
  const objects=[];
  for(const [index,path] of paths.entries()){
    const data=success(await get('service',path));
    const hash=digest(data);
    assert.equal(hash,digest(readFileSync('/tmp/'+index+'.png')));
    objects.push({path,hash,data:data.toString('base64')});
  }
  writeFileSync(saved,JSON.stringify(objects),{mode:0o600});
  console.log('PASS Storage API export, two objects agree with original hashes');
}
if(mode==='restored'){
  const objects=JSON.parse(readFileSync(saved));
  const tool=await card('laser');
  assert.deepEqual(objects.map(o=>o.path),[tool.photo_path,tool.label_photo_path]);
  assert.equal(success(await storage('service','/bucket/'+bucket)).public,false);
  for(const obj of objects){
    denied(await get('worker',obj.path));
    const data=Buffer.from(obj.data,'base64');
    assert.equal(digest(data),obj.hash);
    success(await put('service',obj.path,data));
    assert.equal(digest(success(await get('foreman',obj.path))),obj.hash);
    const link=success(await sign('worker',obj.path,60)).signedURL;
    assert.equal(digest(success(await storage(null,link))),obj.hash);
    denied(await storage(null,'/object/public/'+bucket+'/'+obj.path));
  }
  for(const user of ['anon','unlinked','revoked','retired'])await closed(user,paths[1]);
  denied(await rest('admin','tools?id=eq.'+tool.id,'PATCH',{holder_id:ids.worker}));
  assert.equal((await visible('admin','tool_history')).length,16);
  assert.ok(success(await rpc('worker','get_tool_history_participants',{p_tool_id:tool.id})).length>=3);
  const transfer=success(await request('admin',tool.id,'second'));
  success(await answer('second',transfer,true));
  assert.equal(await holder(tool.id),ids.second);
  assert.equal((await visible('admin','tool_history')).length,18);
  console.log('PASS restored Auth, RLS, history, private photos, SHA-256, new confirmed transfer');
}
