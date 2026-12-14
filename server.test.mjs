import test from 'node:test';
import assert from 'node:assert/strict';
import {amountUnits,word,aw,validatedSwap} from './server.mjs';
const wallet='0x1111111111111111111111111111111111111111';
const router='0x204faca1764b154221e35c0d20abb3c525710498';
test('decimal conversion is exact',()=>{
  assert.equal(amountUnits('5000',18),5000n*10n**18n);
  assert.equal(amountUnits('1.23',6),1230000n);
  for(const bad of ['0','-1','1e6','1.0000001']) assert.throws(()=>amountUnits(bad,6));
});
test('ABI words are padded and validated',()=>{
  assert.equal(word(1).length,64);
  assert.equal(aw(wallet).length,64);
  assert.throws(()=>word(-1));
  assert.throws(()=>aw('0x123'));
});
test('router transaction rejects unexpected chain, recipient contract or value',()=>{
  const t={from:wallet,to:router,chainId:4663,value:'0x0',data:'0x3593564c00'};
  assert.equal(validatedSwap(t,wallet).to,router);
  for(const change of [{chainId:1},{to:wallet},{from:router},{value:'0x1'},{data:'0x095ea7b3'}]) assert.throws(()=>validatedSwap({...t,...change},wallet));
});
