import {createHash,createDecipheriv} from 'node:crypto';
import {readFileSync} from 'node:fs';

class PluginError extends Error {
  constructor(code,message){super(message);this.code=code;}
}

function decode({key,iv},data) {
  const cipher=createDecipheriv('aes-'+key.length*8+'-cbc',key,iv);
  return Buffer.concat([cipher.update(data),cipher.final()]);
}

export function createHost(sites) {
  return {
    PluginError,
    codec:{
      utf8Encode:s=>Buffer.from(s), utf8Decode:b=>Buffer.from(b).toString('utf8'),
      hexEncode:b=>Buffer.from(b).toString('hex'), base64Decode:s=>Buffer.from(s,'base64')
    },
    crypto:{ digest:(algo,value)=>createHash(algo).update(value).digest(), aesDecrypt:decode },
    http:{
      async fetch({url,headers,body,timeoutMs}) {
        const u=new URL(url);
        if(!sites.includes(u.origin) || !u.pathname.startsWith('/api.php/')) throw Error('未知上游');
        const r=await fetch(u,{method:'POST',headers,body:new URLSearchParams(body.form),
          signal:AbortSignal.timeout(timeoutMs||15000),redirect:'error'});
        return {ok:r.ok,status:r.status,data:r.ok?await r.json():null};
      }
    }
  };
}

// Only load the reviewed upstream release. No channel-supplied scripts or file paths.
const release='8f40cb3f39d19ea514fc659af2d30e8dbeb6aa9a7a3a21dd60e054ebd6cc2d6e';
async function loadPlugin() {
  const source=readFileSync('/opt/huangguo-plugins/yeguo-1.0.0.mjs');
  if(createHash('sha256').update(source).digest('hex')!==release) throw Error('野果插件版本不匹配');
  const {default:factory}=await import('file:///opt/huangguo-plugins/yeguo-1.0.0.mjs');
  return factory(createHost(['https://yeguodj.com','https://ygdj39.com']));
}

export function createYeguoAdapter(cfg, loader=loadPlugin) {
  if(!cfg.allowedMediaHosts?.length) throw Error('缺少野果媒体白名单');
  let ready;
  const plugin=()=>ready ||= loader();
  const covers=new Map();
  function item(row) {
    const cover=row.cover?.url || '';
    if(cover && row.cover.transform?.type==='aes-cbc') {
      covers.set(cover,row.cover.transform);
      if(covers.size>3000) covers.delete(covers.keys().next().value);
    }
    return {id:String(row.id),title:row.title,cover,description:row.description||'',
      tags:(row.tags||[]).map(t=>typeof t==='string'?t:t.label).filter(Boolean),
      duration:row.episodeCount ? row.episodeCount+' 集':''};
  }
  async function list({category='all',q='',page=1}={}) {
    const p=await plugin();
    const cursor=String(page);
    const result=q.trim() ? await p.search.search({query:q.trim(),cursor})
      :await p.catalog.list({categoryId:category==='all'?'explore':category,cursor});
    const items=result.items.map(item);
    return {items,page,size:20,total:result.total??items.length,
      pagecount:result.next?Math.max(page+1,Math.ceil((result.total||0)/20)):page};
  }
  async function episodes(id) {
    const detail=await (await plugin()).media.getDetail({id:String(id)});
    const available=detail.playlists[0].episodes.filter(e=>!e.locked);
    return {detail,available};
  }
  return {
    list,
    transformImage(url,body) {
      const transform=covers.get(url);
      if(!transform) return null;
      const image=decode({key:Buffer.from(transform.key,'base64'),iv:Buffer.from(transform.iv,'base64')},body);
      let contentType;
      if(image.readUInt32BE(0)===0x89504e47) contentType='image/png';
      else if(image.readUInt16BE(0)===0xffd8) contentType='image/jpeg';
      else if(image.toString('ascii',8,12)==='WEBP') contentType='image/webp';
      else throw Error('不支持的封面格式');
      return {status:200,contentType,body:image,cache:'private, max-age=3600'};
    },
    async getCategories(){
      const cats=await (await plugin()).catalog.getCategories();
      return cats.map(c=>({id:c.id==='explore'?'all':c.id,name:c.label}));
    },
    async detail(id){
      const {detail,available}=await episodes(id);
      return {...item(detail),episodes:available.map((e,i)=>({ep:String(i+1),title:e.title||'第'+e.episodeNumber+'集'})),
        related:(detail.related||[]).map(item)};
    },
    async play(id,ep='1'){
      const {available}=await episodes(id);
      const target=available[Number(ep)-1];
      if(!target) throw Error('该集未开放播放');
      const info=await (await plugin()).media.resolvePlayback({mediaId:String(id),episodeId:target.id});
      const stream=info.streams.find(x=>x.format==='hls' && x.url.startsWith('https://'));
      if(!stream) throw Error('没有开放的 HLS 线路');
      return {url:stream.url,preferProxy:true};
    },
    async health(){
      const start=Date.now();
      const data=await list();
      return {ok:data.items.length>0,count:data.total,latencyMs:Date.now()-start,detail:'野果探索列表'};
    }
  };
}
