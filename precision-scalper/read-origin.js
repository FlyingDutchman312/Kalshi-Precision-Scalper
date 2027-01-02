'use strict';
const READ_BASE='https://external-api-read.kalshi.com/trade-api/v2';
const LEGACY_BASE='https://external-api.kalshi.com/trade-api/v2';
// Existing records remain immutable. Only new reads and newly constructed URLs use READ_BASE.
function validSource(url,ticker) {
  return [READ_BASE,LEGACY_BASE].some(base=>url===base+'/markets/'+ticker || url===base+'/historical/markets/'+ticker);
}
module.exports={READ_BASE,validSource};
