import {
  StellarWalletsKit,
  Networks,
  KitEventType
} from '@creit.tech/stellar-wallets-kit';

import { VarialModule } from '@creit.tech/stellar-wallets-kit/modules/varial';

import {
  WalletConnectModule,
  WalletConnectTargetChain
} from '@creit.tech/stellar-wallets-kit/modules/wallet-connect';

import {
  Account,
  BASE_FEE,
  Horizon,
  Operation,
  TransactionBuilder
} from '@stellar/stellar-sdk';

const PROJECT_ID = '436a22c7b94501013f4410de41e050ab';

const statusEl = document.getElementById('wallet-status');
const addressEl = document.getElementById('wallet-address');
const connectBtn = document.getElementById('connect-wallet');
const disconnectBtn = document.getElementById('disconnect-wallet');
const signBtn = document.getElementById('sign-test');
const signResultEl = document.getElementById('sign-result');

const horizon = new Horizon.Server('https://horizon.stellar.org');
let connectedAddress = null;

function setStatus(message) {
  statusEl.textContent = message;
}

function showAddress(address) {
  connectedAddress = address || null;
  addressEl.textContent = connectedAddress || 'Not connected';
  disconnectBtn.hidden = !connectedAddress;
  connectBtn.hidden = !!connectedAddress;
  signBtn.disabled = !connectedAddress;
}

const walletConnect = new WalletConnectModule({
  projectId: PROJECT_ID,
  metadata: {
    name: 'MayoCoin Shop',
    description: 'MayoCoin merchandise shop',
    url: 'https://shop.mayocoin.eu.org',
    icons: []
  },
  allowedChains: [WalletConnectTargetChain.PUBLIC]
});

StellarWalletsKit.init({
  modules: [
    new VarialModule(),
    walletConnect
  ],
  network: Networks.PUBLIC
});

StellarWalletsKit.on(KitEventType.STATE_UPDATED, event => {
  showAddress(event.payload.address);
});

StellarWalletsKit.on(KitEventType.DISCONNECT, () => {
  showAddress(null);
  setStatus('Wallet disconnected.');
  signResultEl.textContent = '';
});

async function waitForWalletConnect() {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await walletConnect.isAvailable()) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

connectBtn.addEventListener('click', async () => {
  connectBtn.disabled = true;
  setStatus('Opening wallet chooser…');

  try {
    const result = await StellarWalletsKit.authModal();
    showAddress(result.address);
    setStatus('Wallet connected.');
  } catch (error) {
    if (error?.message === 'The user closed the modal.') {
      setStatus('Connection cancelled.');
    } else {
      console.error('Wallet connection failed:', error);
      setStatus(error?.message || 'Wallet connection failed.');
    }
  } finally {
    connectBtn.disabled = false;
  }
});

disconnectBtn.addEventListener('click', async () => {
  try {
    await StellarWalletsKit.disconnect();
    showAddress(null);
    setStatus('Wallet disconnected.');
  } catch (error) {
    console.error('Disconnect failed:', error);
    setStatus(error?.message || 'Disconnect failed.');
  }
});

signBtn.addEventListener('click', async () => {
  if (!connectedAddress) return;

  signBtn.disabled = true;
  signResultEl.textContent = '';
  setStatus('Preparing a deliberately invalid test transaction…');

  try {
    const currentAccount = await horizon.loadAccount(connectedAddress);
    const currentSequence = BigInt(currentAccount.sequenceNumber());

    if (currentSequence <= 1n) {
      throw new Error('Account sequence is too low to create the stale-sequence test.');
    }

    // Deliberately use a sequence number one below the live account sequence.
    // This transaction is for signing-path testing only and must not be submitted.
    const staleAccount = new Account(
      connectedAddress,
      (currentSequence - 1n).toString()
    );

    const transaction = new TransactionBuilder(staleAccount, {
      fee: BASE_FEE,
      networkPassphrase: Networks.PUBLIC
    })
      .addOperation(Operation.manageData({
        name: 'MayoCoinKitTest',
        value: 'sign-only-test'
      }))
      .setTimeout(30)
      .build();

    setStatus('Requesting signature from wallet…');

    const result = await StellarWalletsKit.signTransaction(
      transaction.toXDR()
    );

    if (!result?.signedTxXdr) {
      throw new Error('The wallet did not return signed transaction XDR.');
    }

    signResultEl.textContent =
      `Signature returned successfully.\n` +
      `Signer: ${result.signerAddress || connectedAddress}\n` +
      `Signed XDR length: ${result.signedTxXdr.length} characters\n` +
      `NOT SUBMITTED.`;

    setStatus('Signing successful — signed XDR returned to the browser.');
    console.log('Sign-only test succeeded. No transaction was submitted.');
  } catch (error) {
    console.error('Signing test failed:', error);
    setStatus(error?.message || 'Signing test failed.');
    signResultEl.textContent = 'No successful signing result was received.';
  } finally {
    signBtn.disabled = !connectedAddress;
  }
});

signBtn.disabled = true;
setStatus('Initialising WalletConnect…');

waitForWalletConnect().then(ready => {
  if (ready) {
    setStatus('Ready to connect.');
    connectBtn.disabled = false;
  } else {
    setStatus('WalletConnect did not initialise. Check the browser console.');
    connectBtn.disabled = false;
  }
});
