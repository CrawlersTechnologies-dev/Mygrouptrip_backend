export class QrGenerator {
  static getQrImageUrl(qrHash: string, size = 300): string {
    const encoded = encodeURIComponent(qrHash);
    return `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encoded}&margin=10`;
  }
}
