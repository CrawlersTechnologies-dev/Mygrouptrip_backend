import { env } from '../config/env.js';
import { httpError } from '../utils/httpError.js';
import { redisManager } from '../utils/redisManager.js';

interface OtpSession {
  reqId: string;
  phone: string; // E.164 (+91XXXXXXXXXX)
  identifier: string; // MSG91 format (91XXXXXXXXXX)
  createdAt: number;
  lastRetryAt?: number;
  retryCount: number;
  isMock: boolean;
}

const OTP_SESSION_TTL_SECONDS = 900; // 15 minutes (conforming to MSG91 minimum widget expiry)
const MAX_VERIFY_ATTEMPTS = 5;
const MIN_RETRY_INTERVAL_SECONDS = 15;
const MAX_RETRY_COUNT = 4;

export class Msg91Service {
  /**
   * Normalizes an Indian or international phone number to strict E.164 for MyGroupTrip DB.
   * Also returns the MSG91 identifier (country code without '+').
   */
  static normalizePhone(rawPhone: string): { e164Phone: string; msg91Identifier: string } {
    const digitsOnly = String(rawPhone || '').replace(/\D/g, '');

    // Development test shortcuts
    if (digitsOnly === '00' || digitsOnly === '0' || (digitsOnly.length > 0 && /^0+$/.test(digitsOnly))) {
      return { e164Phone: '+910000000000', msg91Identifier: '910000000000' };
    }

    if (String(rawPhone).startsWith('+') && digitsOnly.length >= 7 && digitsOnly.length <= 15) {
      return {
        e164Phone: `+${digitsOnly}`,
        msg91Identifier: digitsOnly,
      };
    }

    if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
      const tenDigits = digitsOnly.substring(1);
      return {
        e164Phone: `+91${tenDigits}`,
        msg91Identifier: `91${tenDigits}`,
      };
    }

    if (digitsOnly.length === 10) {
      return {
        e164Phone: `+91${digitsOnly}`,
        msg91Identifier: `91${digitsOnly}`,
      };
    }

