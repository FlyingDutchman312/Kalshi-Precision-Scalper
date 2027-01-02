const zlib=require('node:zlib');const http=require('node:http'),fs=require('node:fs'),path=require('node:path');const {symbols,evaluate}=require('./core');
const {estimate,estimateDetailed,checkpoint}=require('./probability');const researchTradeHistory=require('./source-history').createSourceHistory();const researchTradeStats={};const tradeFeed=require('./trade-feed').createTradeFeed({allowSnapshot:true,onResearchTrade:process.env.SCALPER_V184_TRADE_HISTORY==='true'?(s,t)=>{const now=Date.now();const rows=researchTradeHistory.ingest(s,t,now);researchTradeStats[s]={source:t.source,samples:rows.length,firstAt:rows[0]?.at??null,lastAt:rows.at(-1)?.at??null,ready:researchTradeHistory.ready(s,t,now)};}:null});const sourceHistory=require('./source-history').createSourceHistory();const spotProvider=require('./proxy').createSpotProvider({readStream:tradeFeed.read,adaptiveSelection:true,continuity:true,onSample:(s,t)=>sourceHistory.ingest(s,t,Date.now()),isReady:(s,t)=>sourceHistory.ready(s,t,Date.now())});const readSpot=spotProvider.readSpot,providerStatus=spotProvider.status;const expanded=require('./research-v17');
const kalshiAuth=require('./kalshi-auth').createSigner();if(kalshiAuth.error)console.error(kalshiAuth.error);// v1.9.8: live order books over the authenticated WebSocket (market data only). Needs the same read key.
const bookFeed198=process.env.SCALPER_WS_BOOK==='true'&&kalshiAuth.signer?require('./kalshi-ws').createBookFeed({signer:kalshiAuth.signer,label:'production'}):null;
const kalshiReader=require('./kalshi-reader').createKalshiReader({intervalMs:8000,maxIntervalMs:30000,backoffBaseMs:30000,backoffMaxMs:300000,coordinatedPacing:true,signer:kalshiAuth.signer,signerError:kalshiAuth.error,signedPacing:{intervalMs:2000,maxIntervalMs:8000,backoffBaseMs:5000,backoffMaxMs:60000}});const url=(process.env.SUPABASE_URL||'').replace(/\/$/,'');const key=process.env.SUPABASE_SERVICE_ROLE_KEY||'';const configured=!!(url&&key);const policy={min:Number(process.env.MIN_PRICE_CENTS||90)/100,max:Number(process.env.MAX_PRICE_CENTS||96)/100,window:Number(process.env.WINDOW_SECONDS||180),minimum:15,spread:Number(process.env.MAX_SPREAD_CENTS||2)/100};if(!Object.values(policy).every(Number.isFinite)||policy.min<.5||policy.max>=1||policy.min>policy.max||policy.window>180||policy.window<15||policy.spread<0)throw Error('Invalid scanner configuration');
const state={version:require('./package.json').version,bandwidthMode:'low-v1',reportRefreshSeconds:300,settlementRefreshSeconds:300,economics:null,economicsError:null,probability:{},probabilityJournal:[],probabilityError:null,researchOnly:true,ordersEnabled:false,configured,policy,markets:{},lastPoll:null,storageError:null,settlementError:null,journal:[]};
state.expandedResearch={researchOnly:true,checkpoints:expanded.checkpoints,byAsset:{},stored:{},error:null,inventoryAt:null};
function researchStatus(symbol,reason){const a=state.expandedResearch.byAsset[symbol]||{counts:{}};a.reason=reason;a.at=new Date().toISOString();a.counts[reason]=(a.counts[reason]||0)+1;state.expandedResearch.byAsset[symbol]=a;}
let inventoryBusy=false;
async function researchInventory(){
 if(!configured||inventoryBusy)return;inventoryBusy=true;
 try{const summary={};for(const symbol of symbols){const rows=await db('?select=ticker,checkpoint,observed_at&symbol=eq.'+symbol+'&order=observed_at.desc,ticker.asc,checkpoint.asc&limit=500','GET',null,expanded.TABLE);if(!Array.isArray(rows))throw Error('invalid inventory');summary[symbol]={recentRows:rows.length,capped:rows.length===500,latest:rows[0]?.observed_at||null,byCheckpoint:Object.fromEntries(expanded.checkpoints.map(cp=>[cp,rows.filter(r=>r.checkpoint===cp).length]))};}state.expandedResearch.stored=summary;state.expandedResearch.inventoryAt=new Date().toISOString();state.expandedResearch.inventoryError=null;}catch(e){state.expandedResearch.inventoryError='Inventory read failed';}finally{inventoryBusy=false;}
}
const get=(p,opts)=>kalshiReader.get(p,opts);
// Low-priority metadata only; shared reader enforces global request pacing.
const feeReader184=require('./fee-research-v184').createFeeReader({canRead:()=>{const s=kalshiReader.status();return s.queued<5&&!(Date.parse(s.cooldownUntil)>Date.now());},get:p=>get(p,{independent:true}),write:row=>db('?on_conflict=series,checked_at','POST',row,'precision_scalper_fee_v184')});
function refreshFee184(){if(configured&&process.env.SCALPER_V184_FEE_READ==='true')void feeReader184.refresh();}
setInterval(refreshFee184,60000);

