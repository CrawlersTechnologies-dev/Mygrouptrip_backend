import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { prisma } from '../shared/database/prisma.client.js';
import { httpError } from '../utils/httpError.js';
import { sendSecurityOtpEmail } from './emailService.js';
import { Msg91Service } from './msg91.service.js';

interface StoredOtp {
  codeHash?: string;
  reqId?: string;
  expiresAt: number;
  failedAttempts: number;
  channel: 'email' | 'phone';
  destination: string;
  verifying: boolean;
}

const otpStore = new Map<string, StoredOtp>();
const hash = (code: string) => createHash('sha256').update(code).digest();

export class BankSecurityOtpService {
  static async requestDeleteOtp(params: {
    userId: string;
    accountId: string;
    preferredChannel?: 'email' | 'phone';
  }): Promise<{ ok: boolean; channel: 'email' | 'phone'; destination: string }> {
    if (params.preferredChannel && !['email', 'phone'].includes(params.preferredChannel)) {
      throw httpError(400, 'Please select email or mobile SMS for verification.');
    }
    const user = await prisma.user.findUnique({ where: { user_id: params.userId }, include: { host_profile: true } });
    if (!user) throw httpError(404, 'User account not found. Please sign in again.');
    const email = (user.email || '').trim();
    const rawPhone = (user.phone || user.host_profile?.contact_phone || '').trim();
    const channel = params.preferredChannel || (email ? 'email' : 'phone');
    if (channel === 'email' && !email) throw httpError(400, 'No registered email found. Please select mobile SMS.');
    if (channel === 'phone' && !rawPhone) throw httpError(400, 'No registered phone found. Please select email.');
    const destination = channel === 'phone' ? Msg91Service.normalizePhone(rawPhone).e164Phone : email;
    const key = `bank_del:${params.accountId}:${params.userId}`;
    // Invalidate the previous challenge; a failed dispatch must not report success.
    otpStore.delete(key);
    for (const [storedKey, challenge] of otpStore) {
      if (challenge.expiresAt <= Date.now()) otpStore.delete(storedKey);
    }
    if (otpStore.size >= 5000) throw httpError(503, 'Security verification is busy. Please try again shortly.');
    const challenge: StoredOtp = { expiresAt: Date.now() + 10 * 60 * 1000, failedAttempts: 0, channel, destination, verifying: false };
    if (channel === 'phone') {
      const sent = await Msg91Service.sendOtp(destination);
      if (!sent.reqId) throw httpError(502, 'SMS provider did not accept the verification request. Please try again.');
      challenge.reqId = sent.reqId;
    } else {
      const code = String(randomInt(100000, 1000000));
      await sendSecurityOtpEmail(email, code, 'Bank Account Removal');
      challenge.codeHash = hash(code).toString('hex');
    }
    otpStore.set(key, challenge);
    const masked = channel === 'email'
      ? `${email.split('@')[0].slice(0, 2)}***@${email.split('@')[1]}`
      : `${destination.slice(0, -10)} ******${destination.slice(-4)}`;
    return { ok: true, channel, destination: masked };
  }

  static async verifyDeleteOtp(accountId: string, userId: string, code: string): Promise<void> {
    const key = `bank_del:${accountId}:${userId}`;
    const stored = otpStore.get(key);
    if (!stored || stored.expiresAt <= Date.now()) {
      otpStore.delete(key);
      throw httpError(400, 'Security OTP has expired or was not requested. Please request a new code.');
    }
    if (!/^\d{6}$/.test(code.trim())) throw httpError(400, 'Please enter the 6-digit verification code.');
    if (stored.verifying) throw httpError(409, 'Verification is already in progress. Please wait.');
    stored.verifying = true;
    try {
      if (stored.channel === 'phone') {
        const result = await Msg91Service.verifyOtp(stored.reqId!, code.trim(), stored.destination);
        if (!result.verified || result.phone !== stored.destination) throw httpError(400, 'Invalid verification code. Please try again.');
      } else if (!stored.codeHash || !timingSafeEqual(Buffer.from(stored.codeHash, 'hex'), hash(code.trim()))) {
        throw httpError(400, 'Invalid verification code. Please try again.');
      }
      if (otpStore.get(key) !== stored) throw httpError(400, 'A newer code was requested. Please enter the latest code.');
      otpStore.delete(key);
    } catch (error) {
      stored.failedAttempts++;
      if (stored.failedAttempts >= 5 && otpStore.get(key) === stored) otpStore.delete(key);
      throw error;
    } finally {
      stored.verifying = false;
    }
  }
}
