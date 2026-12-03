'use strict';
// One bounded lane per interval; never bypass the shared public GET queue.
function createRecoveryScheduler({reader,lanes,marketStatus=null,now=Date.now, minimumGapMs=0, maxWaitMs=1800000,protectLive=false}){
 let turn=0,busy=false;const state={runs:0,cooldownSkips:0,busySkips:0,marketPrioritySkips:0,protectedLiveSkips:0,lastLane:null,lastRunAt:null,lastError:null};
 async function run(){
  if(busy){state.busySkips++;return;}
  if(Date.parse(reader.status().cooldownUntil)>now()){state.cooldownSkips++;return;}
  // Reserve the first opportunity after cooldown for live discovery; allow bounded recovery
  // during healthy coverage, or after the configured starvation threshold to prevent indefinite starvation.
  const last=Date.parse(state.lastRunAt);if(Number.isFinite(last)&&now()-last<minimumGapMs)return;
  if(marketStatus){const m=marketStatus(),r=reader.status();const due=Number.isFinite(last)?now()-last>=maxWaitMs:state.marketPrioritySkips>=6;
   if(protectLive&&(m.freshKnown!==6||m.busy||!m.lastSuccessfulMarketAt||now()-Date.parse(m.lastSuccessfulMarketAt)>12000)){state.protectedLiveSkips++;return;}
   if(r.inFlight>0||(!due&&(m.known<6||m.busy||!m.lastSuccessfulMarketAt||now()-Date.parse(m.lastSuccessfulMarketAt)>12000))){state.marketPrioritySkips++;return;}}
  busy=true;const lane=lanes[turn++%lanes.length];state.lastLane=lane.name;state.lastRunAt=new Date(now()).toISOString();state.runs++;
  try{await lane.run();state.lastError=null;}catch(e){state.lastError=e?.code==='KALSHI_RATE_LIMIT'?'shared_cooldown':'recovery_lane_failed';}
  finally{busy=false;}
 }
 return {run,status:()=>({...state,busy})};
}
module.exports={createRecoveryScheduler};
