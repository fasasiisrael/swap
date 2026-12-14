# Robinhood Swap Lab

A local-first, experimental Node.js API and wallet-connected page for selling ERC-20 tokens to native ETH on Robinhood Chain (4663) using Uniswap V4. The service never receives a private key, recovery phrase or signed transaction. It uses normal single transactions rather than smart-account batches.

## Start

Requires Node.js 22+ (use a current patched release). No npm dependencies.

```sh
git clone https://github.com/fasasiisrael/swap.git
cd swap
cp .env.example .env
# Set UNISWAP_API_KEY in .env (do not commit it).
npm test
npm start
```

Get an API key from https://developers.uniswap.org/dashboard. The RPC defaults to Robinhood's rate-limited public endpoint; set ROBINHOOD_RPC to your own provider endpoint if needed.

Open http://127.0.0.1:8787 in a desktop browser with an injected wallet. Select Robinhood Chain, connect the account holding the tokens, enter the actual token contract, choose 5000 tokens for an initial diagnostic, then Inspect and Quote & simulate next step. Review the result. If simulation passes, use the review button to open your wallet's normal transaction confirmation. Cancel if the wallet flags failure or unexpected changes. Wait for confirmation before requesting a fresh plan. Never repeat a pending transaction.

Mobile: localhost on a phone is not the desktop's localhost. To use Rabby's in-app browser on a phone, host the service privately over HTTPS with authentication and rate limiting. This prototype intentionally binds to localhost; it does not implement public-service authentication, TLS or WalletConnect. Do not expose it directly to the internet.

## Endpoints

- GET /health — process configuration (not a live chain health test).
- POST /inspect — {wallet, token}; reads balance, decimals, native ETH, ERC20 allowance to Permit2, Permit2 allowance/expiry to router, and account nonce. No Uniswap key required.
- POST /plan — {wallet, token, amount:"5000", slippage:2.5}; V4-only exact-input quote for native ETH, returns a single next transaction **only** if eth_call and eth_estimateGas pass. Each confirmed approval requires a fresh plan.
- POST /transaction — {hash}; fetches transaction/receipt, attempts call trace for failed on-chain transactions. Public RPC may not expose debug methods.

Example (replace values with your own public wallet and token addresses):

```sh
curl -s http://127.0.0.1:8787/inspect -H 'Content-Type: application/json' -d '{"wallet":"0x1111111111111111111111111111111111111111","token":"0x2222222222222222222222222222222222222222"}'
```

The sequence is a finite ERC20 approval if needed, a finite Permit2 router approval (20-minute expiry) if needed, then the swap. Existing unlimited approvals are not automatically revoked; review and revoke obsolete approvals separately. No API-generated approval transactions are signed blindly. The wallet remains responsible for reviewing and signing all transactions. Never transfer tokens directly to a router.

This prototype trusts Uniswap's authenticated Trading API to encode swap calldata and validates its stated quote input/output/recipient/minimum, router address, chain and native value. It does not independently decode every nested router command or prove actual output balance deltas. A successful call and gas estimate do not guarantee execution. A token can restrict transfers by address or change code; a pool can remove liquidity. Failed simulations are diagnostic results, not permission to force transactions. No guarantee of recovery or profit. No fees are added by this service.

## References

- https://docs.robinhood.com/chain/connecting/
- https://developers.uniswap.org/docs/protocols/v4/deployments
- https://developers.uniswap.org/docs/api-reference/aggregator_quote
- https://developers.uniswap.org/docs/api-reference/create_swap_transaction
- https://developers.uniswap.org/docs/trading/swapping-api/supported-chains

## Validation status

Unit tests cover input precision, ABI word encoding, and basic router transaction guards. Run locally before use. Live quote, approval and swap execution require a valid API key, live RPC and the user's wallet; they have not been verified by these unit tests.