const saved=new Map();const pendingWrites=new Set();async function insertOnce(p,body,table='precision_scalper_observations'){const rows=Array.isArray(body)?body:[body];const now=Date.now();for(const [k,expiry] of saved)if(expiry<now)saved.delete(k);const keys=r=>JSON.stringify([table,r.ticker,r.checkpoint??null,r.strategy??null]);const fresh=rows.filter(r=>!saved.has(keys(r))&&!pendingWrites.has(keys(r)));if(!fresh.length)return;for(const r of fresh)pendingWrites.add(keys(r));try{await db(p,'POST',Array.isArray(body)?fresh:fresh[0],table);for(const r of fresh)saved.set(keys(r),Math.max(now,Date.parse(r.close_at)||now)+3600000);}finally{for(const r of fresh)pendingWrites.delete(keys(r));}}
async function db(p,method='GET',body,table='precision_scalper_observations'){const r=await fetch(url+'/rest/v1/'+table+p,{method,headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',Prefer:'resolution=ignore-duplicates,return=minimal'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)});if(!r.ok)throw Error(`Database HTTP ${r.status}`);return method==='GET'?r.json():null;}
async function paperRpc(name,args){if(!['scalper_paper_enter_v188','scalper_paper_settle_v188','scalper_paper_enter_v189','scalper_paper_settle_v189','scalper_paper_enter_v198','scalper_paper_settle_v198','scalper_demo_reserve_v199','scalper_gate_batch_v192','scalper_risk_contract_v192'].includes(name))throw Error('Invalid paper RPC');const response=await fetch(url+'/rest/v1/rpc/'+name,{method:'POST',headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(8000)});if(!response.ok)throw Error('Paper RPC failed');return response.json();}
let settling=false;
const {createMarketFeed,createAssetSampler}=require('./research-feed');
const execution193=require('./execution-quality-v193').createExecutionQuality({enabled:process.env.SCALPER_V193_EXECUTION_QUALITY==='true'&&process.env.SCALPER_V192_DIAGNOSTICS==='true'});
const marketFeed=createMarketFeed({get,readerStatus:kalshiReader.status,rolloverPrefetch:true,coordinatedDiscovery:process.env.SCALPER_COMBINED_DISCOVERY==='true',onMarket(symbol,m,now,requestStartedAt){
 execution193.ingest(symbol,m,now,requestStartedAt);
 liveWorker198?.track(symbol,{ticker:m.ticker,close:m.close_time});demoMirror199?.track(m.ticker,m.close_time);
 const q=evaluate(m,now,policy);
 state.markets[symbol]={...q,ticker:m.ticker,close:m.close_time,at:new Date(now).toISOString(),target:m.floor_strike??null};
 if(q.candidate&&configured)void insertOnce('?on_conflict=ticker',{ticker:m.ticker,symbol,side:q.candidate.side,ask:q.candidate.ask,bid:q.candidate.bid,seconds_left:q.seconds,observed_at:new Date(now).toISOString(),close_at:m.close_time}).catch(e=>{state.storageError=e.message;});
},onError(symbol,error){execution193.invalidate(symbol);state.markets[symbol]={status:'ERROR',error,at:new Date().toISOString()};}});
async function poll(){await marketFeed.refresh();state.lastPoll=new Date().toISOString();}
async function settle(){if(!configured||settling)return;settling=true;try{state.journal=await db('?order=observed_at.desc&limit=100');state.storageError=null;}catch(e){state.storageError=e.message;}finally{settling=false;}}
const server=http.createServer((req,res)=>{res.setHeader('Cache-Control','no-store');if(req.method!=='GET'){res.writeHead(405);return res.end();}if(req.url.split('?')[0]==='/api/health'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({version:state.version,paperTrading:state.paperTrading,multiPaperTrading:multiWorker.status(),liveBook198:bookFeed198?bookFeed198.status():{enabled:false,reason:process.env.SCALPER_WS_BOOK==='true'?'No Kalshi API key':'SCALPER_WS_BOOK is not true'},livePaper198:liveWorker198?liveWorker198.status():{enabled:false},demoOrders199:demoMirror199.status(),gateDiagnostics192:diagnostics192.status(),executionQuality193:execution193.status(),researchOnly:state.researchOnly,ordersEnabled:state.ordersEnabled,configured:state.configured,lastPoll:state.lastPoll,storageError:state.storageError,settlementError:state.settlementError,settlement:state.settlement??null,recoveryScheduler:state.recoveryScheduler??null,durableRecovery:{persistentFairnessEnabled:process.env.SCALPER_V186_FAIRNESS==='true',flagEnabled:process.env.SCALPER_V185_RECOVERY==='true',configured:!!recoveryProgress&&!!recoveryRetryQueue&&configured,lanes:Object.fromEntries([['expanded',state.expandedRecovery],['quote',state.quoteRecovery],['checkpoint184',state.checkpointRecovery184]].map(([name,r])=>[name,{lastRunAt:r?.at??null,durableRetries:r?.durableRetries??false,queuedRecovered:r?.queuedRecovered??0,reusedRecovered:r?.reusedRecovered??0,reuseChecked:r?.reuseChecked??0,apiAssets:r?.apiAssets??[],fairnessSequence:r?.fairnessSequence??null,persistentFairness:r?.persistentFairness??false,error:r?.error??null,rateLimited:r?.rateLimited??false}]))},researchCoveragePolicy:{maxQuoteAgeMs:12000,maxSpotAgeMs:12000,checkpointSeconds:expanded.checkpoints,recoveryIntervalMs:10000,recoveryMinimumGapMs:60000,recoveryMaxWaitMs:300000,recoveryMarketsPerLane:1,recoveryMaxProviderReadsPerMarket:2,qualificationRefreshRecoveryMarkets:0,coordinatedPacing:true,boundedRecovery:true,combinedDiscovery:process.env.SCALPER_COMBINED_DISCOVERY==='true'},kalshiReads:kalshiReader.status(),probabilityRecovery:state.probabilityRecovery,expandedResearch:state.expandedResearch,feeResearch184:{enabled:process.env.SCALPER_V184_FEE_READ==='true',...feeReader184.status()},experimental187:collector187.status(),research184c:{enabled:process.env.SCALPER_V184C_COLLECT==='true',...collector184c.status()},marketFeed:marketFeed.status(),spotSampler:spotSampler.status(),spotProviders:providerStatus(),tradeFeed:tradeFeed.status(),researchTradeHistory:{enabled:process.env.SCALPER_V184_TRADE_HISTORY==='true',assets:Object.fromEntries(Object.entries(researchTradeStats).map(([s,r])=>[s,{...r,sampleSpanMs:r.lastAt-r.firstAt,latestAgeMs:Math.max(0,Date.now()-r.lastAt),ready:r.ready&&Date.now()-r.lastAt<=12000&&!!tradeFeed.read(s)}]))},quoteFeed:quoteFeed.status(),quoteRecovery:state.quoteRecovery,expandedRecovery:state.expandedRecovery,checkpointRecovery184:state.checkpointRecovery184??null}));}if(req.url.split('?')[0]==='/api/quote-research'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(quoteDiagnostics.status(quoteFeed,quoteHistory,state.quoteRecovery)));}if(req.url.split('?')[0]==='/api/settlement-audit'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(audit182.status()));}if(req.url.split('?')[0]==='/settlement-audit'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(fs.readFileSync(path.join(__dirname,'public/settlement-audit.html')));}if(req.url.split('?')[0]==='/api/research-matrix'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(matrix.status()));}if(req.url.split('?')[0]==='/api/research-v184'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({enabled:process.env.SCALPER_V184_REPORT==='true',...report184.status()}));}if(req.url.split('?')[0]==='/research-v184'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(fs.readFileSync(path.join(__dirname,'public/research-v184.html')));}if(req.url.split('?')[0]==='/research-matrix'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(fs.readFileSync(path.join(__dirname,'public/research-matrix.html')));}if(handleReadiness(req.url.split('?')[0],res))return;if(handlePortfolioReport(req.url.split('?')[0],res))return;if(handleQualification(req.url.split('?')[0],res))return;if(req.url.split('?')[0]==='/api/status'){res.setHeader('Content-Type','application/json');state.kalshiReads=kalshiReader.status();state.spotProviders=providerStatus();state.quoteFeed=quoteFeed.status();const payload=JSON.stringify(state);res.setHeader('Vary','Accept-Encoding');if(/(?:^|,|\s)gzip(?:\s*(?:;|,|$))/i.test(req.headers['accept-encoding']||'')&&!/gzip\s*;\s*q=0(?:\.0+)?(?:,|$)/i.test(req.headers['accept-encoding']||'')){res.setHeader('Content-Encoding','gzip');return zlib.gzip(payload,(err,data)=>{if(err){res.removeHeader('Content-Encoding');return res.end(payload);}res.end(data);});}return res.end(payload);}if(req.url.split('?')[0]==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(fs.readFileSync(path.join(__dirname,'public/index.html')));}res.writeHead(404);res.end();});poll();settle();setInterval(poll,2000);setInterval(settle,300000);

