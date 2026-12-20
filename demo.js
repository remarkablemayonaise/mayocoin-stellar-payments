import QRCode from 'qrcode';
import {
  initialiseWalletConnect,
  connectWallet,
  disconnectWallet,
  signXDR,
} from './walletconnect.bundle.js';

import {
  Horizon,
  TransactionBuilder,
  Operation,
  Networks,
  BASE_FEE,
} from '@stellar/stellar-sdk';

const status = document.getElementById('status');
const connectButton = document.getElementById('connect');
const disconnectButton = document.getElementById('disconnect');
const pairing = document.getElementById('pairing');
const pairingUri = document.getElementById('pairing-uri');
const qr = document.getElementById('qr');
const address = document.getElementById('address');

function showPairing(uri) {
  pairing.hidden = false;
  pairingUri.textContent = uri;
  QRCode.toCanvas(qr, uri, {
    width: 256,
    margin: 2,
    errorCorrectionLevel: 'M',
  }).catch(error => {
    status.textContent = 'QR error: ' + error.message;
  });
}

function showConnected(publicKey) {
  address.textContent = publicKey || '';
  status.textContent = publicKey ? 'Connected to Stellar mainnet.' : 'Not connected.';
  connectButton.hidden = Boolean(publicKey);
  disconnectButton.hidden = !publicKey;
  pairing.hidden = true;
  document.getElementById('sign-test').disabled = !publicKey;
}

connectButton.addEventListener('click', async () => {
  connectButton.disabled = true;
  status.textContent = 'Connecting…';

  try {
    const publicKey = await connectWallet(showPairing);
    showConnected(publicKey);
  } catch (error) {
    status.textContent = 'Connection failed: ' + error.message;
  } finally {
    connectButton.disabled = false;
  }
});

disconnectButton.addEventListener('click', async () => {
  disconnectButton.disabled = true;
  try {
    await disconnectWallet();
    showConnected(null);
  } catch (error) {
    status.textContent = 'Disconnect failed: ' + error.message;
  } finally {
    disconnectButton.disabled = false;
  }
});

document.getElementById('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(pairingUri.textContent);
    status.textContent = 'Pairing URI copied.';
  } catch {
    status.textContent = 'Copy unavailable. Select and copy the URI manually.';
  }
});

document.getElementById('sign-test').addEventListener('click', async () => {
  const button = document.getElementById('sign-test');
  const result = document.getElementById('sign-result');
  const publicKey = address.textContent.trim();

  if (!publicKey) {
    result.textContent = 'Connect LOBSTR first.';
    return;
  }

  button.disabled = true;
  result.textContent = 'Preparing test transaction…';

  try {
    const server = new Horizon.Server('https://horizon.stellar.org');
    const account = await server.loadAccount(publicKey);

    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: Networks.PUBLIC,
    })
      .addOperation(Operation.manageData({
        name: 'mayocoin-walletconnect-test',
        value: 'sign-only-test',
      }))
      .setTimeout(300)
      .build();

    result.textContent = 'Please review the signing request in LOBSTR…';
    const signedXDR = await signXDR(transaction.toXDR());

    if (!signedXDR) throw new Error('No signed XDR returned.');

    result.textContent =
      'SUCCESS: LOBSTR returned signed XDR. It has NOT been submitted.';
  } catch (error) {
    result.textContent = 'Signing test failed: ' + error.message;
  } finally {
    button.disabled = false;
  }
});

try {
  const result = await initialiseWalletConnect({
    onUri: showPairing,
    onDisconnect: () => showConnected(null),
  });

  showConnected(result.connected ? result.address : null);
  connectButton.disabled = false;
} catch (error) {
  status.textContent = 'Initialisation failed: ' + error.message;
  connectButton.disabled = true;
}
