/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { UserActivity } from '../types';

/**
 * Format baku Plat Nomor Kendaraan:
 * - ANNNNAA  (1 huruf + 4 angka + 2 huruf, contoh: B1234XY)
 * - ANNNNAAA (1 huruf + 4 angka + 3 huruf, contoh: B1234XYZ)
 * dengan A = Huruf (A-Z) dan N = Angka (0-9), tanpa spasi atau simbol.
 */
export const PLAT_NOMOR_STANDARD_REGEX = /^[A-Z]\d{4}[A-Z]{2,3}$/;

/**
 * Format plat nomor Indonesia fleksibel:
 * 1-2 huruf kode wilayah + 1-4 angka + 1-3 huruf seri belakang, tanpa spasi/simbol.
 * Contoh valid: B1234XYZ, B123XY, AB1234CD, DK9038AB, B12AB.
 * Menolak input angka saja (mis. 9038) atau format yang belum lengkap.
 */
export const PLAT_NOMOR_INDONESIAN_FLEXIBLE_REGEX = /^[A-Z]{1,2}\d{1,4}[A-Z]{1,3}$/;

export type NormalizedVehicleType = 'Mobil' | 'Sepeda Motor' | '';

export interface KnownPlatRecord {
  plat: string;
  digits: string;
  vehicleType: NormalizedVehicleType;
  totalCount: number;
  userCount: number;
  lastUsedAt: number;
  isStandard: boolean;
}

export interface PlatMatchResult {
  autoFillMatch: KnownPlatRecord | null;
  exactMatches: KnownPlatRecord[];
  nearMatches: KnownPlatRecord[];
  vehicleMismatchRecord: KnownPlatRecord | null;
  crossVehicleDigitMatches: KnownPlatRecord[];
  exactMatchedRecord: KnownPlatRecord | null;
  isDigitsOnlyInput: boolean;
}

