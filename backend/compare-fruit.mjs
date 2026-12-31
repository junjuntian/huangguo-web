// Input is the user-selected, pinned release, only for isolated test comparison.
import {createHash, createCipheriv} from 'node:crypto';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import {createHost,createYeguoAdapter} from '../server/channels/adapters/yeguo.mjs';
const file=process.argv[2]||'backend/target/phase5-plugin.js';
const src=readFileSync(file);
const digest=x=>createHash('sha256').update(x).digest('hex');
const pin=readFileSync('server/channels/adapters/yeguo.mjs','utf8').match(/[a-f0-9]{64}/)?.[0];
assert.ok(pin&&digest(src)===pin,'pinned source required');
const root=mkdtempSync(resolve('backend/target/fruit-test-'));
let step='initialization';
try{
 const code=src.toString().replace('export const meta','const meta').replace('export default','const makeRelease =');
 const {create,profile}=runInNewContext(code+'\n;({create:makeRelease,profile:{apiKey:API_KEY,apiIv:API_IV,signKey:SIGN_KEY,appParams:APP_PARAMS,imageKey:IMG_KEY_B64,imageIv:IMG_IV_B64}})',{URL,TextDecoder,TextEncoder},{timeout:1200});
 const host=createHost([]);
 const item={video_id:7,title:'Demo',episode_count:2,tags:['test',{name:'sample'}],episodes:[{id:72,title:'Open',sort:2,access:{can_play:true}},{id:71,title:'Closed',sort:1,access:{can_play:false}}]};
 const list={list:[item],has_more:true,total:40};
 const responses={};
 for (const [id,body] of Object.entries({exploreList:list,result:list,detail:item,play:{video_url:'https://cdn.invalid/demo.m3u8'}})){
 const cipher=createCipheriv('aes-'+Buffer.byteLength(profile.apiKey)*8+'-cbc',profile.apiKey,profile.apiIv);
 const data=Buffer.concat([cipher.update(JSON.stringify({status:1,data:body})),cipher.final()]).toString('base64');
 const sign=createHash('md5').update(digest('data='+data+'&errcode=0'+profile.signKey)).digest('hex');
 responses[id]={errcode:0,data,sign};
 }
 host.http.fetch=async({url,body})=>{
 const part=new URL(url).pathname.split('/').at(-1);
 if(part==='play')assert.equal(body.form.episode_id,'72');
 if(part==='result')assert.equal(body.form.keyword,'Demo');
 return {ok:true,status:200,data:responses[part]||responses.exploreList};
 };
 const old=createYeguoAdapter({allowedMediaHosts:['cdn.invalid']},async()=>create(host));
 step='legacy catalog';
 const page=await old.list({page:1});
 assert.equal(page.items[0].title,'Demo');assert.equal(page.pagecount,2);
 assert.equal((await old.list({q:'Demo'})).items[0].id,'7');
 step='legacy detail';
 const detail=await old.detail('7');
 assert.equal(detail.episodes.length,1);assert.equal(detail.episodes[0].title,'Open');
 step='legacy play';
 assert.equal((await old.play('7','1')).url,'https://cdn.invalid/demo.m3u8');
 await assert.rejects(old.play('7','2'));
 step='Rust responses';
 const f=join(root,'mock.json');writeFileSync(f,JSON.stringify({profile,responses}),{mode:0o600});
 const output=spawnSync('cargo',['test','--locked','--bin','web','fruit::tests::pinned_adapter_contract','--','--ignored','--exact'],{cwd:'backend',env:{...process.env,PHASE5_FIXTURE:f},encoding:'utf8'});
 assert.ok(output.status===0&&/1 passed/.test(output.stdout));
 console.log('Pinned release, JS and Rust: catalog, pagination, search, detail, access check and HLS OK');
}catch{console.error('offline comparison stopped at '+step);process.exitCode=1}
finally{rmSync(root,{recursive:true,force:true})}
