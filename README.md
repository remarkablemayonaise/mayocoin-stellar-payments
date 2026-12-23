# MayoCoin Shop

Live shop: https://shop.mayocoin.eu.org

See NIGGLES.md for outstanding work.

## Project status

The `mainnet-promotion` branch is the mainnet-oriented development line. The shop is live. Changes to payments, orders, fulfilment and databases must be treated as production-sensitive.

This repository is not necessarily identical to the currently deployed version. Check the live deployment before making changes.

## Main components

- `server.js` — shop API and backend order/payment handling.
- `payment.js` and `payment.html` — browser checkout and payment flow.
- `payment-recovery.js` — payment recovery decisions.
- `stellar-results.js` — Stellar transaction result decoding.
- `walletconnect.js` — WalletConnect integration.
- `wallet-test-server.js` — local wallet test server.
- `verifier-tests.js` — mainnet verifier test harness.
- `wrong-memo-test.js` — incorrect-memo verification test.
- `wallet-polyfills.js` — browser wallet dependency polyfills.

Generated browser bundles are currently tracked. Do not remove them without checking deployment dependencies.
