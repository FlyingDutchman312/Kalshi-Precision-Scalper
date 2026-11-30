'use strict';
// Research-only observations. No execution, selection or promotion.
const checkpoints=Object.freeze([720,600,420,300,285,270,255,240,225,210,195,180,165,150,135,120,105,90,75,60,45,30,15]);
const TABLE='precision_scalper_research_v17';
const symbols=['BTC','ETH','SOL','XRP','BNB','DOGE'];
const valid=v=>typeof v==='number'&&Number.isFinite(v);
const probability=v=>valid(v)&&v>=0&&v<=1;
function checkpoint(seconds){
 if(!valid(seconds)||seconds<15||seconds>720)return null;
 if(seconds<18)return 15;
 return checkpoints.find(c=>c!==15&&seconds<=c&&seconds>c-12)??null;
}
function observation(symbol,m,model,now){
 if(!symbols.includes(symbol)||typeof m?.ticker!=='string'||!m.ticker.startsWith('KX'+symbol+'15M-')||!/^KX[A-Z0-9-]+$/.test(m.ticker)||['ERROR','INACTIVE','CLOSED','NO OPEN MARKET'].includes(m.status))return null;
 const close=Date.parse(m.close),quote=Date.parse(m.at),spot=model?.spotAt,seconds=(close-now)/1000,cp=checkpoint(seconds);
 if(cp===null||!valid(quote)||quote>now||now-quote>12000||!valid(spot)||spot>now||now-spot>12000||!probability(model?.pYes)||!valid(model.spot)||model.spot<=0||!valid(model.target)||model.target<=0||typeof model.model!=='string'||!model.model||typeof model.source!=='string'||!model.source)return null;
 const yes=m.sides?.find(s=>s.side==='yes'),no=m.sides?.find(s=>s.side==='no');
 if(![yes?.bid,yes?.ask,no?.bid,no?.ask].every(probability)||yes.bid>yes.ask||no.bid>no.ask)return null;
 return {ticker:m.ticker,symbol,checkpoint:cp,observed_at:new Date(now).toISOString(),close_at:new Date(close).toISOString(),quote_at:new Date(quote).toISOString(),spot_at:new Date(spot).toISOString(),seconds_left:seconds,model:model.model,source:model.source,spot:model.spot,target:model.target,p_yes:model.pYes,yes_bid:yes.bid,yes_ask:yes.ask,no_bid:no.bid,no_ask:no.ask};
}
module.exports={TABLE,checkpoints,checkpoint,observation};
