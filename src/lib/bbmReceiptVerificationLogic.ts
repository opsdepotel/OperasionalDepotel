/**
 * Shared deterministic BBM receipt verification & hybrid escalation logic.
 * Pure TypeScript (no DOM or Node-only dependencies) so server and client evaluate identically.
 */

export type BbmVehicleType = 'Mobil' | 'Sepeda Motor' | '';

export interface ExtractedBbmReceiptData {
  isReceiptReadable: boolean;
  confidence: number; // 0 - 100
  nominalNota: number | null; // integer Rupiah on receipt
  tanggalNota: string; // YYYY-MM-DD or ''
  platNomorNota: string; // sanitized uppercase alphanumeric e.g. 'B1234XYZ' or ''
  jenisBbm: string; // e.g. 'Pertalite', 'Pertamax', 'Solar', 'Dexlite', etc.
  summary: string;
}

export interface BbmVerificationInput {
  nominalInput: number;
  tanggalInput: string; // YYYY-MM-DD
  platNomorInput: string;
  vehicleType: BbmVehicleType;
  isGenset?: boolean;
  isMbpUser?: boolean;
}

export interface BbmVerificationEvaluation {
  bbmVerified: string;
  isVerified: boolean;
  mismatches: string[];
  unreadableFields: string[];
  nominalMatch: boolean | null;
  tanggalMatch: boolean | null;
  platMatch: boolean | null;
  platChecked: boolean;
  platSkipReason?: string;
  mbpFuelTypeMatch: boolean | null;
  mbpExpectedType?: 'GENSET' | 'PICKUP' | null;
  needsEscalation: boolean;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  januari: '01',
  january: '01',
  feb: '02',
  februari: '02',
  february: '02',
  mar: '03',
  maret: '03',
  march: '03',
  apr: '04',
  april: '04',
  mei: '05',
  may: '05',
  jun: '06',
  juni: '06',
  june: '06',
  jul: '07',
  juli: '07',
  july: '07',
  agu: '08',
  agt: '08',
  agustus: '08',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  okt: '10',
  oktober: '10',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  des: '12',
  desember: '12',
  dec: '12',
  december: '12',
};

export function normalizePlatForBbmCheck(raw?: string | null): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Normalizes common SPBU receipt date formats into YYYY-MM-DD.
 * Handles: YYYY-MM-DD, YYYY/MM/DD, DD/MM/YYYY, DD-MM-YYYY, DD/MM/YY, DD Mon YYYY, etc.
 */