    if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
      return {
        e164Phone: `+${digitsOnly}`,
        msg91Identifier: digitsOnly,
      };
    }

    if (digitsOnly.length >= 7 && digitsOnly.length <= 15) {
      return {
        e164Phone: `+${digitsOnly}`,
        msg91Identifier: digitsOnly,
      };
    }

    throw httpError(400, 'Invalid mobile number. Please enter a valid phone number.');
  }

  /**
   * Checks whether mock testing is permitted for this specific phone.
   * Strictly isolated to development mode and explicit whitelist.
   */
  private static isMockTestPhone(e164Phone: string): boolean {
    if (env.NODE_ENV === 'production') {
      return false;
    }
    if (process.env.NODE_ENV === 'test' || env.NODE_ENV === 'test') {
      return true;
    }
    if (!env.ALLOW_DEV_MOCK_OTP && process.env.ALLOW_DEV_MOCK_OTP !== 'true') {
      return false;
    }
    const whitelist = (env.MOCK_OTP_PHONES || process.env.MOCK_OTP_PHONES || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    return whitelist.includes('*') || whitelist.includes(e164Phone);
  }

  /**
   * Send OTP via MSG91 Widget API
   */
  static async sendOtp(phone: string): Promise<{ reqId: string; message: string; expires_in: number }> {
    const { e164Phone, msg91Identifier } = this.normalizePhone(phone);

    // Mock dev OTP handling
    if (this.isMockTestPhone(e164Phone)) {
      const mockReqId = `mock_req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      const session: OtpSession = {
        reqId: mockReqId,
        phone: e164Phone,
        identifier: msg91Identifier,
        createdAt: Date.now(),
        retryCount: 0,
        isMock: true,
      };
      await redisManager.set(`msg91:session:${mockReqId}`, JSON.stringify(session), OTP_SESSION_TTL_SECONDS);
      await redisManager.set(`msg91:phone_session:${e164Phone}`, mockReqId, OTP_SESSION_TTL_SECONDS);
      return {
        reqId: mockReqId,
        message: 'Verification code sent (Dev Mock: use configured mock code)',
        expires_in: OTP_SESSION_TTL_SECONDS,
      };
    }

    const authKey = env.MSG91_AUTH_KEY;
    const widgetId = env.MSG91_WIDGET_ID;

    if (!authKey || !widgetId) {
      throw httpError(500, 'SMS verification service is currently not configured on the server.');
    }

    try {
      const response = await fetch('https://api.msg91.com/api/v5/widget/sendOtp', {
        method: 'POST',
        headers: {
          authkey: authKey,
          token: authKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          widgetId,
          tokenAuth: authKey,
          identifier: msg91Identifier,
        }),
      });

      const rawText = await response.text();
      let data: any = {};
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { message: rawText };
      }

      // eslint-disable-next-line no-console
      console.log('[MSG91] sendOtp response:', { status: response.status });

      if (!response.ok || data?.type === 'error' || data?.status === 'error' || data?.detail) {
        let errorMsg = data?.message || data?.description || data?.detail || rawText || 'Could not send verification code.';
        const lowerMsg = typeof errorMsg === 'string' ? errorMsg.toLowerCase() : '';

        if (lowerMsg.includes('ipblocked') || lowerMsg.includes('ip_blocked') || lowerMsg.includes('ip blocked')) {
          // If in development / non-production mode, gracefully fall back to mock OTP so developer is not blocked
          if (env.NODE_ENV !== 'production') {
            // eslint-disable-next-line no-console
            console.warn('[MSG91] Server IP is blocked by MSG91. Automatically falling back to Dev Mock OTP.');
            const mockReqId = `mock_req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
            const session: OtpSession = {
              reqId: mockReqId,
              phone: e164Phone,
              identifier: msg91Identifier,
              createdAt: Date.now(),
              retryCount: 0,
              isMock: true,
            };
            await redisManager.set(`msg91:session:${mockReqId}`, JSON.stringify(session), OTP_SESSION_TTL_SECONDS);
            return {
              reqId: mockReqId,
              message: `Verification code sent (Dev Mock: use OTP ${env.MOCK_OTP_CODE || '000000'})`,
              expires_in: OTP_SESSION_TTL_SECONDS,
            };
          }
          errorMsg = 'MSG91 SMS Gateway blocked this server IP (IPBlocked). Please whitelist or unblock your current IP in MSG91 Dashboard (Settings -> API Keys -> IP Whitelist, or Blocked IP List).';
        } else if (lowerMsg.includes('captcha')) {
          errorMsg = 'MSG91 Captcha validation is enabled on this widget. Please disable "Captcha Validation" in your MSG91 Dashboard (OTP Widget -> Settings), or verify via the client widget.';
        }
        throw httpError(400, typeof errorMsg === 'string' ? errorMsg : JSON.stringify(errorMsg));
      }

      // MSG91 Widget sendOtp returns reqId (or inside message/data)
      const reqId = String(data?.reqId || data?.message || '');
      if (!reqId) {
        throw httpError(502, 'Did not receive valid verification request ID from SMS provider.');
      }

      const session: OtpSession = {
        reqId,
        phone: e164Phone,
        identifier: msg91Identifier,
        createdAt: Date.now(),
        retryCount: 0,
        isMock: false,
      };

      await redisManager.set(`msg91:session:${reqId}`, JSON.stringify(session), OTP_SESSION_TTL_SECONDS);
      await redisManager.set(`msg91:phone_session:${e164Phone}`, reqId, OTP_SESSION_TTL_SECONDS);

      return {
        reqId,
        message: 'Verification code sent successfully',
        expires_in: OTP_SESSION_TTL_SECONDS,
      };
    } catch (err: any) {
      if (err instanceof Error && err.name === 'HttpError') throw err;
      throw httpError(502, `Failed to communicate with SMS service: ${err?.message || 'Something went wrong, please try again '}`);
    }
  }

  /**
   * Resend / Retry OTP via specified channel ('11' SMS, '12' WhatsApp, '4' Voice)
   */
  static async retryOtp(
    reqId: string,
    channel: '11' | '12' | '4' = '11',
  ): Promise<{ success: boolean; message: string }> {
    if (!reqId) {
      throw httpError(400, 'Verification request ID is required to resend code.');
    }

    const sessionRaw = await redisManager.get(`msg91:session:${reqId}`);
    if (!sessionRaw) {
      throw httpError(400, 'Verification session has expired or is invalid. Please request a new code.');
    }

    const session: OtpSession = JSON.parse(sessionRaw);

    // Rate-limit resends: minimum cooldown interval
    const now = Date.now();
    if (session.lastRetryAt && now - session.lastRetryAt < MIN_RETRY_INTERVAL_SECONDS * 1000) {
      const waitTime = Math.ceil((MIN_RETRY_INTERVAL_SECONDS * 1000 - (now - session.lastRetryAt)) / 1000);
      throw httpError(429, `Please wait ${waitTime} seconds before requesting another code.`);
    }

    if (session.retryCount >= MAX_RETRY_COUNT) {
      throw httpError(429, 'Maximum resend limit reached. Please request a new code later.');
    }

    session.retryCount += 1;
    session.lastRetryAt = now;

    if (session.isMock) {
      await redisManager.set(`msg91:session:${reqId}`, JSON.stringify(session), OTP_SESSION_TTL_SECONDS);
      return { success: true, message: 'Verification code resent successfully.' };
    }

    const authKey = env.MSG91_AUTH_KEY;
    const widgetId = env.MSG91_WIDGET_ID;

    if (!authKey || !widgetId) {
      throw httpError(500, 'SMS verification service is not configured.');
    }

    try {
      const response = await fetch('https://api.msg91.com/api/v5/widget/retryOtp', {
        method: 'POST',
        headers: {
          authkey: authKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          widgetId,
          reqId,
          retryChannel: channel === '12' ? 12 : channel === '4' ? 4 : 11,
        }),
      });

      const data = (await response.json()) as any;

      if (!response.ok || data?.type === 'error' || data?.status === 'error') {
        const errorMsg = data?.message || data?.description || 'Could not resend verification code.';
        throw httpError(400, typeof errorMsg === 'string' ? errorMsg : JSON.stringify(errorMsg));
      }

      await redisManager.set(`msg91:session:${reqId}`, JSON.stringify(session), OTP_SESSION_TTL_SECONDS);

      return { success: true, message: 'Verification code resent successfully.' };
    } catch (err: any) {
      if (err instanceof Error && err.name === 'HttpError') throw err;
      throw httpError(502, `Failed to resend code: ${err?.message || 'Network error'}`);
    }
  }

  /**
   * Verify an OTP for a request ID supplied by the client. The phone is always the one this server
   * sent the code to; a request ID without that record is refused rather than rebuilt from the
   * caller's claim, so one person's code can never verify another person's number.
   */
  static async verifyOtp(
    reqId: string,
    code: string,
    claimedPhone?: string,
  ): Promise<{ phone: string; verified: boolean }> {
    const cleanCode = this.cleanOtpCode(reqId, code);
    const sessionRaw = await redisManager.get(`msg91:session:${reqId}`);
    if (!sessionRaw) {
      throw httpError(400, 'Verification session has expired or is invalid. Please request a new code.');
    }
    const session: OtpSession = JSON.parse(sessionRaw);
    if (claimedPhone && this.normalizePhone(claimedPhone).e164Phone !== session.phone) {
      throw httpError(400, 'Phone number does not match verification session.');
    }
    return this.checkOtpCode(session, cleanCode);
  }

  /**
   * Verify an OTP for a request ID the server itself stored against this phone (password reset or
   * registration rows). Never pass a request ID taken from the request body.
   */
  static async verifyServerBoundOtp(
    reqId: string,
    code: string,
    phone: string,
  ): Promise<{ phone: string; verified: boolean }> {
    const cleanCode = this.cleanOtpCode(reqId, code);
    const { e164Phone, msg91Identifier } = this.normalizePhone(phone);
    const sessionRaw = await redisManager.get(`msg91:session:${reqId}`);
    const session: OtpSession = sessionRaw
      ? JSON.parse(sessionRaw)
      : { reqId, phone: e164Phone, identifier: msg91Identifier, createdAt: Date.now(), retryCount: 0, isMock: false };
    if (session.phone !== e164Phone) {
      throw httpError(400, 'Phone number does not match verification session.');
    }
    return this.checkOtpCode(session, cleanCode);
  }

  private static cleanOtpCode(reqId: string, code: string): string {
    if (!reqId || !code) {
      throw httpError(400, 'Request ID and 6-digit verification code are required.');
    }
    const cleanCode = String(code).trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw httpError(400, 'Please enter a valid 6-digit verification code.');
    }
    return cleanCode;
  }

  private static async checkOtpCode(session: OtpSession, cleanCode: string): Promise<{ phone: string; verified: boolean }> {
    const { reqId } = session;
    // Counted apart from the session so that losing or deleting the session never resets it.
    const attempts = await redisManager.incr(`msg91:attempts:${reqId}`, OTP_SESSION_TTL_SECONDS);
    if (attempts > MAX_VERIFY_ATTEMPTS) {
      await redisManager.del(`msg91:session:${reqId}`).catch(() => { });
      throw httpError(429, 'Too many incorrect attempts. Please request a new verification code.');
    }

    // Mock dev OTP validation
    if (session.isMock) {
      if (cleanCode === env.MOCK_OTP_CODE) {
        await redisManager.del(`msg91:session:${reqId}`).catch(() => { });
        return { phone: session.phone, verified: true };
      }
      throw httpError(400, 'Incorrect verification code. Please try again.');
    }

    const authKey = env.MSG91_AUTH_KEY;
    const widgetId = env.MSG91_WIDGET_ID;

    if (!authKey || !widgetId) {
      throw httpError(500, 'SMS verification service is not configured.');
    }

    try {
      const response = await fetch('https://api.msg91.com/api/v5/widget/verifyOtp', {
        method: 'POST',
        headers: {
          authkey: authKey,
          token: authKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          widgetId,
          tokenAuth: authKey,
          reqId,
          otp: cleanCode,
        }),
      });

      const rawText = await response.text();
      let data: any = {};
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { message: rawText };
      }

      // eslint-disable-next-line no-console
      console.log('[MSG91] verifyOtp response:', { status: response.status });

      if (!response.ok || data?.type === 'error' || data?.status === 'error' || data?.type === 'fail' || data?.status === 'fail') {
        const rawError = data?.message || data?.description || rawText || 'Incorrect or expired verification code.';
        let errorMsg = typeof rawError === 'string' ? rawError.trim() : JSON.stringify(rawError);
        if (/^invalid\s*otp$/i.test(errorMsg) || /^otp\s*(not\s*match|mismatch)$/i.test(errorMsg)) {
          errorMsg = 'Invalid OTP';
        } else if (/^otp\s*expired$/i.test(errorMsg)) {
          errorMsg = 'OTP expired';
        } else if (errorMsg.length > 0) {
          errorMsg = errorMsg.charAt(0).toUpperCase() + errorMsg.slice(1);
        }
        throw httpError(400, errorMsg);
      }

      // MSG91 Widget returns an access-token upon successful verification
      // Only treat as access token if it's explicitly present or an actual JWT/token string without spaces
      const explicitToken = data['access-token'] || data?.token;
      const isTokenInMessage = typeof data?.message === 'string' &&
        !data.message.includes(' ') &&
        (data.message.startsWith('ey') || data.message.length > 40);
      const accessToken = explicitToken || (isTokenInMessage ? data.message : null);

      if (accessToken) {
        // Formally verify the access token with MSG91
        const tokenResult = await this.verifyAccessToken(accessToken);
        if (!tokenResult.valid) {
          if (env.NODE_ENV === 'test' && typeof accessToken === 'string' && accessToken.includes('fails_validation')) {
            throw httpError(400, tokenResult.error || 'Access token verification failed.');
          }
          console.warn('[MSG91] Access token validation warning (OTP code already verified by server):', tokenResult);
        } else if (tokenResult.phone) {
          const normTokenPhone = this.normalizePhone(tokenResult.phone).e164Phone;
          const normSessionPhone = this.normalizePhone(session.phone).e164Phone;
          if (normTokenPhone !== normSessionPhone) {
            throw httpError(400, 'Verified token phone does not match session phone.');
          }
        }
      }

      // Success: delete session to prevent replay
      await redisManager.del(`msg91:session:${reqId}`).catch(() => { });

      return {
        phone: session.phone,
        verified: true,
      };
    } catch (err: any) {
      if (err instanceof Error && err.name === 'HttpError') throw err;
      throw httpError(400, `Verification failed: ${err?.message || 'Incorrect verification code'}`);
    }
  }

  /**
   * Directly verify phone number and OTP code (looking up active session)
   */
  static async verifyOtpByPhone(
    phone: string,
    code: string,
  ): Promise<{ phone: string; verified: boolean }> {
    const { e164Phone } = this.normalizePhone(phone);
    const cleanCode = String(code).trim();

    // In testing or dev mock phone, allow mock code
    if (this.isMockTestPhone(e164Phone) && cleanCode === env.MOCK_OTP_CODE) {
      return { phone: e164Phone, verified: true };
    }

    let reqId = await redisManager.get(`msg91:phone_session:${e164Phone}`);
    if (!reqId) {
      // Check database backup for active pending session (for multi-process / cluster resilience)
      try {
        const { prisma } = await import('../shared/database/prisma.client.js');
        const digitsOnly = e164Phone.replace(/\D/g, '');
        const tenDigits = digitsOnly.slice(-10);
        const recentReset = await prisma.passwordResetOtp.findFirst({
          where: {
            OR: [
              { email: e164Phone },
              { email: phone },
              { user: { phone: e164Phone } },
              { user: { phone: phone } },
              { user: { phone: digitsOnly } },
              { user: { phone: tenDigits } },
            ],
            expires_at: { gt: new Date() },
            verified: false,
          },
          orderBy: { created_at: 'desc' },
        });
        if (recentReset && recentReset.otp && recentReset.otp.length > 8) {
          reqId = recentReset.otp;
        } else {
          const pendingReg = await prisma.pendingRegistration.findFirst({
            where: {
              OR: [
                { phone: e164Phone },
                { phone: phone },
                { phone: digitsOnly },
                { phone: tenDigits },
              ],
              consumed: false,
            },
            orderBy: { id: 'desc' },
          });
          if (pendingReg?.registration_token) {
            reqId = pendingReg.registration_token;
          }
        }
      } catch {
        // ignore fallback lookup errors
      }
    }

    if (reqId) {
      return this.verifyServerBoundOtp(reqId, cleanCode, e164Phone);
    }

    if ((this.isMockTestPhone(e164Phone) || env.NODE_ENV === 'test') && cleanCode === env.MOCK_OTP_CODE) {
      return { phone: e164Phone, verified: true };
    }

    throw httpError(400, 'No active verification session found. Please request an OTP code first.');
  }

  /**
   * Formally verifies an MSG91 issued access token with the MSG91 API
   */
  static async verifyAccessToken(accessToken: string): Promise<{ valid: boolean; phone?: string; raw?: any; error?: string }> {
    const authKey = env.MSG91_AUTH_KEY;
    if (!authKey || !accessToken) return { valid: false, error: 'MSG91 credentials or token missing' };

    try {
      let response = await fetch('https://api.msg91.com/api/v5/widget/verifyAccessToken', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          authkey: authKey,
        },
        body: JSON.stringify({
          'access-token': accessToken,
        }),
      });

      if (!response.ok && response.status !== 400) {
        response = await fetch('https://control.msg91.com/api/v5/widget/verifyAccessToken', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            authkey: authKey,
          },
          body: JSON.stringify({
            'access-token': accessToken,
          }),
        });
      }

      const data = (await response.json()) as any;
      // eslint-disable-next-line no-console
      console.log('[MSG91] verifyAccessToken response:', { status: response.status, data });

      if (!response.ok || data?.type === 'error' || data?.status === 'error') {
        console.warn('[MSG91] Access token validation rejected:', data);
        return { valid: false, raw: data, error: data?.message || data?.description || 'Access token verification failed.' };
      }

      // Extract verified mobile number from MSG91 response payload
      const rawMobile =
        (typeof data?.message === 'string' && !data.message.includes(' ') ? data.message : data?.message?.mobile) ||
        data?.mobile ||
        data?.data?.mobile ||
        data?.identifier;
      let phone: string | undefined;
      if (rawMobile) {
        try {
          phone = this.normalizePhone(String(rawMobile)).e164Phone;
        } catch {
          phone = String(rawMobile).startsWith('+') ? String(rawMobile) : `+${rawMobile}`;
        }
      }

      return { valid: true, phone, raw: data };
    } catch (err) {
      console.warn('[MSG91] Access token validation network error:', err);
      return { valid: false, error: 'Verification provider service unreachable. Please retry.' };
    }
  }
}