const collector184c=require('./research-v184c').createCollector({write:row=>db('?on_conflict=ticker,checkpoint','POST',row,'precision_scalper_research_v184c')});
const modelTable='precision_scalper_probability_v11';let modelSettling=false;
async function processSpot(symbol,tick){try{if(!['BNB','DOGE'].includes(symbol)){multiWorker.ingest(symbol,tick);liveWorker198?.ingest(symbol,tick);}const history=sourceHistory.ingest(symbol,tick,Date.now());const m=state.markets[symbol];const now=Date.now();const close=Date.parse(m?.close);const seconds=(close-now)/1000;const target=m?.target==null?NaN:Number(m.target);if(!m?.ticker||!Number.isFinite(Date.parse(m.at))||now-Date.parse(m.at)<0||now-Date.parse(m.at)>12000||!Number.isFinite(seconds)||seconds<=0){researchStatus(symbol,!m?.ticker?'MARKET_MISSING':!Number.isFinite(seconds)||seconds<=0?'MARKET_CLOSED_OR_INVALID_CLOSE':!Number.isFinite(Date.parse(m.at))?'MARKET_TIMESTAMP_INVALID':now-Date.parse(m.at)<0?'MARKET_TIMESTAMP_FUTURE':'MARKET_QUOTE_STALE');state.probability[symbol]={status:'WAIT FOR MARKET',spot:tick.price,spotAt:tick.at};return;}const diagnostic=estimateDetailed(history,target,close,now);const model=diagnostic.model;if(!model){researchStatus(symbol,diagnostic.reason);state.probability[symbol]={status:'WARMUP / DATA GAP',spot:tick.price,spotAt:tick.at};return;}const yes=m.sides?.[0];const marketP=yes&&yes.bid!=null&&yes.ask!=null&&yes.bid>=0&&yes.ask<=1&&yes.ask>=yes.bid?(yes.bid+yes.ask)/2:null;state.probability[symbol]={...model,marketP,status:'UNVALIDATED PROXY',ticker:m.ticker,at:new Date(now).toISOString()};if(paperWorker && !['BNB','DOGE'].includes(symbol)){void paperWorker.sample(symbol,m,model);void multiWorker.sample(symbol,m,model);void liveWorker198?.sample(symbol,m,model,{onEntry:liveEntry198});}const cp=checkpoint(seconds);if(configured&&process.env.SCALPER_V184C_COLLECT==='true')void collector184c.sample(symbol,m,model);if(configured){const research=expanded.observation(symbol,m,model,now);if(research){try{await insertOnce('?on_conflict=ticker,checkpoint',research,expanded.TABLE);state.expandedResearch.lastAcceptedAt=research.observed_at;state.expandedResearch.error=null;researchStatus(symbol,'OBSERVATION ACCEPTED');}catch(e){state.expandedResearch.error='Expanded observation persistence failed';researchStatus(symbol,'WRITE FAILED');}}else researchStatus(symbol,expanded.checkpoint(seconds)===null?'OUTSIDE CHECKPOINT':'INVALID QUOTE OR MODEL');}if(configured&&cp!==null){try{await insertOnce('?on_conflict=ticker,checkpoint',{ticker:m.ticker,checkpoint:cp,symbol,model:model.model,observed_at:new Date(now).toISOString(),close_at:m.close,seconds_left:seconds,spot:model.spot,target,source:model.source,spot_at:new Date(model.spotAt).toISOString(),p_yes:model.pYes,market_p_yes:marketP},modelTable);}catch(e){state.probabilityError=e.message;}}}catch(e){researchStatus(symbol,'SPOT OR MODEL ERROR');state.probability[symbol]={status:'PROXY UNAVAILABLE',error:e.message};}}
// Independent experimental quote lane; never feeds original model or strategy state.
const quoteFeed=require('./quote-feed').createQuoteFeed();
const quoteHistory={},quoteBusy=new Set();
const experimental187=require('./experimental-v187');
const collector187=experimental187.createExperimentalCollector({enabled:configured&&process.env.SCALPER_V187_EXPERIMENTAL==='true',write:row=>db('?on_conflict=ticker,checkpoint,model,source','POST',row,experimental187.TABLE)});
const quoteDiagnostics=require('./quote-diagnostics').createQuoteDiagnostics({db});
if(configured){void quoteDiagnostics.refresh();setInterval(quoteDiagnostics.refresh,300000);}
async function quoteResearch(symbol){
 if(quoteBusy.has(symbol))return;quoteBusy.add(symbol);
 try{const tick=quoteFeed.read(symbol),now=Date.now();if(!tick){quoteDiagnostics.stage(symbol,'WAITING FOR FRESH QUOTE');return;}
 multiWorker.ingest(symbol,tick);liveWorker198?.ingest(symbol,tick);const history=quoteHistory[symbol]||[];if(!history.some(x=>x.at===tick.at))history.push(tick);
 quoteHistory[symbol]=history.filter(x=>x.at>=now-190000).sort((a,b)=>a.at-b.at);
 const m=state.markets[symbol];if(!m?.ticker||m.target==null){quoteDiagnostics.stage(symbol,'WAITING FOR MARKET');return;}
 const diagnostic=estimateDetailed(quoteHistory[symbol],Number(m.target),Date.parse(m.close),now);const model=diagnostic.model;if(!model){quoteDiagnostics.stage(symbol,diagnostic.reason);return;}
 model.model='proxy-average-bbo-experimental-v1';
 void collector187.sample(symbol,m,model);if(paperWorker)void paperWorker.sample(symbol,m,model);void multiWorker.sample(symbol,m,model);void liveWorker198?.sample(symbol,m,model,{onEntry:liveEntry198});
 const record=expanded.observation(symbol,m,model,now);
 if(!configured){quoteDiagnostics.stage(symbol,'STORAGE NOT CONFIGURED');return;}
 if(record){await insertOnce('?on_conflict=ticker,checkpoint',record,'precision_scalper_quote_v175');quoteDiagnostics.acknowledge(symbol);quoteDiagnostics.stage(symbol,'OBSERVATION ACKNOWLEDGED');}else quoteDiagnostics.stage(symbol,expanded.checkpoint((Date.parse(m.close)-now)/1000)===null?'WAITING FOR CHECKPOINT':'INVALID MARKET QUOTE OR MODEL');
 }catch(e){quoteDiagnostics.stage(symbol,'WRITE OR MODEL ERROR','Experimental observation failed');}finally{quoteBusy.delete(symbol);}
}
const durable=require('./durable-settlement').createDurable({db,get,maxMarkets:1});
const diagnostics192=require('./gate-diagnostics-v192').createDiagnostics({enabled:configured&&process.env.SCALPER_V192_DIAGNOSTICS==='true',write:args=>paperRpc('scalper_gate_batch_v192',args)});
const multiWorker=require('./paper-worker-v189').createMultiWorker({enabled:configured&&process.env.SCALPER_V189_PAPER_ONLY==='true',diagnosticsOnly:configured&&process.env.SCALPER_V192_DIAGNOSTICS==='true'&&process.env.SCALPER_V189_PAPER_ONLY!=='true',rpc:paperRpc,db,durable,diagnostics:diagnostics192,shadowCandidate:c=>execution193.candidate(c)});
if(configured&&process.env.SCALPER_V192_DIAGNOSTICS==='true')setInterval(()=>void diagnostics192.flush(),60000);
setInterval(()=>{void multiWorker.refresh();},60000);
// v1.9.8 live-book paper ledger. Off unless SCALPER_V198_PAPER=true and the WebSocket book feed is on.
const liveWorker198=bookFeed198&&configured&&process.env.SCALPER_V198_PAPER==='true'?require('./paper-live-v198').createLiveWorker({enabled:true,rpc:paperRpc,db,durable,feed:bookFeed198,config:{maxSpotAgeMs:Number(process.env.SCALPER_V198_MAX_SPOT_AGE_MS)||3000}}):(bookFeed198?{track:(s,m)=>bookFeed198.track(m.ticker,m.close),ingest(){},sample:async()=>false,refresh:async()=>{},status:()=>({enabled:false})}:null);
// v1.9.9 Kalshi DEMO exchange mirror (fake money). Off unless SCALPER_DEMO_ORDERS=true, the separate
// KALSHI_DEMO_API_KEY_ID / KALSHI_DEMO_API_PRIVATE_KEY are set, the v198 paper ledger is on, and the database stop row
// (scalper_demo_control_v199) has been switched to stopped=false. Production keys can never sign a demo order.
const demoAuth199=process.env.SCALPER_DEMO_ORDERS==='true'?require('./kalshi-auth').createDemoSigner():{signer:null,error:null};
if(demoAuth199.error)console.error('Demo: '+demoAuth199.error);
const demoOn199=!!(demoAuth199.signer&&configured&&liveWorker198?.status().enabled);
const demoMirror199=require('./demo-mirror-v199').createDemoMirror({enabled:demoOn199,
 trader:demoOn199?require('./kalshi-demo-trader').createDemoTrader({signer:demoAuth199.signer}):null,
 demoFeed:demoOn199?require('./kalshi-ws').createBookFeed({url:require('./kalshi-ws').DEMO_URL,signer:demoAuth199.signer,label:'demo'}):null,
 prod:bookFeed198,markets:()=>state.markets,
 readControl:async()=>{const rows=await db('?select=stopped,verify_until,mock_setup_id&id=eq.1&limit=1','GET',null,'scalper_demo_control_v199');return rows?.[0];},
 rpc:paperRpc,db,config:{contracts:Math.min(25,Math.max(1,Number(process.env.SCALPER_DEMO_CONTRACTS)||5))}});