export function normalizeReceiptDateToYmd(raw?: string | null): string {
  const str = String(raw || '').trim();
  if (!str) return '';

  // 1. YYYY-MM-DD or YYYY/MM/DD (optionally followed by time)
  const isoMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:\b|T|\s|$)/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    const d = parseInt(isoMatch[3], 10);
    if (isValidYmd(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 2. DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY (or 2-digit year DD/MM/YY)
  const dmyMatch = str.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})(?:\b|\s|$)/);
  if (dmyMatch) {
    const d = parseInt(dmyMatch[1], 10);
    const m = parseInt(dmyMatch[2], 10);
    let y = parseInt(dmyMatch[3], 10);
    if (y < 100) y += 2000;
    if (isValidYmd(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 3. DD Mon YYYY or DD Month YY (Indonesian / English)
  const textMatch = str.match(/^(\d{1,2})[\s\-]+([A-Za-z]+)[\s\-,]+(\d{2,4})(?:\b|\s|$)/);
  if (textMatch) {
    const d = parseInt(textMatch[1], 10);
    const monKey = textMatch[2].toLowerCase();
    const monStr = MONTH_MAP[monKey] || MONTH_MAP[monKey.slice(0, 3)];
    let y = parseInt(textMatch[3], 10);
    if (y < 100) y += 2000;
    if (monStr) {
      const m = parseInt(monStr, 10);
      if (isValidYmd(y, m, d)) {
        return `${y}-${monStr}-${String(d).padStart(2, '0')}`;
      }
    }
  }

  return '';
}

export function parseReceiptNominal(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.round(raw);
  }
  const str = String(raw).trim();
  if (!str) return null;

  const cleaned = str.replace(/Rp\.?/gi, '').replace(/\s+/g, '').trim();
  if (!cleaned) return null;

  // Handle decimal suffix like 50000.00 or 50.000,00
  let intPart = cleaned;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(cleaned)) {
    intPart = cleaned.split(',')[0].replace(/\./g, '');
  } else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(cleaned)) {
    intPart = cleaned.split('.')[0].replace(/,/g, '');
  } else if (/^\d+[.,]\d{1,2}$/.test(cleaned)) {
    intPart = cleaned.split(/[.,]/)[0];
  } else {
    intPart = cleaned.replace(/[^0-9]/g, '');
  }

  const parsed = parseInt(intPart, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isPertaliteFuel(jenisBbm?: string | null): boolean {
  const lower = String(jenisBbm || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('pertalite') ||
    lower.includes('pertalit') ||
    lower.includes('ron 90') ||
    lower.includes('ron90')
  );
}

export function isPertaminaDexFuel(jenisBbm?: string | null): boolean {
  const lower = String(jenisBbm || '').toLowerCase().trim();
  if (!lower || lower.includes('dexlite')) return false;
  return (
    lower.includes('pertamina dex') ||
    lower.includes('pertaminadex') ||
    lower.includes('pertadex') ||
    /\bp[\.\-\s]?dex\b/.test(lower) ||
    /\bdex\b/.test(lower)
  );
}

export function isNonPertaliteKnownFuel(jenisBbm?: string | null): boolean {
  const lower = String(jenisBbm || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('pertamax') ||
    lower.includes('solar') ||
    lower.includes('dexlite') ||
    lower.includes('dex') ||
    lower.includes('turbo') ||
    lower.includes('shell') ||
    lower.includes('v-power') ||
    lower.includes('vpower') ||
    lower.includes('super') ||
    lower.includes('revvo') ||
    lower.includes('bp ') ||
    lower.includes('bp92') ||
    lower.includes('ultimate') ||
    lower.includes('ron 92') ||
    lower.includes('ron 95') ||
    lower.includes('ron 98')
  );
}

function joinIndonesianList(parts: string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} & ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
}

export function sanitizeExtractedReceiptData(raw: any): ExtractedBbmReceiptData {
  const confidenceRaw = Number(raw?.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0, Math.min(100, Math.round(confidenceRaw)))
    : 0;

  return {
    isReceiptReadable: Boolean(raw?.isReceiptReadable),
    confidence,
    nominalNota: parseReceiptNominal(raw?.nominalNota),
    tanggalNota: normalizeReceiptDateToYmd(raw?.tanggalNota),
    platNomorNota: normalizePlatForBbmCheck(raw?.platNomorNota),
    jenisBbm: String(raw?.jenisBbm || '').trim(),
    summary: String(raw?.summary || '').trim(),
  };
}

/**
 * Deterministic verification rules:
 * - Sepeda Motor: nota BBM tidak menampilkan Plat Nomor -> cek Nominal & Tanggal saja.
 * - Mobil: nota BBM menampilkan Plat Nomor saat pengisian BBM Pertalite -> cek Nominal, Tanggal, dan Plat Nomor.
 *   Untuk Mobil non-Pertalite (Pertamax/Solar/Dexlite/dll.): jika plat tidak tercetak pada nota, tidak dianggap mismatch;
 *   jika plat tercetak pada nota dan berbeda dari input, ditandai Plat Nomor tidak sesuai.
 * - BBM Genset (MBP): pengisian jerigen tidak wajib plat nomor pada nota -> cek Nominal & Tanggal saja.
 * - Kendaraan belum teridentifikasi: jika plat tercetak pada nota dan berbeda, ditandai Plat Nomor tidak sesuai;
 *   jika tidak tercetak, tidak memicu false mismatch.
 */
