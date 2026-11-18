import { describe, it, expect } from 'vitest';
import { validateEmailAddress, COMMON_DOMAIN_TYPOS } from '../src/validators/email.validator.js';
import Fastify from 'fastify';
import { authRoutes } from '../src/modules/auth/auth.routes.js';

describe('Strict Email Format & Domain Typo Validator', () => {
  it('rejects dynamic typo domains like agmail.com and gamail.com and suggests gmail.com', () => {
    const agmailResult = validateEmailAddress('traveler@agmail.com');
    expect(agmailResult.valid).toBe(false);
    expect(agmailResult.error).toMatch(/did you mean @gmail\.com/i);
    expect(agmailResult.suggestion).toBe('traveler@gmail.com');

    const gamailResult = validateEmailAddress('traveler@gamail.com');
    expect(gamailResult.valid).toBe(false);
    expect(gamailResult.error).toMatch(/did you mean @gmail\.com/i);
    expect(gamailResult.suggestion).toBe('traveler@gmail.com');
  });

  it('rejects other common Gmail typo domains and provides valid suggestion', () => {
    const typos = ['gamil.com', 'gmial.com', 'gmaill.com', 'gmai.com', 'gmal.com', 'gmeil.com', 'gmaik.com', 'gmail.con', 'gmail.co'];
    for (const typo of typos) {
      const email = `traveler@${typo}`;
      const result = validateEmailAddress(email);
      expect(result.valid).toBe(false);
      expect(result.suggestion).toBe('traveler@gmail.com');
    }
  });

  it('rejects common Yahoo, Hotmail, Outlook, and iCloud typo domains', () => {
    expect(validateEmailAddress('user@yaho.com').suggestion).toBe('user@yahoo.com');
    expect(validateEmailAddress('user@hotmial.com').suggestion).toBe('user@hotmail.com');
    expect(validateEmailAddress('user@outlok.com').suggestion).toBe('user@outlook.com');
    expect(validateEmailAddress('user@iclould.com').suggestion).toBe('user@icloud.com');
  });

  it('accepts legitimate, correctly formatted email addresses', () => {
    const validEmails = [
      'traveler@gmail.com',
      'test.traveler@mygrouptrip.in',
      'user@yahoo.com',
      'admin@outlook.com',
      'support@mygrouptrip.in',
      'john.doe+trips@example.com',
    ];
    for (const email of validEmails) {
      const result = validateEmailAddress(email);
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    }
  });

  it('rejects malformed email addresses', () => {
    const invalidFormats = [
      '',
      '   ',
      'plainaddress',
      '@missingusername.com',
      'username@.com',
      'username@com',
      '.leadingdot@gmail.com',
      'trailingdot.@gmail.com',
      'double..dot@gmail.com',
      'user@domain..com',
      'user@domain.c', // TLD too short
      'user@domain.123', // TLD must be letters
      'two@@at.com',
    ];
    for (const invalid of invalidFormats) {
      const result = validateEmailAddress(invalid);
      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
    }
  });
});

describe('HTTP API Email Validation Gatekeeper (/api/auth/otp/send & /lookup)', () => {
  it('strictly rejects agmail.com before sending OTP via /api/auth/otp/send with 400', async () => {
    const app = Fastify();
    await app.register(authRoutes, { prefix: '/api/auth' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/otp/send',
      payload: { email: 'traveler@agmail.com' },
    });

    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.message).toMatch(/did you mean @gmail\.com/i);
  });

  it('strictly rejects agmail.com during account lookup with 400', async () => {
    const app = Fastify();
    await app.register(authRoutes, { prefix: '/api/auth' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/lookup',
      payload: { identifier: 'traveler@agmail.com' },
    });

    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.message).toMatch(/did you mean @gmail\.com/i);
  });

  it('strictly rejects malformed email without @ in /api/auth/otp/send', async () => {
    const app = Fastify();
    await app.register(authRoutes, { prefix: '/api/auth' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/otp/send',
      payload: { email: 'bademailformat.com' },
    });

    expect(res.statusCode).toBe(400);
  });
});