export function sanitizePlatNomor(val: string): string {
  return String(val || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isStandardPlatNomor(val: string): boolean {
  const cleaned = sanitizePlatNomor(val);
  if (!cleaned) return false;
  return PLAT_NOMOR_STANDARD_REGEX.test(cleaned);
}

export function isValidIndonesianPlatNomor(val: string): boolean {
  const cleaned = sanitizePlatNomor(val);
  if (!cleaned) return false;
  return PLAT_NOMOR_INDONESIAN_FLEXIBLE_REGEX.test(cleaned);
}

export function normalizeVehicleType(raw?: string): NormalizedVehicleType {
  const normalized = String(raw || '').trim().toLowerCase();
  if (!normalized) return '';
  if (normalized.includes('gabung') || normalized.includes('non kendaraan')) return '';
  if (normalized.includes('motor')) return 'Sepeda Motor';
  if (normalized.includes('mobil') || normalized.includes('pickup')) return 'Mobil';
  return '';
}

export function extractPlatDigits(plat: string): string {
  const cleaned = sanitizePlatNomor(plat);
  if (!cleaned) return '';
  const groupMatch = cleaned.match(/\d{3,4}/);
  if (groupMatch) return groupMatch[0];
  return cleaned.replace(/[^0-9]/g, '');
}

function parseTimestampSafe(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);

  for (let j = 0; j <= b.length; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    for (let j = 0; j <= b.length; j++) {
      prev[j] = curr[j];
    }
  }

  return prev[b.length];
}

function compareKnownPlats(a: KnownPlatRecord, b: KnownPlatRecord, targetVehicle: NormalizedVehicleType): number {
  if (targetVehicle) {
    const aExactVehicle = a.vehicleType === targetVehicle ? 1 : 0;
    const bExactVehicle = b.vehicleType === targetVehicle ? 1 : 0;
    if (aExactVehicle !== bExactVehicle) return bExactVehicle - aExactVehicle;
  }
  if (a.isStandard !== b.isStandard) return a.isStandard ? -1 : 1;
  const aMine = a.userCount > 0 ? 1 : 0;
  const bMine = b.userCount > 0 ? 1 : 0;
  if (aMine !== bMine) return bMine - aMine;
  if (a.userCount !== b.userCount) return b.userCount - a.userCount;
  if (a.totalCount !== b.totalCount) return b.totalCount - a.totalCount;
  if (a.lastUsedAt !== b.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
  return a.plat.localeCompare(b.plat);
}

/**
 * Membangun indeks plat nomor unik beserta jenis kendaraan dominan dari riwayat Activity.
 */
export function buildKnownPlatIndex(
  activities: UserActivity[] = [],
  currentUserEmail?: string,
  strictIndonesianFormat = false
): KnownPlatRecord[] {
  if (!Array.isArray(activities) || activities.length === 0) return [];

  const normalizedUserEmail = String(currentUserEmail || '').trim().toLowerCase();

  interface Accumulator {
    plat: string;
    digits: string;
    totalCount: number;
    userCount: number;
    lastUsedAt: number;
    isStandard: boolean;
    mobilCount: number;
    mobilLastAt: number;
    motorCount: number;
    motorLastAt: number;
  }

  const map = new Map<string, Accumulator>();

  for (const act of activities) {
    if (!act) continue;
    const plat = sanitizePlatNomor(act.platNomor || '');
    if (strictIndonesianFormat) {
      if (!isValidIndonesianPlatNomor(plat)) {
        continue;
      }
    } else {
      // Wajib memiliki huruf dan minimal 3 angka agar data tidak valid/angka saja tidak mengotori indeks
      if (!plat || plat.length < 5 || !/[A-Z]/.test(plat) || !/\d{3,}/.test(plat)) {
        continue;
      }
    }

    const digits = extractPlatDigits(plat);
    if (!digits || (!strictIndonesianFormat && digits.length < 3)) continue;

    const actVehicle = normalizeVehicleType(act.jenisKendaraan);
    const actTime = parseTimestampSafe(act.tanggal);
    const isSameUser =
      Boolean(normalizedUserEmail) &&
      String(act.userEmail || '').trim().toLowerCase() === normalizedUserEmail;

    let acc = map.get(plat);
    if (!acc) {
      acc = {
        plat,
        digits,
        totalCount: 0,
        userCount: 0,
        lastUsedAt: 0,
        isStandard: isStandardPlatNomor(plat),
        mobilCount: 0,
        mobilLastAt: 0,
        motorCount: 0,
        motorLastAt: 0
      };
      map.set(plat, acc);
    }

    acc.totalCount += 1;
    if (isSameUser) acc.userCount += 1;
    if (actTime > acc.lastUsedAt) acc.lastUsedAt = actTime;

    if (actVehicle === 'Mobil') {
      acc.mobilCount += 1;
      if (actTime > acc.mobilLastAt) acc.mobilLastAt = actTime;
    } else if (actVehicle === 'Sepeda Motor') {
      acc.motorCount += 1;
      if (actTime > acc.motorLastAt) acc.motorLastAt = actTime;
    }
  }

  const records: KnownPlatRecord[] = [];
  map.forEach((acc) => {
    let vehicleType: NormalizedVehicleType = '';
    if (acc.mobilCount > 0 || acc.motorCount > 0) {
      if (acc.mobilCount > acc.motorCount) {
        vehicleType = 'Mobil';
      } else if (acc.motorCount > acc.mobilCount) {
        vehicleType = 'Sepeda Motor';
      } else {
        vehicleType = acc.mobilLastAt >= acc.motorLastAt ? 'Mobil' : 'Sepeda Motor';
      }
    }

    records.push({
      plat: acc.plat,
      digits: acc.digits,
      vehicleType,
      totalCount: acc.totalCount,
      userCount: acc.userCount,
      lastUsedAt: acc.lastUsedAt,
      isStandard: acc.isStandard
    });
  });

  records.sort((a, b) => compareKnownPlats(a, b, ''));
  return records;
}

/**
 * Mengevaluasi input plat nomor (baik berupa angka saja maupun plat lengkap/sebagian)
 * terhadap indeks riwayat aktivitas dan kesesuaian jenis kendaraan.
 */
export function evaluatePlatNomorInput(
  rawInput: string,
  knownPlats: KnownPlatRecord[],
  selectedVehicleType?: string
): PlatMatchResult {
  const emptyResult: PlatMatchResult = {
    autoFillMatch: null,
    exactMatches: [],
    nearMatches: [],
    vehicleMismatchRecord: null,
    crossVehicleDigitMatches: [],
    exactMatchedRecord: null,
    isDigitsOnlyInput: false
  };

  const cleaned = sanitizePlatNomor(rawInput);
  if (!cleaned || !Array.isArray(knownPlats) || knownPlats.length === 0) {
    return emptyResult;
  }

  const targetVehicle = normalizeVehicleType(selectedVehicleType);
  const isDigitsOnlyInput = /^\d+$/.test(cleaned);

  // KASUS 1: User hanya mengetik angka (misal: 903, 9038, 9039)
  if (isDigitsOnlyInput) {
    if (cleaned.length < 3) {
      return { ...emptyResult, isDigitsOnlyInput: true };
    }

    const sameVehiclePlats = targetVehicle
      ? knownPlats.filter((r) => !r.vehicleType || r.vehicleType === targetVehicle)
      : knownPlats;
    const otherVehiclePlats = targetVehicle
      ? knownPlats.filter((r) => Boolean(r.vehicleType) && r.vehicleType !== targetVehicle)
      : [];

    const exactSameVehicle = sameVehiclePlats
      .filter((r) => r.digits === cleaned)
      .sort((a, b) => compareKnownPlats(a, b, targetVehicle));

    const exactOtherVehicle = otherVehiclePlats
      .filter((r) => r.digits === cleaned)
      .sort((a, b) => compareKnownPlats(a, b, ''));

    // Auto-fill hanya aktif untuk input >= 4 digit yang cocok persis & sesuai jenis kendaraan
    let autoFillMatch: KnownPlatRecord | null = null;
    if (cleaned.length >= 4 && exactSameVehicle.length > 0) {
      const strictVehicleMatches = targetVehicle
        ? exactSameVehicle.filter((r) => r.vehicleType === targetVehicle)
        : exactSameVehicle;
      const pool = strictVehicleMatches.length > 0 ? strictVehicleMatches : exactSameVehicle;

      if (pool.length === 1) {
        autoFillMatch = pool[0];
      } else {
        const userOwnedMatches = pool.filter((r) => r.userCount > 0);
        if (userOwnedMatches.length === 1) {
          autoFillMatch = userOwnedMatches[0];
        }
      }
    }

    const crossVehicleDigitMatches =
      exactSameVehicle.length === 0
        ? exactOtherVehicle.slice(0, 4)
        : [];

    // Pencarian mendekati (prefix 3 digit atau typo 1 digit)
    let nearMatches: KnownPlatRecord[] = [];
    if (exactSameVehicle.length === 0) {
      const scoredNear: Array<{ rec: KnownPlatRecord; dist: number; isPrefix: boolean }> = [];
      for (const rec of sameVehiclePlats) {
        if (rec.digits === cleaned) continue;
        const isPrefix = rec.digits.startsWith(cleaned);
        const isContains = !isPrefix && (rec.digits.includes(cleaned) || cleaned.includes(rec.digits));
        const dist = levenshteinDistance(cleaned, rec.digits);

        if (cleaned.length === 3) {
          if (isPrefix || isContains) {
            scoredNear.push({ rec, dist: isPrefix ? 0 : 1, isPrefix });
          }
        } else if (dist <= 1 || isPrefix || isContains) {
          scoredNear.push({ rec, dist, isPrefix });
        }
      }

      scoredNear.sort((a, b) => {
        if (a.isPrefix !== b.isPrefix) return a.isPrefix ? -1 : 1;
        if (a.dist !== b.dist) return a.dist - b.dist;
        return compareKnownPlats(a.rec, b.rec, targetVehicle);
      });

      nearMatches = scoredNear.slice(0, 5).map((item) => item.rec);

      // Jika di jenis kendaraan terpilih tidak ada kecocokan/kemiripan sama sekali dan juga belum ada exact cross-vehicle,
      // cek kemiripan 3-digit prefix di jenis kendaraan lain sebagai peringatan informatif.
      if (nearMatches.length === 0 && crossVehicleDigitMatches.length === 0 && cleaned.length === 3 && otherVehiclePlats.length > 0) {
        const otherPrefix = otherVehiclePlats
          .filter((r) => r.digits.startsWith(cleaned))
          .sort((a, b) => compareKnownPlats(a, b, ''))
          .slice(0, 4);
        if (otherPrefix.length > 0) {
          return {
            autoFillMatch: null,
            exactMatches: [],
            nearMatches: [],
            vehicleMismatchRecord: null,
            crossVehicleDigitMatches: otherPrefix,
            exactMatchedRecord: null,
            isDigitsOnlyInput: true
          };
        }
      }
    }

    return {
      autoFillMatch,
      exactMatches: exactSameVehicle.slice(0, 5),
      nearMatches,
      vehicleMismatchRecord: null,
      crossVehicleDigitMatches,
      exactMatchedRecord: null,
      isDigitsOnlyInput: true
    };
  }

  // KASUS 2: Input alfanumerik (huruf + angka, misal: B9038TAN, B9038, B9039TAN)
  const exactMatchedRecord = knownPlats.find((r) => r.plat === cleaned) || null;
  if (exactMatchedRecord) {
    const vehicleMismatchRecord =
      targetVehicle &&
      exactMatchedRecord.vehicleType &&
      exactMatchedRecord.vehicleType !== targetVehicle
        ? exactMatchedRecord
        : null;

    return {
      autoFillMatch: null,
      exactMatches: [],
      nearMatches: [],
      vehicleMismatchRecord,
      crossVehicleDigitMatches: [],
      exactMatchedRecord,
      isDigitsOnlyInput: false
    };
  }

  if (cleaned.length < 4) {
    return emptyResult;
  }

  const inputDigits = extractPlatDigits(cleaned);
  const scoredAlnumNear: Array<{ rec: KnownPlatRecord; score: number }> = [];

  for (const rec of knownPlats) {
    const isPrefix = rec.plat.startsWith(cleaned);
    const sameDigits = inputDigits.length >= 4 && rec.digits === inputDigits;
    const platDist = levenshteinDistance(cleaned, rec.plat);
    const digitDist =
      inputDigits.length >= 4 && rec.digits.length >= 4
        ? levenshteinDistance(inputDigits, rec.digits)
        : 99;

    const isClose =
      isPrefix ||
      sameDigits ||
      platDist <= 1 ||
      (cleaned.length >= 6 && rec.plat.length >= 6 && platDist <= 2 && digitDist <= 1);

    if (!isClose) continue;

    // Semakin kecil skor semakin relevan
    let score = 10;
    if (isPrefix) score = 1;
    else if (sameDigits && platDist <= 2) score = 2;
    else if (platDist === 1) score = 3;
    else if (sameDigits) score = 4;
    else score = 5;

    // Prioritaskan jenis kendaraan yang sama
    if (targetVehicle && rec.vehicleType && rec.vehicleType !== targetVehicle) {
      score += 3;
    }

    scoredAlnumNear.push({ rec, score });
  }

  scoredAlnumNear.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return compareKnownPlats(a.rec, b.rec, targetVehicle);
  });

  return {
    autoFillMatch: null,
    exactMatches: [],
    nearMatches: scoredAlnumNear.slice(0, 4).map((item) => item.rec),
    vehicleMismatchRecord: null,
    crossVehicleDigitMatches: [],
    exactMatchedRecord: null,
    isDigitsOnlyInput: false
  };
}