export function evaluateBbmReceiptVerification(
  extracted: ExtractedBbmReceiptData,
  input: BbmVerificationInput
): BbmVerificationEvaluation {
  const nominalInput = Math.round(Number(input.nominalInput) || 0);
  const tanggalInput = normalizeReceiptDateToYmd(input.tanggalInput);
  const platInput = normalizePlatForBbmCheck(input.platNomorInput);

  const nominalNota = extracted.nominalNota;
  const tanggalNota = normalizeReceiptDateToYmd(extracted.tanggalNota);
  const platNota = normalizePlatForBbmCheck(extracted.platNomorNota);

  // Completely unreadable image / not a fuel receipt
  if (!extracted.isReceiptReadable || (nominalNota === null && !tanggalNota)) {
    return {
      bbmVerified: 'Nota tidak terbaca',
      isVerified: false,
      mismatches: [],
      unreadableFields: ['Nota'],
      nominalMatch: null,
      tanggalMatch: null,
      platMatch: null,
      platChecked: false,
      mbpFuelTypeMatch: null,
      mbpExpectedType: null,
      needsEscalation: true,
    };
  }

  const mismatches: string[] = [];
  const unreadableFields: string[] = [];
  let missingPlatOnMobilPertalite = false;
  let mbpFuelMismatchNote = '';
  let mbpFuelTypeMatch: boolean | null = null;
  let mbpExpectedType: 'GENSET' | 'PICKUP' | null = null;
  let needsEscalation = extracted.confidence < 75;

  // 1. Nominal Check (small Rp 5 tolerance for SPBU dispenser decimal rounding)
  let nominalMatch: boolean | null = null;
  if (nominalNota !== null && nominalNota > 0 && nominalInput > 0) {
    nominalMatch = Math.abs(nominalNota - nominalInput) <= 5;
    if (!nominalMatch) {
      mismatches.push('Nominal');
      needsEscalation = true;
    }
  } else {
    nominalMatch = null;
    unreadableFields.push('Nominal');
    needsEscalation = true;
  }

  // 2. Tanggal Check
  let tanggalMatch: boolean | null = null;
  if (tanggalNota && tanggalInput) {
    tanggalMatch = tanggalNota === tanggalInput;
    if (!tanggalMatch) {
      mismatches.push('Tanggal');
      needsEscalation = true;
    }
  } else if (!tanggalNota) {
    tanggalMatch = null;
    unreadableFields.push('Tanggal');
    needsEscalation = true;
  }

  // 3. SubDivisi MBP Fuel-Type Check:
  // - PERTAMINA DEX -> BBM Genset (isGenset === true)
  // - Selain PERTAMINA DEX (misal Pertalite, Pertamax, dll.) -> BBM Kendaraan (isGenset === false)
  const pertalite = isPertaliteFuel(extracted.jenisBbm);
  const pertaminaDex = isPertaminaDexFuel(extracted.jenisBbm);

  if (input.isMbpUser && typeof input.isGenset === 'boolean') {
    if (pertaminaDex) {
      mbpExpectedType = 'GENSET';
      if (input.isGenset === true) {
        mbpFuelTypeMatch = true;
      } else {
        mbpFuelTypeMatch = false;
        mbpFuelMismatchNote = 'Jenis BBM tidak sesuai (Pertamina Dex = BBM Genset)';
        needsEscalation = true;
      }
    } else if (extracted.jenisBbm) {
      mbpExpectedType = 'PICKUP';
      if (input.isGenset === false) {
        mbpFuelTypeMatch = true;
      } else if (pertalite) {
        mbpFuelTypeMatch = false;
        mbpFuelMismatchNote = 'Jenis BBM tidak sesuai (Pertalite = BBM Kendaraan)';
        needsEscalation = true;
      }
    } else if (!extracted.jenisBbm) {
      // Fuel name unreadable on MBP receipt: escalate to Flash so it tries harder to read Pertalite vs Pertamina Dex
      needsEscalation = true;
    }
  }

  // 4. Plat Nomor Check (Vehicle-type & Fuel-type aware)
  let platChecked = false;
  let platMatch: boolean | null = null;
  let platSkipReason: string | undefined;

  if (input.isGenset === true) {
    // If MBP user selected BBM Genset, receipt normally has no plate;
    // however if receipt unexpectedly shows a printed plate (e.g. Pertalite receipt) and it differs, flag it.
    if (input.isMbpUser && pertalite && platNota) {
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
        needsEscalation = true;
      }
    } else {
      platChecked = false;
      platMatch = null;
      platSkipReason = 'BBM Genset tidak menampilkan plat nomor pada nota';
    }
  } else if (input.isMbpUser && input.isGenset === false && !pertaminaDex) {
    // ROLE USER - SubDivisi MBP memilih BBM Kendaraan dan struk selain PERTAMINA DEX:
    // Tidak memfilter/memaksa plat nomor pada jenis Mobil & plat nomor mobil di struk, melainkan merujuk ke plat nomor di riwayat aktivitas.
    if (platNota) {
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
        needsEscalation = true;
      }
    } else {
      platChecked = false;
      platMatch = null;
      platSkipReason =
        input.vehicleType === 'Sepeda Motor'
          ? 'Sepeda Motor (nota BBM tidak menampilkan plat nomor)'
          : 'BBM Kendaraan MBP (merujuk plat nomor pada riwayat aktivitas)';
    }
  } else if (input.vehicleType === 'Sepeda Motor') {
    platChecked = false;
    platMatch = null;
    platSkipReason = 'Sepeda Motor (nota BBM tidak menampilkan plat nomor)';
  } else if (input.vehicleType === 'Mobil') {
    const nonPertaliteKnown = isNonPertaliteKnownFuel(extracted.jenisBbm);

    if (pertalite) {
      platChecked = true;
      if (!platNota) {
        platMatch = false;
        missingPlatOnMobilPertalite = true;
        needsEscalation = true;
      } else if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
        needsEscalation = true;
      }
    } else if (platNota) {
      // Non-Pertalite or unspecified fuel, but receipt DOES print a plate number -> verify it
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
        needsEscalation = true;
      }
    } else if (nonPertaliteKnown) {
      // Mobil filling Pertamax/Solar/Dexlite/Pertamina Dex without plate on receipt -> valid
      platChecked = false;
      platMatch = null;
      platSkipReason = `Mobil non-Pertalite (${extracted.jenisBbm}) tidak wajib plat nomor pada nota`;
    } else {
      // Mobil with unknown fuel type and no plate detected: ask Flash to double-check fuel/plate,
      // but do not falsely fail if still non-Pertalite after escalation.
      platChecked = false;
      platMatch = null;
      platSkipReason = 'Jenis BBM bukan Pertalite / plat nomor tidak tercantum di nota';
      needsEscalation = true;
    }
  } else {
    // Unknown vehicle type: verify plate only if receipt clearly prints one
    if (platNota) {
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
        needsEscalation = true;
      }
    } else {
      platChecked = false;
      platMatch = null;
      platSkipReason = 'Jenis kendaraan belum tercatat & plat tidak tercetak pada nota';
    }
  }

  // Build final BBMVerified string
  if (
    mismatches.length === 0 &&
    unreadableFields.length === 0 &&
    !missingPlatOnMobilPertalite &&
    !mbpFuelMismatchNote
  ) {
    return {
      bbmVerified: 'Verified',
      isVerified: true,
      mismatches: [],
      unreadableFields: [],
      nominalMatch,
      tanggalMatch,
      platMatch,
      platChecked,
      platSkipReason,
      mbpFuelTypeMatch,
      mbpExpectedType,
      needsEscalation,
    };
  }

  const segments: string[] = [];
  if (mismatches.length > 0) {
    segments.push(`${joinIndonesianList(mismatches)} tidak sesuai`);
  }
  if (mbpFuelMismatchNote) {
    segments.push(mbpFuelMismatchNote);
  }
  if (missingPlatOnMobilPertalite) {
    segments.push('Plat Nomor tidak tercantum di nota Pertalite');
  }
  if (unreadableFields.length > 0) {
    segments.push(`${joinIndonesianList(unreadableFields)} tidak terbaca`);
  }

  const allMismatches = [...mismatches];
  if (mbpFuelMismatchNote) allMismatches.push('Jenis BBM');
  if (missingPlatOnMobilPertalite) allMismatches.push('Plat Nomor');

  return {
    bbmVerified: segments.join('; '),
    isVerified: false,
    mismatches: allMismatches,
    unreadableFields,
    nominalMatch,
    tanggalMatch,
    platMatch,
    platChecked,
    platSkipReason,
    mbpFuelTypeMatch,
    mbpExpectedType,
    needsEscalation: true,
  };
}
