import { describe, it, expect } from 'vitest';
import { renderTemplate } from '../src/services/emailService.js';

describe('Tour Operator Email Templates', () => {
  it('renders operator_welcome.html correctly', async () => {
    const html = await renderTemplate('operator_welcome.html', {
      operator_name: 'Wander Trails',
      onboarding_url: 'https://www.mygrouptrip.in/tour-operator/onboarding',
    });

    expect(html).toContain('Wander Trails');
    expect(html).toContain('https://www.mygrouptrip.in/tour-operator/onboarding');
    expect(html).toContain('Tour Operator');
    expect(html).not.toContain('$operator_name');
    expect(html).not.toContain('$onboarding_url');
  });

  it('renders operator_kyc_submitted.html correctly', async () => {
    const html = await renderTemplate('operator_kyc_submitted.html', {
      operator_name: 'Himalayan Adventures',
      kyc_url: 'https://www.mygrouptrip.in/tour-operator/kyc',
    });

    expect(html).toContain('Himalayan Adventures');
    expect(html).toContain('https://www.mygrouptrip.in/tour-operator/kyc');
    expect(html).toContain('Under Review');
    expect(html).not.toContain('$operator_name');
    expect(html).not.toContain('$kyc_url');
  });

  it('renders operator_kyc_approved.html correctly', async () => {
    const html = await renderTemplate('operator_kyc_approved.html', {
      operator_name: 'Peak Climbers Co.',
      dashboard_url: 'https://www.mygrouptrip.in/operator/manage',
    });

    expect(html).toContain('Peak Climbers Co.');
    expect(html).toContain('https://www.mygrouptrip.in/operator/manage');
    expect(html).toContain('Approved');
    expect(html).not.toContain('$operator_name');
    expect(html).not.toContain('$dashboard_url');
  });

  it('renders operator_kyc_action_required.html correctly', async () => {
    const reason = 'Certificate page 2 missing';
    const html = await renderTemplate('operator_kyc_action_required.html', {
      operator_name: 'Peak Climbers Co.',
      kyc_url: 'https://www.mygrouptrip.in/tour-operator/kyc',
      rejection_reason: reason,
    });

    expect(html).toContain('Peak Climbers Co.');
    expect(html).toContain('https://www.mygrouptrip.in/tour-operator/kyc');
    expect(html).toContain(reason);
    expect(html).not.toContain('$operator_name');
    expect(html).not.toContain('$kyc_url');
    expect(html).not.toContain('$rejection_reason');
  });

  it('renders operator_kyc_rejected.html correctly', async () => {
    const reason = 'Business license does not meet platform operator criteria';
    const html = await renderTemplate('operator_kyc_rejected.html', {
      operator_name: 'Apex Tours',
      portal_url: 'https://partner.mygrouptrip.in/onboarding?step=4',
      rejection_reason: reason,
    });

    expect(html).toContain('Apex Tours');
    expect(html).toContain('https://partner.mygrouptrip.in/onboarding?step=4');
    expect(html).toContain(reason);
    expect(html).toContain('Not Approved');
    expect(html).not.toContain('$operator_name');
    expect(html).not.toContain('$portal_url');
    expect(html).not.toContain('$rejection_reason');
  });
});
