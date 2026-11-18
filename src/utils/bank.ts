export function maskAccountNumber(accNum: string): string {
  if (!accNum) return '•••• ••••';
  const clean = String(accNum).trim();
  if (clean.length <= 4) return `•••• ${clean}`;
  return `•••• •••• ${clean.slice(-4)}`;
}

const DRAFT_ACCOUNT_NUMBER_KEYS = [
  'bank_account_number',
  'bankAccountNumber',
  'account_number',
  'accountNumber',
  'confirm_account_number',
  'confirmAccountNumber',
];

// Payouts and vendor sync fall back to these draft keys, so only BankService may write them.
const DRAFT_SERVER_BANK_KEYS = [
  ...DRAFT_ACCOUNT_NUMBER_KEYS,
  'ifsc_code',
  'ifscCode',
  'bank_name',
  'account_holder_name',
  'upi_id',
  'bank_verification_status',
  'bank_verification_audit',
];

type Draft = Record<string, unknown>;

function asDraft(draft: unknown): Draft {
  return draft && typeof draft === 'object' && !Array.isArray(draft) ? { ...(draft as Draft) } : {};
}

/** Copy of a host profile's draft_data that is safe to send to a browser. */
export function maskDraftBankDetails(draft: unknown): Draft {
  const copy = asDraft(draft);
  for (const key of DRAFT_ACCOUNT_NUMBER_KEYS) {
    if (typeof copy[key] === 'string' && copy[key]) copy[key] = maskAccountNumber(copy[key] as string);
  }
  return copy;
}

/** Client-supplied draft data without the bank details only the server may set. */
export function withoutClientBankDetails(draft: unknown): Draft {
  const copy = asDraft(draft);
  for (const key of DRAFT_SERVER_BANK_KEYS) delete copy[key];
  return copy;
}

/** The server-written bank details of an existing draft, to carry over when a client replaces it. */
export function serverBankDetails(draft: unknown): Draft {
  const source = asDraft(draft);
  const kept: Draft = {};
  for (const key of DRAFT_SERVER_BANK_KEYS) {
    if (key in source) kept[key] = source[key];
  }
  return kept;
}

export function deriveBankNameFromIfsc(ifsc: string): string {
  const prefix = (ifsc || '').slice(0, 4).toUpperCase();
  const BANK_MAP: Record<string, string> = {
    HDFC: 'HDFC Bank',
    SBIN: 'State Bank of India',
    ICIC: 'ICICI Bank',
    UTIB: 'Axis Bank',
    AXIS: 'Axis Bank',
    KKBK: 'Kotak Mahindra Bank',
    PUNB: 'Punjab National Bank',
    BARB: 'Bank of Baroda',
    YESB: 'Yes Bank',
    IDFB: 'IDFC First Bank',
    INDN: 'Indian Bank',
    CNRB: 'Canara Bank',
    UBIN: 'Union Bank of India',
    IOBA: 'Indian Overseas Bank',
    FDRL: 'Federal Bank',
    INDB: 'IndusInd Bank',
    SCBL: 'Standard Chartered Bank',
    RATN: 'RBL Bank',
  };
  return BANK_MAP[prefix] || 'Commercial Bank';
}