/**
 * Mengambil daftar pilihan plat nomor dari riwayat Activity yang relevan dengan jenis kendaraan
 * dan teks yang sedang diketik (termasuk saat kolom masih kosong atau baru 1-3 karakter).
 */
export function getRecommendedHistoryPlats(
  knownPlats: KnownPlatRecord[],
  selectedVehicleType?: string,
  rawQuery?: string,
  limit = 6
): KnownPlatRecord[] {
  if (!Array.isArray(knownPlats) || knownPlats.length === 0) return [];

  const targetVehicle = normalizeVehicleType(selectedVehicleType);
  const cleanedQuery = sanitizePlatNomor(rawQuery || '');

  const vehiclePool = targetVehicle
    ? knownPlats.filter((r) => !r.vehicleType || r.vehicleType === targetVehicle)
    : knownPlats;

  if (vehiclePool.length === 0) return [];

  const filtered = cleanedQuery
    ? vehiclePool.filter(
        (r) => r.plat.includes(cleanedQuery) || r.digits.includes(cleanedQuery)
      )
    : vehiclePool;

  const sorted = [...filtered].sort((a, b) => {
    if (cleanedQuery) {
      const aStarts = a.plat.startsWith(cleanedQuery) || a.digits.startsWith(cleanedQuery) ? 1 : 0;
      const bStarts = b.plat.startsWith(cleanedQuery) || b.digits.startsWith(cleanedQuery) ? 1 : 0;
      if (aStarts !== bStarts) return bStarts - aStarts;
    }
    const aMine = a.userCount > 0 ? 1 : 0;
    const bMine = b.userCount > 0 ? 1 : 0;
    if (aMine !== bMine) return bMine - aMine;
    if (a.userCount !== b.userCount) return b.userCount - a.userCount;
    if (a.lastUsedAt !== b.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
    if (a.totalCount !== b.totalCount) return b.totalCount - a.totalCount;
    return a.plat.localeCompare(b.plat);
  });

  return sorted.slice(0, limit);
}
