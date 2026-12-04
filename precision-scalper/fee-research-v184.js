'use strict';
// Research-only, single hypothetical taker fill. No order endpoints.
const assets=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const types=['quadratic','quadratic_with_maker_fees','quadratic_with_combo_maker_fees'];
const cutoff=Date.parse('2026-07-07T00:00:00Z');
function valid(x){return types.includes(x?.fee_type)&&Number.isFinite(x.fee_multiplier)&&x.fee_multiplier>=0&&x.fee_multiplier<=100;}
function parseSeries(symbol,response,at){
 const s=response?.series;
 if(!assets.includes(symbol)||s?.ticker!=='KX'+symbol+'15M'||!valid(s)||!Number.isFinite(at))throw Error('Unverified series fee metadata');
 return {series:s.ticker,fee_type:s.fee_type,fee_multiplier:s.fee_multiplier,checked_at:at};
}
function parseChanges(series,response){
 const a=response?.series_fee_change_arr;if(!Array.isArray(a)||a.length>10000)throw Error('Invalid fee history');
 const seen=new Set();
 return a.map(x=>{const t=Date.parse(x.scheduled_ts);if(x.series_ticker!==series||!valid(x)||!Number.isFinite(t)||seen.has(t))throw Error('Conflicting or unsupported fee history');seen.add(t);return {...x,effective_at:t};}).sort((a,b)=>a.effective_at-b.effective_at);
}
// No retroactive inference from a current snapshot without an effective historical record.
function seriesAt(snapshot,changes,at){
 if(!valid(snapshot)||!Array.isArray(changes)||!Number.isFinite(at)||at<cutoff||!Number.isFinite(snapshot.checked_at)||at>snapshot.checked_at)return null;
 const current=changes.filter(x=>x.effective_at<=snapshot.checked_at).at(-1);
 if(current&&(current.fee_type!==snapshot.fee_type||current.fee_multiplier!==snapshot.fee_multiplier))return null;
 const x=changes.filter(x=>x.effective_at<=at).at(-1);
 return x&&valid(x)?{...x,series:snapshot.series,scope:'series_only'}:at===snapshot.checked_at?{...snapshot,scope:'series_only'}:null;
}
function takerScenario(p,quantity,fee,precision='direct'){
 if(!valid(fee)||!Number.isFinite(p)||p<=0||p>=1||!Number.isInteger(quantity)||quantity<1||quantity>100000||!['direct','non_direct'].includes(precision))return null;
 // Restrict this scenario to exchange price precision and integral contracts.
 const ticks=Math.round(p*10000);if(Math.abs(p*10000-ticks)>1e-7)return null;
 const revenue=quantity*ticks*100; // microdollars
 const model=Math.ceil(.07*fee.fee_multiplier*quantity*p*(1-p)*1e6-1e-9);
 const grid=precision==='direct'?100:10000;
 const total=Math.ceil((revenue+model)/grid)*grid;
 return {fee:(total-revenue)/1e6,tradeFee:model/1e6,total:total/1e6,precision,scenarioOnly:true,qualificationAllowed:false};
}
function createFeeReader({get,write=null,now=Date.now,interval=600000,canRead=()=>true}){
 let turn=0,busy=false,last=-Infinity,deferred=0;const state={};
 async function refresh(){
 if(busy||now()-last<interval)return false;if(!canRead()){deferred++;return false;}busy=true;last=now();
 const symbol=assets[turn++%assets.length],series='KX'+symbol+'15M';
 try{const snapshot=parseSeries(symbol,await get('/series/'+series),now());state[symbol]={snapshot,error:null,persisted:false,persistenceError:null,qualificationAllowed:false};if(write){try{await write({...snapshot,checked_at:new Date(snapshot.checked_at).toISOString()});state[symbol].persisted=true;}catch{state[symbol].persistenceError='Fee snapshot persistence failed';return false;}}return true;}
 catch{state[symbol]={...state[symbol],error:'Fee metadata unavailable',qualificationAllowed:false};return false;}
 finally{busy=false;}
 }
 return {refresh,status:()=>({researchOnly:true,ordersEnabled:false,promotionEnabled:false,deferred,assets:structuredClone(state)})};
}
module.exports={parseSeries,parseChanges,seriesAt,takerScenario,createFeeReader};