// Accepted live-book entries are mirrored to the demo exchange (no-op when the mirror is off).
const liveEntry198=e=>{void demoMirror199.onEntry(e);};
if(demoOn199){
 setInterval(()=>{void demoMirror199.refresh();},5000);
 setInterval(()=>{void demoMirror199.verifyTick();},500);
}
if(liveWorker198)setInterval(()=>{void liveWorker198.refresh();},60000);
tradeFeed.start();setInterval(tradeFeed.watchdog,5000);quoteFeed.start();setInterval(()=>{quoteFeed.watchdog();for(const s of ['BNB','DOGE'])void quoteResearch(s);},2000);
const spotSampler=createAssetSampler({readSpot,onTick:processSpot,onError(symbol,e){researchStatus(symbol,'SPOT OR MODEL ERROR');state.probability[symbol]={status:'PROXY UNAVAILABLE',error:e.message};}});
function probabilityPoll(){for(const symbol of symbols)void spotSampler.sample(symbol);}
async function probabilitySettle(){if(!configured||modelSettling)return;modelSettling=true;try{state.probabilityJournal=await db('?order=observed_at.desc&limit=100','GET',null,modelTable);state.probabilityError=null;}catch(e){state.probabilityError=e.message;}finally{modelSettling=false;}}
probabilityPoll();probabilitySettle();setInterval(probabilityPoll,2000);setInterval(probabilitySettle,300000);

