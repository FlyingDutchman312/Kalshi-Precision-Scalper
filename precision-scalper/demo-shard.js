'use strict';
const {randomUUID}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const table='scalper_demo_claim_v1914';
const valid = (control,until,now) => control?.stopped===false && Date.parse(control.verify_until)===until &&
  until>now && until-now<=900000;

// Operator provisions a single nonce separately from arming the order. One insert wins,
// including across restarts. Losing an acknowledgement never causes another write.
async function setup({db,readControl,trader,now,until,log,sleep=pause},id){
  if(!db || typeof id!=='string' || !uuid.test(id))return false;
  await sleep(1150);
  const src=await trader.balance(0);
  if(!Number.isSafeInteger(src?.balance)||src.balance<103)return false;
  const claim=randomUUID();
  await db('','POST',{id:1,setup_id:id,claim_id:claim},table);
  const [winner]=await db('?select=setup_id,claim_id&id=eq.1&limit=1','GET',null,table);
  if(winner?.setup_id!==id||winner.claim_id!==claim)return false;
  const current=await readControl();
  if(!valid(current,until,now()) || current.mock_setup_id!==id)return false;
  await trader.prepareMockShard(id);
  log('DEMO_VERIFY MOCK_SETUP_ACCEPTED');
  return true;
}

async function preflight(ctx,control,markets){
  const {trader,now,until,log,sleep=pause}=ctx;
  const eligible=new Set();
  // Never infer the exchange from the ticker. Require the demo exchange's market response.
  for(const [symbol,m] of Object.entries(markets)){
    if(!/^(BTC|ETH|SOL|XRP|BNB|DOGE)$/.test(symbol)||!new RegExp('^KX'+symbol+'15M-[A-Z0-9-]+$').test(m?.ticker)
        ||!(Date.parse(m.close)>now()+15000 && Date.parse(m.close)<=now()+900000))continue;
    const d=await trader.market(m.ticker);
    if(d?.ticker===m.ticker && d.status==='active' && d.exchange_index===2 &&
       Date.parse(d.close_time)===Date.parse(m.close))eligible.add(m.ticker);
  }
  if(!eligible.size)throw Error('PREFLIGHT_NO_CONFIRMED_MARKET');
  if(!valid(control,until,now()))throw Error('PREFLIGHT_EXPIRED');
  const funded=async()=>{
    const b=await trader.balance(2);
    if(!Number.isSafeInteger(b?.balance)||b.balance<0)throw Error('PREFLIGHT_BAD_BALANCE');
    return b.balance>=103;
  };
  if(!await funded()){
    log('DEMO_VERIFY SHARD_2_UNFUNDED');
    if(!await setup(ctx,control.mock_setup_id))throw Error('PREFLIGHT_SETUP_UNAVAILABLE');
    let ok=false;
    for(let n=0;n<5 && now()<until;n++){
      await sleep(1500);
      if(await funded()){ok=true;break;}
    }
    if(!ok)throw Error('PREFLIGHT_UNCONFIRMED');
  }
  const latest=await ctx.readControl();
  if(!valid(latest,until,now()))throw Error('PREFLIGHT_EXPIRED');
  log('DEMO_VERIFY SHARD_2_BALANCE_CONFIRMED');
  return eligible;
}
module.exports={preflight};
