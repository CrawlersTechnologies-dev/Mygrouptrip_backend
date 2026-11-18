import { describe, it, expect } from 'vitest';
import { compactOperatorKey, isOwnerNameSlug, matchOperatorSlugVariant } from '../src/utils/slug.js';

// Production regression (2026-11-15): /tour-operators/miles-memories-travel 404'd because the
// stored slug was "milesmemoriestravel" and the link was built from the business name.
describe('operator slug variants', () => {
  const operators = [
    { host_id: 'h1', slug: 'milesmemoriestravel', display_name: 'Miles & Memories Travel' },
    { host_id: 'h2', slug: 'wander-trails', display_name: 'Wander Trails' },
    { host_id: 'h3', slug: 'miles-ahead', display_name: 'Miles Ahead Tours' },
  ];

  it('compacts names and slugs to the same key', () => {
    expect(compactOperatorKey('Miles & Memories Travel')).toBe('milesmemoriestravel');
    expect(compactOperatorKey('miles-memories-travel')).toBe('milesmemoriestravel');
    expect(compactOperatorKey(null)).toBe('');
  });

  it('resolves a hyphenated, name-derived link to a hyphen-less stored slug', () => {
    expect(matchOperatorSlugVariant('miles-memories-travel', operators)?.host_id).toBe('h1');
  });

  it('resolves a hyphen-less link to a hyphenated stored slug', () => {
    expect(matchOperatorSlugVariant('wandertrails', operators)?.host_id).toBe('h2');
  });

  it('falls back to the business name when no slug matches', () => {
    expect(matchOperatorSlugVariant('miles-ahead-tours', operators)?.host_id).toBe('h3');
  });

  it('does not match partial names or very short input', () => {
    expect(matchOperatorSlugVariant('miles', operators)).toBeUndefined();
    expect(matchOperatorSlugVariant('m-i', operators)).toBeUndefined();
  });
});

describe('isOwnerNameSlug', () => {
  it('detects a slug made from the owner name, with or without a number suffix', () => {
    expect(isOwnerNameSlug('jane-doe', 'Jane Doe')).toBe(true);
    expect(isOwnerNameSlug('jane-doe-2', 'Jane Doe')).toBe(true);
  });

  it('does not treat a brand slug as an owner-name slug', () => {
    expect(isOwnerNameSlug('sunrise-peaks', 'Jane Doe')).toBe(false);
    expect(isOwnerNameSlug('jane-doe-travels', 'Jane Doe')).toBe(false);
  });

  it('is false when the slug or owner name is missing', () => {
    expect(isOwnerNameSlug('', 'Jane Doe')).toBe(false);
    expect(isOwnerNameSlug('jane-doe', null)).toBe(false);
  });
});