const {report}=require('./economics');const {diagnostics}=require('./edge-research');let economicsBusy=false;
async function economicsRefresh(){if(!configured||economicsBusy)return;economicsBusy=true;try{let rows=[];for(let offset=0;offset<10000;offset+=500){const batch=await db('?select=*&order=observed_at.desc,ticker.asc&limit=500&offset='+offset);rows.push(...batch);if(batch.length<500)break;}const unique=[...new Map(rows.map(r=>[r.ticker,r])).values()];const stats=report(unique);state.economics={...stats,limitReached:rows.length>=10000,byAsset:Object.fromEntries(symbols.map(a=>{const {recent,points,...summary}=report(unique.filter(r=>r.symbol===a));return [a,summary]})),at:new Date().toISOString()};state.economicsError=null;}catch(e){state.economicsError=e.message;}finally{economicsBusy=false;}}
economicsRefresh();setInterval(economicsRefresh,300000);

const {policies,assess}=require('./strategies');const strategyTable='precision_scalper_strategies_v13';
state.strategies={policies,status:{},report:null,writeError:null,readError:null};let strategyBusy=false,strategyRefreshBusy=false;
async function strategyPoll(){if(strategyBusy||!configured)return;strategyBusy=true;try{const now=Date.now(),rows=[];for(const symbol of symbols){const evaluations=assess(state.markets[symbol],state.probability[symbol],now);state.strategies.status[symbol]=Object.fromEntries(Object.entries(evaluations).map(([k,v])=>[k,v.reason]));for(const v of Object.values(evaluations))if(v.candidate)rows.push({...v.candidate,symbol});}if(rows.length)await insertOnce('?on_conflict=strategy,ticker',rows,strategyTable);state.strategies.writeError=null;}catch(e){state.strategies.writeError=e.message;}finally{strategyBusy=false;}}
async function strategyRefresh(){if(strategyRefreshBusy||!configured)return;strategyRefreshBusy=true;try{const summaries={};for(const strategy of Object.keys(policies)){let rows=[];for(let offset=0;offset<10000;offset+=500){const batch=await db('?strategy=eq.'+strategy+'&order=observed_at.desc,ticker.asc&limit=500&offset='+offset,'GET',null,strategyTable);rows.push(...batch);if(batch.length<500)break;}const r=report(rows);summaries[strategy]={...r,diagnostics:diagnostics(rows),recent:r.recent.slice(0,20),limitReached:rows.length>=10000,byAsset:Object.fromEntries(symbols.map(a=>{const {recent,points,...s}=report(rows.filter(r=>r.symbol===a));return [a,s]})),byTime:Object.fromEntries([[15,30],[30,60],[60,120],[120,180]].map(([lo,hi],i)=>{const {recent,points,...s}=report(rows.filter(r=>r.seconds_left>=(i===0?lo:lo+Number.EPSILON)&&r.seconds_left<=hi&&(i===0||r.seconds_left>lo)));return [`${lo}-${hi}s`,s]}))};}state.strategies.report=summaries;state.strategies.at=new Date().toISOString();state.strategies.readError=null;}catch(e){state.strategies.readError=e.message;}finally{strategyRefreshBusy=false;}}
strategyPoll();strategyRefresh();setInterval(strategyPoll,5000);setInterval(strategyRefresh,300000);


