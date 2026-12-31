// Run from repository root after building release. Never inherit service config.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHmac,createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,mkdir,rename} from 'node:fs/promises';
import {resolve} from 'node:path';
import {join} from 'node:path';
import {createServer} from 'node:net';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';

const admin={username:'Tester',password:randomUUID()};
const user={username:'Alice',password:randomUUID(),note:'demo'};
const users='/api/admin/users', library='/api/library';
const root=await mkdtemp(resolve('backend/target/compat-'));
const rust=process.platform==='win32'?'backend/target/release/web.exe':'backend/target/release/web';
let child,base,trace;
async function start(engine,dir){
  const server=createServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  server.close();
  await once(server,'close');
  base='http://127.0.0.1:'+port;
  const env={SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,PORT:String(port),HOST:'127.0.0.1',
    AUTH_USER:admin.username,AUTH_PASS:admin.password,AUTH_USERS_FILE:join(dir,'users.json'),
    AUTH_TRAFFIC_FILE:join(dir,'traffic.json'),HG_CURATED_FILE:join(dir,'curated.json')};
  child=spawn(engine==='js'?process.execPath:rust,engine==='js'?['server/index.mjs']:[],{env,stdio:'ignore'});
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw Error(engine+' exited');
    try{await fetch(base+'/auth/status');return}catch{await sleep(50)}
  }
  throw Error('startup');
}
async function stop(){
  if(!child||child.exitCode!==null)return;
  const done=once(child,'exit');
  child.kill();
  await done;
  child=null;
}
const normalize=(v)=>JSON.parse(JSON.stringify(v,(k,x)=>{
  if(['lastLoginAt','createdAt','updatedAt','addedAt','trafficSince'].includes(k)&&x)return 'timestamp';
  if(k==='account')return 'key';
  if(k==='traffic'){assert.equal(x.total,x.download+x.upload);assert.equal(x.today,x.month);return Object.keys(x).sort();}
  if(k==='password')return 'generated';
  return x;
}));
async function call(path,status=200,cookie='',body,method=body?'POST':'GET',extra={}){
  const r=await fetch(base+path,{method,redirect:'manual',headers:{cookie,'content-type':'application/json','x-forwarded-proto':'https','x-forwarded-for':'192.0.2.1',...extra},body:body&&JSON.stringify(body)});
  const token=r.headers.get('set-cookie')||'';
  const type=r.headers.get('content-type')||'';
  const data=type.includes('application/json')?await r.json():createHash('sha256').update(await r.text()).digest('hex');
  assert.equal(r.status,status,path+' '+method+' '+r.status);
  trace?.push([path,r.status,type,...['cache-control','location','x-frame-options','x-robots-tag','referrer-policy','x-content-type-options'].map(k=>r.headers.get(k)),token.replace(/=[^;]*;/,'=...;'),normalize(data)]);
  return {...data,cookie:token.split(';')[0]};
}
async function login(who){const r=await call('/auth/login',200,'',who);assert.ok(r.cookie);return r.cookie}
async function suite(engine){
  const dir=join(root,engine);await mkdir(dir);
  await start(engine,dir);
  trace=[];
  await call('/login');
  await call('/favicon.svg',204);
  await call('/config.js',401);
  await call('/style.css',401);
  await call('/api/library',401);
  await call('/admin',200);
  await call('/auth/status',200,'sid_auth=invalid');await call('/auth/status');await call('/app.js',401);await call('/favicon.ico',204);await call(users,401);
  const a=await login(admin);
  const secret=createHash('sha256').update('hg-session:'+admin.username+':'+admin.password).digest('hex');
  const sign=payload=>'sid_auth='+payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url');
  for(const [payload,expected] of [['perm.'+admin.username,true],[admin.username+'.2147483647',true],[admin.username+'.1',false]]){
    assert.equal((await call('/auth/status',200,sign(payload))).authenticated,expected);
  }
  await call('/auth/status',200,a+'x');
  await call('/api/library',200,a);
  await call('/api/library',405,a,{action:'progress'},'POST',{'content-type':'text/plain'});
  await call('/admin',200,a,undefined,'HEAD');
  await call('/admin.html',200,a);
  await call('/index.html',200,a);
  await call('/auth/logout',200,'',{},'POST');
  await call('/curate',200,a);
  await call('/favicon.svg',200,a);
  await call('/style.css',200,a);
  await call('/download.js',200,a);
  await call('/config.js',200,a);
  await call('/auth/status',200,a);
  await call(users,400,a,{username:'x'});
  await call(users,400,a,{...user,password:'xx'});
  await call(users,400,a,admin);
  await call('/login',302,a);await call('/admin',200,a);await call('/server/index.mjs',404,a);await call('/app.js',200,a);
  await call(users,201,a,user);
  await call(users,400,a,user);
  await call(users+'/Alice',200,a,{note:'edited'},'PATCH');
  const c=await login(user);
  await call('/admin',403,c);await call(users,403,c);await call('/auth/status',200,c);
  const state=await call(library,200,c);
  const item={vod_id:'demo',ep:'2',time:12,duration:80};
  const change={account:state.account,item,action:'progress'};
  await call(library,409,a,change);
  await call(library,400,c,{...change,item:{...item,time:-1}});
  await call(library,200,c,change);
  await call(library,200,c,{...change,action:'favorite'});
  const snapshot=await call(library,200,c);
  assert.equal(snapshot.episodes['["demo","2"]'].time,12);
  assert.equal(snapshot.favorites.length,1);
  await call(library,200,c,{...change,action:'unfavorite'});
  await call(library,200,c,{...change,action:'removeHistory'});
  await call(library,200,c,{...change,action:'clearFavorites'});
  await call(library,200,c,{...change,action:'clearHistory'});
  await call(library,405,c,undefined,'DELETE');
  await call(library,200,c);
  const list=await call(users,200,a);
  assert.ok(list.users[1].traffic.total>0);
  await call(users+'/alice',200,a,{enabled:false},'PATCH');
  assert.equal((await call('/auth/status',200,c)).authenticated,false);
  await call(users+'/alice',200,a,{enabled:true},'PATCH');
  assert.equal((await call('/auth/status',200,c)).authenticated,false);
  const fresh=await login(user);
  await call(users+'/Alice',200,a,{password:randomUUID()},'PATCH');
  assert.equal((await call('/auth/status',200,fresh)).authenticated,false);
  const generated=await call(users+'/alice',200,a,{password:''},'PATCH');
  assert.equal(generated.password.length,12);
  const reset=await login({...user,password:generated.password});
  await call(users+'/alice',200,a,undefined,'DELETE');
  assert.equal((await call('/auth/status',200,reset)).authenticated,false);
  await call(users+'/alice',404,a,undefined,'DELETE');
  await call('/auth/logout',200,a,{},'POST');
  for(const path of ['/api/admin/users','/api/library'])await call(path,401,'',undefined, 'GET',{'cookie':''});
  for(let i=0;i<6;i++)await call('/auth/login',i===5?429:401,'',{username:'none',password:'invalid'});
  await stop();
  return trace;
}
async function switchback(){
  trace=null;
  const dir=join(root,'shared');await mkdir(dir);
  await start('js',dir);
  const a=await login(admin);
  await call(users,201,a,user);
  const c=await login(user);
  const {account}=await call(library,200,c);
  const change=(id)=>({account,action:'favorite',item:{vod_id:id}});
  await call(library,200,c,change('old'));
  await stop();
  const file=join(dir,'users.json');
  const saved=JSON.parse(await readFile(file));
  const rows=saved.users||saved;
  rows[0].legacy='keep';delete rows[0].enabled;delete rows[0].tokenVersion;
  await writeFile(file,JSON.stringify(rows));
  await start('rust',dir);
  assert.equal((await call('/auth/status',200,c)).authenticated,true);
  assert.equal((await call(library,200,c)).favorites[0].vod_id,'old');
  await login(user);
  await call(users,201,a,{...user,username:'Bob'});
  const b=await login({...user,username:'Bob'});
  assert.notEqual((await call(library,200,b)).account,account);
  await call(library,409,b,change('wrong'));
  await Promise.all(Array.from({length:32},(_,i)=>call(library,200,c,change('new'+i))));
  await Promise.all(Array.from({length:16},(_,i)=>call(library,200,c,{account,action:'progress',item:{vod_id:'v',ep:String(i),time:i,duration:100}})));
  const result=await call(library,200,c);
  const beforeTraffic=(await call(users,200,a)).users[1].traffic;
  const status=await call('/auth/status',200,c);
  delete status.cookie;
  const afterTraffic=(await call(users,200,a)).users[1].traffic;
  assert.equal(afterTraffic.download-beforeTraffic.download,Buffer.byteLength(JSON.stringify(status)));
  assert.equal(afterTraffic.upload,beforeTraffic.upload);
  const sample=change('old');
  await call(library,200,c,sample);
  const uploaded=(await call(users,200,a)).users[1].traffic;
  assert.equal(uploaded.upload-afterTraffic.upload,Buffer.byteLength(JSON.stringify(sample)));
  assert.equal(uploaded.download-afterTraffic.download,Buffer.byteLength(JSON.stringify({ok:true})));
  const finalState=await call(library,200,c);
  assert.equal(result.favorites.length,33);
  assert.equal(Object.keys(result.episodes).length,16);
  const trafficFile=join(dir,'traffic.json');
  const traffic=JSON.parse(await readFile(trafficFile));
  const row=Object.values(traffic.accounts).find(r=>r.upload>0&&r.download>0);
  assert.ok(row);
  const storage=join(dir,'library');
  await rename(storage,storage+'.bak');
  await writeFile(storage,'blocked');
  await call(library,502,c,change('fail'));
  await rm(storage);await rename(storage+'.bak',storage);
  assert.equal((await call(library,200,c)).favorites.length,33);
  await stop();
  assert.equal(JSON.parse(await readFile(file)).users[0].legacy,'keep');
  await start('rust',dir);
  assert.equal((await call(library,200,c)).favorites.length,33);
  await stop();
  await start('js',dir);
  assert.equal((await call('/auth/status',200,b)).authenticated,true);
  await login({...user,username:'Bob'});
  assert.deepEqual(await call(library,200,c),finalState);
  const summary=await call(users,200,a);
  assert.equal(summary.trafficError,false);
  assert.ok(summary.users[1].traffic.total>=uploaded.total);
  await stop();
  await writeFile(trafficFile,'invalid');
  await start('rust',dir);
  assert.equal((await call(users,200,a)).trafficError,true);
  assert.equal(await readFile(trafficFile,'utf8'),'invalid');
  const original=await readFile(file);
  await writeFile(file,'{');
  await call(users,500,a);
  assert.equal(await readFile(file,'utf8'),'{');
  await writeFile(file,original);
  await stop();
  console.log('switchback OK');
}
try{
  const js=await suite('js'),rs=await suite('rust');
  assert.equal(js.length,rs.length);
  let diffs=0;
  for(const [i,row] of js.entries()){
    for(const [k,v] of row.entries()){
      try{assert.deepEqual(rs[i][k],v)}catch{
        diffs++;console.log(i,row[0],k,k>=9?'normalized response differs':'header differs');
      }
    }
  }
  console.log(js.length,'requests per service, differences',diffs);
  await switchback();
  assert.equal(diffs,0);
}finally{await stop();await rm(root,{recursive:true,force:true})}
