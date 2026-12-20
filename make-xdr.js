const fs = require('fs');
const S = require('@stellar/stellar-sdk');

const q = JSON.parse(fs.readFileSync('/tmp/payreq.json', 'utf8'));

// Purchaser's testnet public key — this wallet signs the payment.
const CUSTOMER = 'GCPQ7ABAKZYJJLDTR44JJ3WQQMA7YPQ47YJVMHSIEH4BXMI2RNMUCEH2';

const horizon = new S.Horizon.Server('https://horizon-testnet.stellar.org');

(async () => {
  const account = await horizon.loadAccount(CUSTOMER);
  const usdc = new S.Asset('USDC', q.settlement.issuer);

  const send = q.pay_with.asset === 'XLM'
    ? S.Asset.native()
    : new S.Asset(q.pay_with.asset, q.pay_with.issuer);

  const path = (q.pay_with.path || []).map(a =>
    a.asset_type === 'native'
      ? S.Asset.native()
      : new S.Asset(a.asset_code, a.asset_issuer)
  );

  const op = q.pay_with.asset === 'USDC'
    ? S.Operation.payment({
        destination: q.destination,
        asset: usdc,
        amount: q.settlement.amount
      })
    : S.Operation.pathPaymentStrictReceive({
        sendAsset: send,
        sendMax: q.pay_with.send_max,
        destination: q.destination,
        destAsset: usdc,
        destAmount: q.settlement.amount,
        path
      });

  const tx = new S.TransactionBuilder(account, {
    fee: S.BASE_FEE,
    networkPassphrase: S.Networks.TESTNET
  })
    .addOperation(op)
    .addMemo(S.Memo.text(q.memo))
    .setTimeout(600)
    .build();

  console.log('Transaction hash: ' + Buffer.from(tx.hash()).toString('hex'));
  console.log('Network:     testnet');
  console.log('Signer:      ' + CUSTOMER);
  console.log('Pays:        up to ' + q.pay_with.send_max + ' ' + q.pay_with.asset);
  console.log('Shop gets:   ' + q.settlement.amount + ' USDC');
  console.log('Destination: ' + q.destination);
  console.log('Memo:        ' + q.memo);
  console.log('Valid for:   10 minutes');
  console.log('\nUnsigned XDR:\n');
  console.log(tx.toXDR());
})().catch(e => {
  console.error('Failed:', e.message);
  process.exit(1);
});
