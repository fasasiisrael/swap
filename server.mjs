import http from 'node:http';
import { pathToFileURL } from 'node:url';

const CHAIN = 4663;
const RPC = process.env.ROBINHOOD_RPC || 'https://rpc.mainnet.chain.robinhood.com';
const API = 'https://trade-api.gateway.uniswap.org/v1';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const ROUTER = '0x204faca1764b154221e35c0d20abb3c525710498';
const ETH = '0x0000000000000000000000000000000000000000';
const MAX160 = (1n << 160n) - 1n;

function fail(message, details) { throw Object.assign(new Error(message), { details }); }
function address(s) {
  if (typeof s !== 'string' || !/^0x[0-9a-f]{40}$/i.test(s)) fail('Invalid address');
  return s.toLowerCase();
}
function word(n) { n = BigInt(n); if (n < 0n || n >= (1n<<256n)) fail('Invalid uint256'); return n.toString(16).padStart(64,'0'); }
function aw(a) { return address(a).slice(2).padStart(64,'0'); }
function amountUnits(s,d) {
  if (typeof s !== 'string' || !/^\d{1,60}(\.\d{1,36})?$/.test(s)) fail('Amount must be a positive decimal string');
  const [i,f=''] = s.split('.');
  if (d > 36 || f.length > d) fail('Invalid token precision');
  const n = BigInt(i)*10n**BigInt(d)+BigInt(f.padEnd(d,'0')||'0');
  if (n <= 0n || n > MAX160) fail('Amount outside Permit2 range');
  return n;
}
async function jsonFetch(url, options) {
  const res = await fetch(url,{...options,signal:AbortSignal.timeout(18000)});
  const data = await res.json();
  if (!res.ok) fail('Upstream HTTP '+res.status,data);
  return data;
}
async function rpc(method,params=[]) {
  const r = await jsonFetch(RPC,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  if (r.error) fail(method+' failed',r.error);
  if (!('result' in r)) fail('Invalid RPC response');
  return r.result;
}
async function uni(path,body) {
  if (!process.env.UNISWAP_API_KEY) fail('Set UNISWAP_API_KEY on the server before requesting a quote');
  return jsonFetch(API+path,{method:'POST',headers:{'content-type':'application/json','x-api-key':process.env.UNISWAP_API_KEY,'x-universal-router-version':'2.1.2'},body:JSON.stringify(body)});
}
async function checkChain() {
  if (BigInt(await rpc('eth_chainId')) !== BigInt(CHAIN)) fail('RPC chain ID mismatch');
}
const call = (to,data,from) => rpc('eth_call',[{to,data,...(from?{from}:{})},'latest']);
function tx(from,to,data) { return {from,to,data,value:'0x0',chainId:CHAIN}; }
function uintAt(hex,i=0) {
  if (!/^0x[0-9a-f]+$/i.test(hex) || hex.length < 2+64*(i+1)) fail('Malformed contract result');
  return BigInt('0x'+hex.slice(2+64*i,66+64*i));
}
async function probe(t) {
  const {from,to,data,value} = t;
  try {
    const result = await rpc('eth_call',[{from,to,data,value},'latest']);
    // ERC20 approve returning false is not a usable approval.
    if (data.startsWith('0x095ea7b3') && result !== '0x' && uintAt(result) !== 1n) fail('Token approve returned false');
    const gas = await rpc('eth_estimateGas',[{from,to,data,value}]);
    const gasPrice = await rpc('eth_gasPrice');
    const native = BigInt(await rpc('eth_getBalance',[from,'latest']));
    const estimatedCost = BigInt(gas)*BigInt(gasPrice);
    if (estimatedCost > native) fail('Insufficient estimated native gas balance');
    return {ok:true,gas,gasPrice,estimatedCostWei:estimatedCost.toString(),result};
  } catch(e) { return {ok:false,error:e.message,details:e.details??null}; }
}
async function inspect(wallet,token) {
  await checkChain();
  const [balance,decimals,allowance,permit,native,block,nonce] = await Promise.all([
    call(token,'0x70a08231'+aw(wallet)),
    call(token,'0x313ce567'),
    call(token,'0xdd62ed3e'+aw(wallet)+aw(PERMIT2)),
    call(PERMIT2,'0x927da105'+aw(wallet)+aw(token)+aw(ROUTER)),
    rpc('eth_getBalance',[wallet,'latest']),
    rpc('eth_getBlockByNumber',['latest',false]),
    rpc('eth_getTransactionCount',[wallet,'latest'])
  ]);
  return {wallet,token,chainId:CHAIN,decimals:Number(uintAt(decimals)),balanceRaw:uintAt(balance).toString(),nativeWei:BigInt(native).toString(),erc20Allowance:uintAt(allowance).toString(),permit2Allowance:uintAt(permit).toString(),permit2Expiration:Number(uintAt(permit,1)),permit2Nonce:uintAt(permit,2).toString(),blockTimestamp:Number(BigInt(block.timestamp)),nonce:Number(BigInt(nonce))};
}
function validatedSwap(raw,wallet) {
  if (!raw || address(raw.to)!==ROUTER || address(raw.from)!==wallet || Number(raw.chainId)!==CHAIN || BigInt(raw.value??0)!==0n) fail('Unexpected swap destination, sender, chain, or value');
  if (typeof raw.data !== 'string' || !/^0x(?:[a-f0-9]{2})+$/i.test(raw.data) || !['0x3593564c','0x24856bc3'].includes(raw.data.slice(0,10))) fail('Unexpected router calldata');
  return tx(wallet,ROUTER,raw.data);
}
async function plan(b) {
  const wallet=address(b.wallet), token=address(b.token);
  if (token===ETH || token===PERMIT2 || token===ROUTER) fail('Input must be an ERC20 token');
  const slippage=Number(b.slippage??2.5);
  if (!Number.isFinite(slippage)||slippage<0.1||slippage>3) fail('Slippage must be 0.1–3 percent');
  const state=await inspect(wallet,token);
  const n=amountUnits(b.amount,state.decimals);
  if (n>BigInt(state.balanceRaw)) fail('Insufficient token balance',state);
  const request={type:'EXACT_INPUT',amount:n.toString(),tokenInChainId:CHAIN,tokenOutChainId:CHAIN,tokenIn:token,tokenOut:ETH,swapper:wallet,slippageTolerance:slippage,protocols:['V4'],routingPreference:'BEST_PRICE',generatePermitAsTransaction:true};
  const q=await uni('/quote',request);
  if (q.routing!=='CLASSIC') fail('Not a classic AMM route',q.routing);
  const output=q.quote?.output, input=q.quote?.input;
  if (!input || address(input.token)!==token || BigInt(input.amount)!==n || !output || address(output.token)!==ETH || address(output.recipient)!==wallet || BigInt(output.amount)<=0n || BigInt(output.minimumAmount??0)<=0n) fail('Quote input, output, recipient or minimum not verified',q.quote);
  if (BigInt(output.minimumAmount)>BigInt(output.amount) || BigInt(output.minimumAmount)*10000n < BigInt(output.amount)*BigInt(10000-Math.round(slippage*100))-10000n) fail('Quote minimum below allowed slippage');
  const quote={input,output,quoteId:q.quote.quoteId,route:q.quote.route,txFailureReasons:q.quote.txFailureReasons??q.txFailureReasons??null};
  let next,kind;
  if (BigInt(state.erc20Allowance)<n) {
    kind='erc20-approval';
    next=tx(wallet,token,'0x095ea7b3'+aw(PERMIT2)+word(n));
  } else if (BigInt(state.permit2Allowance)<n || state.permit2Expiration<state.blockTimestamp+180) {
    kind='permit2-approval';
    // Explicit finite allowance, expires in 20 minutes. No batch or typed signature.
    next=tx(wallet,PERMIT2,'0x87517c45'+aw(token)+aw(ROUTER)+word(n)+word(state.blockTimestamp+1200));
  } else {
    kind='swap';
    let raw=q.swapTransaction;
    if (!raw) {
      if (q.permitData && !q.permitTransaction) fail('API unexpectedly requires a signature; refusing to construct swap',quote);
      const response=await uni('/swap',{quote:q.quote,simulateTransaction:true});
      raw=response.swap;
    }
    next=validatedSwap(raw,wallet);
  }
  const simulation=await probe(next);
  return {state,quote,kind,simulation,transaction:simulation.ok?next:null,warning:'A successful simulation is not a guarantee. Review in wallet. Replan after each confirmed transaction.'};
}
async function diagnose(b) {
  const wallet=address(b.wallet), token=address(b.token);
  const state=await inspect(wallet,token);
  const n=amountUnits(b.amount,state.decimals);
  if(n>BigInt(state.balanceRaw))fail('Insufficient balance',state);
  const poolManager='0x8366a39cc670b4001a1121b8f6a443a643e40951';
  const block=await rpc('eth_blockNumber');
  // Calls only. No signing, no transaction broadcast, no state changes.
  async function test(name,from,to,data,returnsBool=false) {
    try {
      const result=await rpc('eth_call',[{from,to,data,value:'0x0'},block]);
      if(returnsBool && result!=='0x' && uintAt(result)!==1n) return {name,ok:false,result,error:'ERC20 returned false or non-standard result'};
      return {name,ok:true,result};
    } catch(e) {return {name,ok:false,error:e.message,details:e.details??null};}
  }
  const tests=[];
  // Pin control reads and transfer tests to the same block.
  const pinnedBalance=uintAt(await rpc('eth_call',[{from:wallet,to:token,data:'0x70a08231'+aw(wallet)},block]));
  const implementationSlot='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
  let implementation, proxyError;
  try {
    const storage=await rpc('eth_getStorageAt',[token,implementationSlot,block]);
    implementation='0x'+storage.slice(-40);
  } catch(e) { proxyError=e.message; }
  const neutral='0x1111111111111111111111111111111111111111';
  tests.push(await test('ERC20 transfer from holder to PoolManager',wallet,token,'0xa9059cbb'+aw(poolManager)+word(n),true));
  tests.push(await test('ERC20 transferFrom by Permit2 to PoolManager',PERMIT2,token,'0x23b872dd'+aw(wallet)+aw(poolManager)+word(n),true));
  tests.push(await test('Permit2 transferFrom by router to PoolManager',ROUTER,PERMIT2,'0x36c78516'+aw(wallet)+aw(poolManager)+word(n)+aw(token)));
  for(const [label,recipient] of [['neutral address',neutral],['self',wallet],['PoolManager',poolManager]]) {
    for(const [size,quantity] of [['zero',0n],['one base unit',1n],['requested amount',n]]) {
      tests.push(await test('Control: '+size+' transfer to '+label,wallet,token,'0xa9059cbb'+aw(recipient)+word(quantity),true));
    }
  }
  let trace;
  try {trace=await rpc('debug_traceCall',[{from:wallet,to:token,data:'0xa9059cbb'+aw(poolManager)+word(n)},block,{tracer:'callTracer'}]);}
  catch(e){trace={unavailable:true,error:e.message,details:e.details??null};}
  return {state,amountRaw:n.toString(),poolManager,block,pinnedBalanceRaw:pinnedBalance.toString(),implementation,proxyError,allowances:{erc20Sufficient:BigInt(state.erc20Allowance)>=n,permit2Sufficient:BigInt(state.permit2Allowance)>=n,permit2Unexpired:state.permit2Expiration>state.blockTimestamp},tests,trace,warning:'Read-only isolated calls, not a full swap. Contract callers are simulated; tx.origin/context may differ from a real routed swap. No tokens moved. Never broadcast these diagnostic calls, including neutral-address transfers.'};
}
async function txInfo(hash) {
  if (typeof hash!=='string'||!/^0x[0-9a-f]{64}$/i.test(hash)) fail('Invalid transaction hash');
  await checkChain();
  const [transaction,receipt]=await Promise.all([rpc('eth_getTransactionByHash',[hash]),rpc('eth_getTransactionReceipt',[hash])]);
  let trace;
  if (receipt?.status==='0x0') {
    try { trace=await rpc('debug_traceTransaction',[hash,{tracer:'callTracer'}]); }
    catch(e) { trace={unavailable:true,reason:e.message,details:e.details}; }
  }
  return {transaction,receipt,trace};
}
const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Robinhood Swap Lab</title><style>body{font:16px system-ui;max-width:720px;margin:32px auto;padding:0 16px}label{display:block;margin:14px 0}input{box-sizing:border-box;width:100%;padding:10px}button{padding:12px;margin:5px 4px 5px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eee;padding:12px;color:#111}small{display:block}</style><h1>Robinhood Swap Lab</h1><p>V4 token to native ETH. Every transaction is separate; no private keys or automatic broadcasting. Quotes are not guaranteed exits.</p><label>Wallet <input id="wallet" placeholder="Connect or enter public address"></label><button id="connect">Connect wallet / switch to Robinhood</button><label>Token contract <input id="token" placeholder="0x…"></label><label>Amount (human units) <input id="amount" value="5000"></label><label>Slippage (%) <input id="slippage" value="2.5" type="number" min=".1" max="3" step=".1"></label><button id="inspect">Inspect balances</button><button id="diagnose">Diagnose transfer failure (read-only)</button><button id="plan">Quote & simulate next step</button><button id="send" disabled>Review next transaction in wallet</button><p id="status"></p><pre id="result"></pre><script>
let current=null,generated=0;
const el=id=>document.getElementById(id), get=id=>el(id).value.trim();
const show=x=>{el('result').textContent=JSON.stringify(x,null,2)};
const reset=()=>{current=null;el('send').disabled=true};
for(const id of ['wallet','token','amount','slippage'])el(id).addEventListener('input',reset);
async function post(path,b){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});const j=await r.json();show(j);if(!r.ok)throw Error(j.error||'Request failed');return j}
const robinhoodChain={chainId:'0x1237',chainName:'Robinhood Chain',nativeCurrency:{name:'Ether',symbol:'ETH',decimals:18},rpcUrls:['https://rpc.mainnet.chain.robinhood.com/'],blockExplorerUrls:['https://robinhoodchain.blockscout.com/']};
async function walletReady(allowSwitch=false){
  const provider=window.ethereum;
  if(!provider)throw Error('Install the MetaMask or Rabby desktop extension, or open this app in a wallet browser. MetaMask web alone does not inject a wallet provider.');
  const accounts=await provider.request({method:'eth_requestAccounts'});
  if(!accounts.length)throw Error('No wallet account connected');
  if(Number(await provider.request({method:'eth_chainId'}))!==4663){
    if(!allowSwitch)throw Error('Wrong network. Click Connect wallet to switch to Robinhood Chain, then generate a fresh plan.');
    try{await provider.request({method:'wallet_switchEthereumChain',params:[{chainId:robinhoodChain.chainId}]});}
    catch(e){
      if(Number(e.code)!==4902)throw e;
      await provider.request({method:'wallet_addEthereumChain',params:[robinhoodChain]});
      if(Number(await provider.request({method:'eth_chainId'}))!==4663)await provider.request({method:'wallet_switchEthereumChain',params:[{chainId:robinhoodChain.chainId}]});
    }
  }
  if(Number(await provider.request({method:'eth_chainId'}))!==4663)throw Error('Network switch not confirmed');
  const selected=await provider.request({method:'eth_accounts'});
  if(!selected.length)throw Error('No wallet account connected');
  return selected[0];
}
window.ethereum?.on?.('chainChanged',()=>{reset();el('status').textContent='Network changed. Connect wallet and generate a fresh plan.'});
window.ethereum?.on?.('accountsChanged',()=>{reset();el('status').textContent='Account changed. Connect wallet and generate a fresh plan.'});
function run(fn){return async()=>{try{el('status').textContent='Working…';await fn();el('status').textContent='Done';}catch(e){el('status').textContent=e.message;}}}
el('connect').onclick=run(async()=>{reset();el('wallet').value=await walletReady(true)});
el('diagnose').onclick=run(async()=>{reset();await post('/diagnose',{wallet:get('wallet'),token:get('token'),amount:get('amount')})});
el('inspect').onclick=run(async()=>{reset();await post('/inspect',{wallet:get('wallet'),token:get('token')})});
el('plan').onclick=run(async()=>{reset();const p=await post('/plan',{wallet:get('wallet'),token:get('token'),amount:get('amount'),slippage:get('slippage')});if(p.simulation.ok&&p.transaction){current=p;generated=Date.now();el('send').disabled=false}});
el('send').onclick=run(async()=>{const p=current;reset();if(!p||Date.now()-generated>60000)throw Error('Plan expired: quote again');const account=await walletReady();if(account.toLowerCase()!==p.transaction.from.toLowerCase())throw Error('Wallet mismatch');if(!confirm('Review '+p.kind+' in your wallet. Continue only if wallet simulation and details are correct.'))return;const {chainId,...t}=p.transaction;const hash=await ethereum.request({method:'eth_sendTransaction',params:[t]});show({hash,message:'Wait for confirmation in your wallet, then quote & simulate again. Never repeat a pending transaction.'})});
</script></html>`;
async function body(req) {
  if (!String(req.headers['content-type']).startsWith('application/json')) fail('Expected application/json');
  let s=''; for await(const c of req){s+=c;if(s.length>8192)fail('Body too large');}
  return JSON.parse(s);
}
export function start() {
  const host=process.env.HOST||'127.0.0.1',port=Number(process.env.PORT||8787);
  return http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Frame-Options','DENY');
    const send=(status,obj)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(obj))};
    try {
      if (req.headers.origin && req.headers.origin!==('http://'+req.headers.host) && req.headers.origin!==('https://'+req.headers.host)) return send(403,{error:'Cross-origin request denied'});
      if(req.method==='GET'&&req.url==='/'){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});return res.end(PAGE);}
      if(req.method==='GET'&&req.url==='/health')return send(200,{chainId:CHAIN,apiKeyConfigured:!!process.env.UNISWAP_API_KEY});
      if(req.method!=='POST')return send(404,{error:'Not found'});
      const b=await body(req);
      if(req.url==='/diagnose')return send(200,await diagnose(b));
      if(req.url==='/inspect')return send(200,await inspect(address(b.wallet),address(b.token)));
      if(req.url==='/plan')return send(200,await plan(b));
      if(req.url==='/transaction')return send(200,await txInfo(b.hash));
      return send(404,{error:'Not found'});
    }catch(e){return send(400,{error:e.message,details:e.details??null});}
  }).listen(port,host,()=>console.log('Swap Lab listening on '+host+':'+port));
}
export {amountUnits,word,aw,validatedSwap};
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)start();
