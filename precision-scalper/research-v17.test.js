'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {observation,checkpoint,checkpoints}=require('./research-v17');
const now=1800000000000;
const market=(s=15)=>({ticker:'KXBTC15M-TEST',status:'WAIT',close:new Date(now+s*1000).toISOString(),at:new Date(now-1000).toISOString(),sides:[{side:'yes',bid:.71,ask:.73},{side:'no',bid:.27,ask:.29}]});
const model={model:'proxy-average-v1',source:'test',spot:100,target:99,spotAt:now-1000,pYes:.8};
test('all 23 checkpoints accepted at exact boundaries',()=>{assert.deepEqual(checkpoints,[720,600,420,300,285,270,255,240,225,210,195,180,165,150,135,120,105,90,75,60,45,30,15]);for(const c of checkpoints)assert.equal(checkpoint(c),c);});
test('15 second cutoff and disjoint late windows',()=>{assert.equal(checkpoint(17.999),15);assert.equal(checkpoint(18),null);assert.equal(checkpoint(14.999),null);assert.equal(checkpoint(30),30);assert.equal(checkpoint(721),null);});
test('captures both sides without entry threshold',()=>{const r=observation('BTC',market(720),model,now);assert.equal(r.checkpoint,720);assert.equal(r.yes_ask,.73);assert.equal(r.no_ask,.29);assert.equal(r.p_yes,.8);assert.equal(r.seconds_left,720);});
test('stale and future quote or spot rejected',()=>{for(const at of [now-12001,now+1]){assert.equal(observation('BTC',{...market(),at:new Date(at).toISOString()},model,now),null);assert.equal(observation('BTC',market(),{...model,spotAt:at},now),null);}});
test('invalid probability and crossed or missing quotes rejected',()=>{assert.equal(observation('BTC',market(),{...model,pYes:NaN},now),null);assert.equal(observation('BTC',{...market(),sides:[{side:'yes',bid:.8,ask:.7}]},model,now),null);});
test('wrong asset and closed or error market rejected',()=>{assert.equal(observation('ETH',market(),model,now),null);for(const status of ['CLOSED','ERROR','INACTIVE','NO OPEN MARKET'])assert.equal(observation('BTC',{...market(),status},model,now),null);});

test('final five minute windows never overlap or accept below cutoff',()=>{for(let c=300;c>=30;c-=15){assert.equal(checkpoint(c-11),c);assert.equal(checkpoint(c-12),null);assert.equal(checkpoint(c-14),c===30?15:null);}});
