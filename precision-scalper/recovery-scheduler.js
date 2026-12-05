'use strict';
// One bounded lane per interval; never bypass the shared public GET queue.
function createRecoveryScheduler({reader,lanes,marketStatus=null,now=Date.now, minimumGapMs=0, maxWaitMs=1800000,protectLive=false,boundedRecovery=false}){
 let turn=0,busy=false,waitingSince=now(),lastCooldownEnd=0;const state={runs:0,cooldownSkips:0,busySkips:0,marketPrioritySkips:0,protectedLiveSkips:0,boundedRuns:0,pacingSkips:0,overdueAdmissions:0,postCooldownSkips:0,lastLane:null,lastRunAt:null,lastError:null};
 async function run(){
  if(busy){state.busySkips++;return;}
  const initial=reader.status();
  if(Date.parse(initial.cooldownUntil)>now()){lastCooldownEnd=Math.max(lastCooldownEnd,Date.parse(initial.cooldownUntil));state.cooldownSkips++;return;}
  // Reserve the first opportunity after cooldown for live discovery; allow bounded recovery
  // during healthy coverage, or after the configured starvation threshold to prevent indefinite starvation.
  const last=Date.parse(state.lastRunAt);if(Number.isFinite(last)&&now()-last<minimumGapMs)return;
  if(marketStatus){const m=marketStatus(),r=reader.status();
   if(boundedRecovery){
    const overdue=now()-waitingSince>=maxWaitMs;
    const pacing=m.busy||r.inFlight>0||Date.parse(r.nextRequestAt)>now();
    if(pacing&&(!overdue||!protectLive||!Number.isInteger(r.queued)||r.queued<0||r.queued>1||!Number.isInteger(r.inFlight)||r.inFlight<0||r.inFlight>2)){state.pacingSkips++;return;}
    const liveAt=Date.parse(m.lastSuccessfulMarketAt), readerAt=Date.parse(r.lastSuccessAt);
    if(lastCooldownEnd&&(!Number.isFinite(liveAt)||liveAt<lastCooldownEnd)){state.postCooldownSkips++;return;}
    const healthy=m.freshKnown===6&&Number.isFinite(liveAt)&&now()-liveAt>=0&&now()-liveAt<=12000;
    if(!healthy){
     if(!overdue||!Number.isFinite(liveAt)||!Number.isFinite(readerAt)||now()-liveAt>120000||now()-readerAt>120000||liveAt>now()||readerAt>now()){state.protectedLiveSkips++;return;}
     state.boundedRuns++;
    }
    if(pacing)state.overdueAdmissions++;
   }else{const due=Number.isFinite(last)?now()-last>=maxWaitMs:state.marketPrioritySkips>=6;
   if(protectLive&&(m.freshKnown!==6||m.busy||!m.lastSuccessfulMarketAt||now()-Date.parse(m.lastSuccessfulMarketAt)>12000)){state.protectedLiveSkips++;return;}
   if(r.inFlight>0||(!due&&(m.known<6||m.busy||!m.lastSuccessfulMarketAt||now()-Date.parse(m.lastSuccessfulMarketAt)>12000))){state.marketPrioritySkips++;return;}}}
  busy=true;const lane=lanes[turn++%lanes.length];state.lastLane=lane.name;state.lastRunAt=new Date(now()).toISOString();waitingSince=now();state.runs++;
  try{await lane.run();state.lastError=null;}catch(e){state.lastError=e?.code==='KALSHI_RATE_LIMIT'?'shared_cooldown':'recovery_lane_failed';}
  finally{busy=false;}
 }
 return {run,status:()=>({...state,busy})};
}
module.exports={createRecoveryScheduler};
