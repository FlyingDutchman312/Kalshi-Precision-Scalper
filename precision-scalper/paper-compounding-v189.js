'use strict';
// Paper simulation only. Target 10% of realized equity, subject to cash and risk capacity.
// Integer cents, floor rounding; never size from unrealized gains.
function allocation({equityCents,cashCents,remainingDailyRiskCents,remainingDrawdownCents}){
 const values=[equityCents,cashCents,remainingDailyRiskCents,remainingDrawdownCents];
 if(!values.every(Number.isSafeInteger)||equityCents<0||cashCents<0||cashCents>equityCents)throw Error('Invalid portfolio allocation inputs');
 const targetCents=Math.floor(equityCents/10);
 const budgetCents=Math.max(0,Math.min(targetCents,cashCents,remainingDailyRiskCents,remainingDrawdownCents));
 return {targetCents,budgetCents,riskLimited:budgetCents<targetCents};
}
module.exports={allocation};
