'use strict';
// Keep provider histories separate. Never mix prices from different venues.
function createSourceHistory({maxAgeMs=190000,maxSources=8,maxSamples=512}={}){
 const assets=new Map();
 function ingest(asset,tick,now){
  if(!tick||typeof tick.source!=='string'||!tick.source||!Number.isFinite(tick.price)||tick.price<=0||!Number.isFinite(tick.at)||tick.at>now||now-tick.at>12000)return [];
  let sources=assets.get(asset);if(!sources){sources=new Map();assets.set(asset,sources);}
  for(const [key,rows] of sources){const fresh=rows.filter(x=>x.at>=now-maxAgeMs&&x.at<=now);if(fresh.length)sources.set(key,fresh);else sources.delete(key);}
  if(!sources.has(tick.source)&&sources.size>=maxSources){const oldest=[...sources].sort((a,b)=>a[1].at(-1).at-b[1].at(-1).at)[0][0];sources.delete(oldest);}
  const rows=sources.get(tick.source)||[];
  if(!rows.some(x=>x.at===tick.at))rows.push({...tick});
  rows.sort((a,b)=>a.at-b.at);const bounded=rows.slice(-maxSamples);sources.set(tick.source,bounded);return bounded.slice();
 }
 return {ingest};
}
module.exports={createSourceHistory};