// One settlement worker replaces three independent market-detail request loops.

const settlementRefresher=durable;
const paperWorker=require('./paper-worker-v188').createPaperWorker({enabled:configured&&process.env.SCALPER_V188_PAPER_ONLY==='true'&&process.env.SCALPER_V192_DIAGNOSTICS!=='true',rpc:paperRpc,db,durable});
state.paperTrading=paperWorker.status();
setInterval(()=>{state.paperTrading=paperWorker.status();},5000);
setInterval(()=>{void paperWorker.refresh();},60000);
async function refreshSettlements(){
  if(!configured)return;
  const result=await settlementRefresher.refresh();
  if(!result)return;
  state.settlement=settlementRefresher.status();state.settlementError=result.error;
  // Refresh the journals after results have been persisted, without more Kalshi reads.
  await Promise.all([settle(),probabilitySettle()]);
}
const matrix=require('./research-matrix').createMatrix({db,durable});
const audit182=require('./audit-reader-v182').createAuditReader({db});
const report184=require('./report-reader-v184').createReportReader({db});
function refreshReport184(){if(configured&&process.env.SCALPER_V184_REPORT==='true'&&!audit182.status().busy)void report184.refresh();}
setTimeout(refreshReport184,180000);setInterval(refreshReport184,3600000);

