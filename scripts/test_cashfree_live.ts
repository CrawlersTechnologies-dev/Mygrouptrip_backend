import 'dotenv/config';
import { CashfreePaymentProvider } from '../src/modules/payments/providers/cashfree.provider.js';

async function main() {
  const accountNumber = process.argv[2] || '';
  const ifsc = process.argv[3] || '';
  const phone = process.argv[4] || '';

  if (!accountNumber || !ifsc) {
    console.log('Usage: npx tsx scripts/test_cashfree_live.ts <account_number> <ifsc> [phone]');
    process.exit(1);
  }

  const provider = new CashfreePaymentProvider();
  console.log(`--- Verifying Bank Details with Issuing Bank: ${accountNumber} (${ifsc.toUpperCase()}) ---`);

  try {
    const result = await provider.validateBankAccount({
      accountNumber,
      ifsc,
      phone: phone || undefined,
    });
    console.log('SUCCESS RESULT:');
    console.log(JSON.stringify(result, null, 2));
  } catch (err: any) {
    console.error('ERROR OCCURRED:');
    console.error('Status Code:', err.statusCode);
    console.error('Message:', err.message);
  }
}

main();
