export interface OsAndModel {
  os: string | null;
  model: string | null;
}

/** Splits the app's combined "Android 14 • Samsung SM-S918B" OS label into OS and phone model. */
export function splitOsModel(raw: string | null | undefined): OsAndModel {
  const text = (raw || '').trim();
  if (!text) return { os: null, model: null };
  const [os, ...rest] = text.split(/\s*•\s*/);
  const model = rest.join(' • ').trim();
  return { os: os.trim() || null, model: model || null };
}

const BRAND_ALIASES: Record<string, string> = {
  iphone: 'Apple',
  ipad: 'Apple',
  ipod: 'Apple',
  apple: 'Apple',
  oneplus: 'OnePlus',
  iqoo: 'iQOO',
  poco: 'POCO',
  htc: 'HTC',
  lg: 'LG',
  zte: 'ZTE',
  tcl: 'TCL',
  hmd: 'HMD',
};

/** Normalises a phone maker name: "samsung" -> "Samsung", "oneplus" -> "OnePlus". */
export function normalizeBrand(raw: string | null | undefined): string | null {
  const v = (raw || '').trim();
  if (!v || /^(unknown|android|generic|desktop)$/i.test(v)) return null;
  const alias = BRAND_ALIASES[v.toLowerCase()];
  if (alias) return alias;
  return v.charAt(0).toUpperCase() + v.slice(1);
}

/** Phone maker from the app's "Brand Model" label (older app builds send no separate brand). */
export function inferBrand(model: string | null | undefined): string | null {
  const v = (model || '').trim();
  if (!v) return null;
  if (/^i(phone|pad|pod)\b/i.test(v)) return 'Apple';
  if (/emulator/i.test(v)) return null;
  const [first, ...rest] = v.split(/\s+/);
  if (!rest.length || !/^[A-Za-z][A-Za-z-]*$/.test(first)) return null;
  return normalizeBrand(first);
}

/** Model without a leading brand: ("Samsung SM-S918B", "Samsung") -> "SM-S918B". */
export function modelWithoutBrand(model: string | null | undefined, brand: string | null | undefined): string | null {
  const m = (model || '').trim();
  if (!m) return null;
  const b = (brand || '').trim();
  if (b && m.toLowerCase().startsWith(`${b.toLowerCase()} `)) return m.slice(b.length).trim() || m;
  return m;
}

/** 'android' | 'ios' | other lower-cased OS family, or null. */
export function osFamily(os: string | null | undefined): string | null {
  const v = (os || '').toLowerCase();
  if (!v) return null;
  if (v.startsWith('android')) return 'android';
  if (v.startsWith('ios') || v.startsWith('ipados') || v.startsWith('iphone')) return 'ios';
  if (v.startsWith('mac')) return 'macos';
  if (v.startsWith('windows')) return 'windows';
  if (v.startsWith('linux')) return 'linux';
  return v.split(/\s+/)[0];
}
