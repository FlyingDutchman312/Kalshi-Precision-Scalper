'use strict';
const {randomUUID}=require('node:crypto');
const {assets}=require('./paper-accounting-v188');
const reasons=Object.freeze(["REGIME_UNKNOWN_OR_EXTREME","REGIME_LOW","REGIME_NORMAL","REGIME_HIGH","OBSERVATION_INVALID","WINDOW","CONFIDENCE_BELOW_FLOOR","ACCOUNTING_ENTRY_GATE","CLIENT_EDGE_GATE","DUPLICATE_OR_RETRY_THROTTLE","PAPER_RPC_ACCEPTED","PAPER_RPC_REJECTED","PAPER_RPC_ERROR","SHADOW_CANDIDATE_NO_ENTRY"]);
const MAX=1000000000,AGE=7*86400000;
function createDiagnostics({enabled=false,write,now=Date.now,id=randomUUID}={}){
 let active={},start=null,pending=null,busy=false,acked=0,failures=0,dropped=0,lastAckAt=null;
 function record(symbol,reason){if(!enabled||!assets.includes(symbol)||!reasons.includes(reason))return;const k=symbol+':'+reason;if(start===null)start=now();if((active[k]||0)>=MAX){dropped++;return;}active[k]=(active[k]||0)+1;}
 async function flush(){if(!enabled||busy)return false;busy=true;try{
  if(pending&&now()-Date.parse(pending.p_started_at)>=AGE){dropped+=Object.values(pending.p_counts).reduce((s,n)=>s+n,0);pending=null;}
  if(start!==null&&now()-start>=AGE){dropped+=Object.values(active).reduce((s,n)=>s+n,0);active={};start=null;}
  if(!pending&&start!==null){pending={p_batch_id:id(),p_started_at:new Date(start).toISOString(),p_ended_at:new Date(now()).toISOString(),p_counts:active};active={};start=null;}
  if(!pending)return true;
  if(await write(pending)!==true)throw Error('No durable acknowledgement');
  pending=null;acked++;lastAckAt=new Date(now()).toISOString();return true;
 }catch{failures++;return false;}finally{busy=false;}}
 return {record,flush,status:()=>({enabled,acked,failures,dropped,pending:!!pending,activeKeys:Object.keys(active).length,lastAckAt,unflushedCrashLossPossible:true,retentionDays:7,ordersEnabled:false,promotionEnabled:false})};
}
module.exports={createDiagnostics,reasons};