if(configured){setTimeout(()=>void audit182.refresh(),60000);setInterval(()=>void audit182.refresh(),1800000);}
if(configured){void matrix.refresh();setInterval(matrix.refresh,300000);}
const probabilityRecovery=require('./probability-recovery').createProbabilityRecovery({db,durable,reader:kalshiReader,maxMarkets:1});
const recoveryProgress=process.env.SCALPER_V185_RECOVERY==='true'?require('./recovery-progress').createProgress({db}):null;
const recoveryRetryQueue=recoveryProgress?require('./recovery-retry-queue').createRetryQueue({db}):null;
const recoveryFairness=recoveryRetryQueue&&process.env.SCALPER_V186_FAIRNESS==='true'?require('./recovery-fairness').createFairness({db}):null;
const expandedRecovery=require('./expanded-recovery').createExpandedRecovery({db,durable,reader:kalshiReader,progress:recoveryProgress,retryQueue:recoveryRetryQueue,fairness:recoveryFairness,maxMarkets:1});
const quoteRecovery=require('./expanded-recovery').createExpandedRecovery({db,durable,reader:kalshiReader,progress:recoveryProgress,retryQueue:recoveryRetryQueue,fairness:recoveryFairness,table:'precision_scalper_quote_v175',assets:['BNB','DOGE'],maxMarkets:1});
const checkpointRecovery184=require('./expanded-recovery').createExpandedRecovery({db,durable,reader:kalshiReader,progress:recoveryProgress,retryQueue:recoveryRetryQueue,fairness:recoveryFairness,table:'precision_scalper_research_v184c',points:require('./research-v184c').checkpoints,maxMarkets:1});
const qualification = require('./qualification').createQualification({ db, get, table: strategyTable, durable });
let recoveryBusy=false;
const scheduler=require('./recovery-scheduler').createRecoveryScheduler({minimumGapMs:60000,maxWaitMs:300000,protectLive:true,boundedRecovery:true,reader:kalshiReader,marketStatus:marketFeed.status,lanes:[
 {name:'settlement',run:refreshSettlements},
 {name:'probability',run:async()=>{await probabilityRecovery.refresh();state.probabilityRecovery=probabilityRecovery.status();}},
 {name:'checkpoint184',run:async()=>{await checkpointRecovery184.refresh();state.checkpointRecovery184=checkpointRecovery184.status();}},
 {name:'expanded',run:async()=>{await expandedRecovery.refresh();state.expandedRecovery=expandedRecovery.status();}},
 {name:'quote',run:async()=>{await quoteRecovery.refresh();state.quoteRecovery=quoteRecovery.status();}},
 {name:'qualification',run:async()=>qualification.refresh({maxRecoveryMarkets:1})}
]});
async function recoveryCycle(){
 if(!configured||recoveryBusy)return;
 recoveryBusy=true;
 try{await scheduler.run();}finally{state.recoveryScheduler=scheduler.status();recoveryBusy=false;}
}
void recoveryCycle();setInterval(recoveryCycle,10000);

