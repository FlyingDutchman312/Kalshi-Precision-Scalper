'use strict';
// One bounded lane per interval; never bypass the shared public GET queue.
function createRecoveryScheduler({reader,lanes,now=Date.now}){
 let turn=0,busy=false;const state={runs:0,cooldownSkips:0,busySkips:0,lastLane:null,lastRunAt:null,lastError:null};
 async function run(){
  if(busy){state.busySkips++;return;}
  if(Date.parse(reader.status().cooldownUntil)>now()){state.cooldownSkips++;return;}
  busy=true;const lane=lanes[turn++%lanes.length];state.lastLane=lane.name;state.lastRunAt=new Date(now()).toISOString();state.runs++;
  try{await lane.run();state.lastError=null;}catch(e){state.lastError=e?.code==='KALSHI_RATE_LIMIT'?'shared_cooldown':'recovery_lane_failed';}
  finally{busy=false;}
 }
 return {run,status:()=>({...state,busy})};
}
module.exports={createRecoveryScheduler};
