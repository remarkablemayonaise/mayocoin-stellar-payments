import SignClient from '@walletconnect/sign-client';

const PROJECT_ID = '436a22c7b94501013f4410de41e050ab';
const CHAIN_ID = 'stellar:pubnet';

let client;
let session;
let pendingApproval;

export async function initialiseWalletConnect({ onUri = () => {}, onDisconnect = () => {} } = {}) {
  client = await SignClient.init({
    projectId: PROJECT_ID,
    metadata: {
      name: 'MayoCoin Shop',
      description: 'MayoCoin merchandise shop',
      url: 'https://shop.mayocoin.eu.org',
      icons: [],
    },
  });

  client.on('display_uri', ({ uri }) => onUri(uri));

  client.on('session_delete', () => {
    session = undefined;
    onDisconnect();
  });

  const existing = client.session.getAll().find(s =>
    s.namespaces?.stellar?.chains?.includes(CHAIN_ID) &&
    s.namespaces?.stellar?.methods?.includes('stellar_signXDR')
  );

  if (existing) session = existing;

  return {
    connected: Boolean(session),
    address: getAddress(),
  };
}

export async function connectWallet(onUri = () => {}) {
  if (!client) throw new Error('WalletConnect has not been initialised.');
  if (session && getAddress()) return getAddress();

  const { uri, approval } = await client.connect({
    requiredNamespaces: {
      stellar: {
        methods: ['stellar_signXDR'],
        chains: [CHAIN_ID],
        events: [],
      },
    },
  });

  if (uri) onUri(uri);

  pendingApproval = approval;

  try {
    const approved = await approval();
    const stellar = approved.namespaces?.stellar;

    if (!stellar?.chains?.includes(CHAIN_ID) ||
        !stellar?.methods?.includes('stellar_signXDR')) {
      throw new Error('Wallet did not approve the required Stellar network and signing method.');
    }

    session = approved;

    const address = getAddress();
    if (!address) {
      session = undefined;
      throw new Error('Wallet connected without a valid Stellar public address.');
    }

    return address;
  } finally {
    pendingApproval = undefined;
  }
}

export function getAddress() {
  const accounts = session?.namespaces?.stellar?.accounts || [];
  const account = accounts.find(a => a.startsWith(`${CHAIN_ID}:`));
  const parts = account?.split(':');
  const address = parts?.length === 3 ? parts[2] : null;

  return /^G[A-Z2-7]{55}$/.test(address || '') ? address : null;
}

export async function signXDR(xdr) {
  if (!client || !session) throw new Error('Connect a Stellar wallet first.');
  if (typeof xdr !== 'string' || !xdr.trim()) throw new Error('A transaction XDR is required.');

  const result = await client.request({
    topic: session.topic,
    chainId: CHAIN_ID,
    request: {
      method: 'stellar_signXDR',
      params: { xdr },
    },
  });

  if (typeof result?.signedXDR !== 'string' || !result.signedXDR) {
    throw new Error('Wallet did not return a signed transaction.');
  }

  return result.signedXDR;
}

export async function disconnectWallet() {
  if (!client || !session) return;

  const current = session;
  session = undefined;

  await client.disconnect({
    topic: current.topic,
    reason: { code: 6000, message: 'Disconnected by user' },
  });
}

export function isConnected() {
  return Boolean(session && getAddress());
}