function handleQualification(route, res) {
  if (route === '/api/qualification') {
    const status = configured ? qualification.status() :
      { researchOnly: true, qualified: false, error: 'Research database is not configured' };
    res.writeHead(status.error ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status));
    return true;
  }
  if (route === '/qualification') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(fs.readFileSync(path.join(__dirname, 'public/qualification.html')));
    return true;
  }
  return false;
}
if (configured) {
  qualification.refresh({maxRecoveryMarkets:0});
  setInterval(()=>qualification.refresh({maxRecoveryMarkets:0}), 300_000);
}
const {createPortfolioReport,REFRESH}=require('./paper-report-v190');
const portfolioReport=createPortfolioReport({db});
function handlePortfolioReport(route,res){
 if(route==='/api/paper-portfolios'){
  const status=portfolioReport.status();
  res.writeHead(configured&&status.ready&&!status.stale?200:503,{'Content-Type':'application/json'});
  res.end(JSON.stringify(status.ready&&!status.stale?status:{...status,accounts:[],qualifiedCount:0,ready:false}));
  return true;
 }
 if(route==='/portfolios'){
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(fs.readFileSync(path.join(__dirname,'public/portfolios.html')));return true;
 }
 return false;
}
if(configured){setTimeout(()=>void portfolioReport.refresh(),15000);setInterval(()=>void portfolioReport.refresh(),REFRESH);}
void researchInventory();setInterval(researchInventory,300000);
server.listen(Number(process.env.PORT||3000),'0.0.0.0');

// Read-only, bounded readiness audit; opt-in separately from simulated portfolios.
const readiness191=require('./demo-readiness-v191').createReadiness({db,readContract:()=>paperRpc('scalper_risk_contract_v192',{})});
function handleReadiness(route,res){if(route!=='/api/demo-readiness')return false;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({enabled:process.env.SCALPER_V191_READINESS==='true',...readiness191.status()}));return true;}
if(configured&&process.env.SCALPER_V191_READINESS==='true'){setTimeout(()=>void readiness191.refresh(),20000);setInterval(()=>void readiness191.refresh(),300000);}
// v1.9.5 research only (default off): 5-second ticks for favorites in the last 6 minutes. Own table, no order path.
const fineTicks195=(process.env.SCALPER_FINE_TICKS==='true'&&configured)?require('./fine-ticks-v195').createFineTicks({getMarket:s=>state.markets[s],getSpot:s=>state.probability[s],symbols:(process.env.SCALPER_FINE_SYMBOLS||'BTC,ETH,SOL,XRP').split(',').map(s=>s.trim()).filter(s=>symbols.includes(s)),db,verify:(t,c)=>durable.verify(t,c)}):null;
if(fineTicks195){setInterval(()=>{fineTicks195.tick();state.fineTicks195=fineTicks195.status();},5000);setInterval(()=>void fineTicks195.flush(),30000);setInterval(()=>void fineTicks195.settle(),60000);}
const depth196=(process.env.SCALPER_DEPTH_LOG==='true'&&configured)?require('./depth-v196').createDepthLogger({getMarket:s=>state.markets[s],fetchBook:(t,d)=>get('/markets/'+t+'/orderbook?depth='+d,{independent:true}),canRead:()=>{const s=kalshiReader.status();return s.queued<=1&&!(Date.parse(s.cooldownUntil)>Date.now());},db,symbols:(process.env.SCALPER_DEPTH_SYMBOLS||'BTC,ETH,SOL,XRP').split(',').map(s=>s.trim()).filter(s=>symbols.includes(s))}):null;
if(depth196){setInterval(()=>{void depth196.tick().then(()=>{state.depth196=depth196.status();});},5000);setInterval(()=>void depth196.flush(),30000);}
const settleFlow197=(process.env.SCALPER_SETTLE_FLOW==='true'&&configured)?require('./settle-flow-v197').createSettleFlow({getMarket:s=>state.markets[s],get:(p,o)=>get(p,o),canRead:()=>{const s=kalshiReader.status();return s.queued<=1&&!(Date.parse(s.cooldownUntil)>Date.now());},db,symbols:(process.env.SCALPER_SETTLE_FLOW_SYMBOLS||symbols.join(',')).split(',').map(s=>s.trim()).filter(s=>symbols.includes(s))}):null;
if(settleFlow197){setInterval(()=>settleFlow197.observe(),15000);setInterval(()=>{void settleFlow197.work().then(()=>{state.settleFlow197=settleFlow197.status();});},30000);}
