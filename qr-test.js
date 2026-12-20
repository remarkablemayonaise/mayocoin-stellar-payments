import QRCode from 'qrcode';

const target = document.getElementById('qr');
QRCode.toCanvas(target, 'wc:test-pairing-uri', {
  width: 256,
  margin: 2,
  errorCorrectionLevel: 'M',
});
