'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {allocation}=require('./paper-compounding-v189');
const size=(equityCents,overrides={})=>allocation({equityCents,cashCents:equityCents,remainingDailyRiskCents:equityCents,remainingDrawdownCents:equityCents,...overrides});
test('ten percent allocation compounds and contracts with realized equity',()=>{for(const [equity,target] of [[5000,500],[10000,1000],[12500,1250],[100000,10000],[10009,1000]])assert.deepEqual(size(equity),{targetCents:target,budgetCents:target,riskLimited:false});});
test('cash and independent daily and drawdown limits override target',()=>{for(const key of ['cashCents','remainingDailyRiskCents','remainingDrawdownCents'])assert.deepEqual(size(10000,{[key]:300}),{targetCents:1000,budgetCents:300,riskLimited:true});assert.equal(size(10000,{remainingDailyRiskCents:-1}).budgetCents,0);});
test('invalid and unrealized balance inputs fail closed',()=>{assert.throws(()=>size(10000,{cashCents:10001}));assert.throws(()=>size(NaN));assert.throws(()=>size(10000,{remainingDrawdownCents:1.5}));});
