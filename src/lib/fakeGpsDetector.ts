/**
 * Utility for Front-End Web Browser / Geolocation API Fake GPS & Mock Location Detection
 *
 * Implementasi GPS Integrity & Risk Scoring System:
 * 1. Movement & Speed Analysis (Haversine Geodesic Distance, Elapsed Time, Speed in km/h)
 * 2. Accuracy Pattern Analysis (Zero-Accuracy, Unnatural Precision vs Sinyal Buruk)
 * 3. Timestamp Progression Analysis (Dinamika Fix vs Caching Browser vs Future Time)
 * 4. Altitude & 3D Fix Evidence (Supporting Evidence)
 * 5. Historical Pattern & Anomaly Accumulation (Buffer 10 fix terakhir)
 */

export type GpsRiskLevel = 'NORMAL' | 'WARNING' | 'SUSPICIOUS' | 'HIGH_RISK';
export type GpsQualityGrade = 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR';

export interface SignalEvaluation {
  status: 'VALID' | 'ANOMALI' | 'WARNING';
  score: number; // 0 - 100 (100 = Sangat Bagus/Valid)
  detail: string;
  note: string;
}

export interface ParameterEvaluation {
  parameterName: string;
  status: 'VALID' | 'ANOMALI' | 'WARNING';
  score: number; // 0 - 100
  detailValue: string;
  analysisNote: string;
}

export interface FakeGpsCheckResult {
  // === FIELD COMPATIBILITY LAMA (Mencegah Breaking Change) ===
  isFake: boolean;                  // true jika riskLevel === 'HIGH_RISK'
  reason: string;                   // Ringkasan penjelasan
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';
  overallScore: number;             // Skor Validitas Hardware (100 - riskScore)
  timeDeltaMs?: number | null;
  isTimestampStagnant?: boolean;
  evaluations?: {
    timestamp: ParameterEvaluation;
    accuracy: ParameterEvaluation;
    elevation: ParameterEvaluation;
    consistency?: ParameterEvaluation;
  };

  // === FIELD INTEGRITAS & RISIKO BARU ===
  riskLevel: GpsRiskLevel;          // 'NORMAL' | 'WARNING' | 'SUSPICIOUS' | 'HIGH_RISK'
  riskScore: number;                // 0 (Sangat Aman) - 100 (Sangat Berisiko)
  qualityGrade: GpsQualityGrade;    // 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR'
  reasons: string[];                // Array detail alasan anomali
  
  signals: {
    movement: SignalEvaluation & { calculatedSpeedKmh?: number | null; distanceMeters?: number | null };
    timestamp: SignalEvaluation & { timeDeltaMs?: number | null; isStagnant?: boolean };
    accuracy: SignalEvaluation & { currentAccuracyMeters?: number | null; isZeroAccuracy?: boolean };
    altitude: SignalEvaluation & { altitudeMeters?: number | null };
    consistency: SignalEvaluation & { patternNotes?: string; isZeroDrift?: boolean; averageJitterMeters?: number | null };
  };

  diagnostics: {
    speedKmh: number | null;
    distanceMeters: number | null;
    elapsedSeconds: number | null;
    fixCountInHistory: number;
    summaryText: string;
  };

  capturedAt: number;               // Timestamp lokal saat GPS diambil (Offline Ready)
}

// Memory Buffer untuk menyimpan histori fix GPS terakhir (Maksimal 10 fix)
interface GpsFixHistoryItem {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  altitude: number | null;
  altitudeAccuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
  timestamp: number;
  recordedAt: number;
}

export interface PreviousActivityReference {
  siteId?: string;
  coordinatesActual: string;
  timestampMs: number;
}

export interface FakeGpsExtraOptions {
  photoCaptureCoords?: string | null;
  photoCaptureTimestampMs?: number | null;
  photoCaptureAccuracy?: number | null;
  coordinatesDb?: string | null;
  previousDayExactMatches?: Array<{ tanggal: string; siteId?: string }>;
}

const gpsFixHistory: GpsFixHistoryItem[] = [];
const MAX_HISTORY_ITEMS = 10;
const PERSISTED_GPS_FIXES_KEY = 'op_gps_last_fixes_v1';
const PERSISTED_GPS_FIX_TTL_MS = 30 * 60 * 1000; // 30 minutes anti-refresh persistence

function hydratePersistedGpsFixes(): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(PERSISTED_GPS_FIXES_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    for (const item of parsed) {
      if (
        item &&
        typeof item.latitude === 'number' &&
        typeof item.longitude === 'number' &&
        !isNaN(item.latitude) &&
        !isNaN(item.longitude) &&
        typeof item.recordedAt === 'number' &&
        now - item.recordedAt <= PERSISTED_GPS_FIX_TTL_MS &&
        now - item.recordedAt >= -60000
      ) {
        gpsFixHistory.push({
          latitude: item.latitude,
          longitude: item.longitude,
          accuracy: typeof item.accuracy === 'number' ? item.accuracy : null,
          altitude: typeof item.altitude === 'number' ? item.altitude : null,
          altitudeAccuracy: typeof item.altitudeAccuracy === 'number' ? item.altitudeAccuracy : null,
          speed: typeof item.speed === 'number' ? item.speed : null,
          heading: typeof item.heading === 'number' ? item.heading : null,
          timestamp: typeof item.timestamp === 'number' && item.timestamp > 0 ? item.timestamp : item.recordedAt,
          recordedAt: item.recordedAt
        });
      }
    }
    if (gpsFixHistory.length > MAX_HISTORY_ITEMS) {
      gpsFixHistory.splice(0, gpsFixHistory.length - MAX_HISTORY_ITEMS);
    }
  } catch {
    // Ignore storage read issues
  }
}

function persistRecentGpsFixes(): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const now = Date.now();
    const recent = gpsFixHistory
      .filter((item) => now - item.recordedAt <= PERSISTED_GPS_FIX_TTL_MS)
      .slice(-3);
    localStorage.setItem(PERSISTED_GPS_FIXES_KEY, JSON.stringify(recent));
  } catch {
    // Ignore storage quota/private mode issues
  }
}

function countSignificantDecimals(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const fixed = Math.abs(val).toFixed(8).replace(/0+$/, '');
  const dotIdx = fixed.indexOf('.');
  if (dotIdx === -1) return 0;
  return fixed.length - dotIdx - 1;
}

// Hydrate any recent GPS fixes persisted before page reload / PWA reopen
hydratePersistedGpsFixes();

/**
 * Menghitung jarak geodesic antar dua koordinat (Latitude, Longitude) menggunakan rumus Haversine.
 * Hasil dalam satuan meter.
 */
export function calculateHaversineDistanceInMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371000; // Radius bumi dalam meter
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Clear history buffer (Bermanfaat untuk testing / reset session)
 */
export function resetGpsHistoryBuffer(): void {
  gpsFixHistory.length = 0;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(PERSISTED_GPS_FIXES_KEY);
    }
  } catch {}
}

/**
 * Mengumpankan sampel posisi GPS secara non-blocking ke buffer histori selama form/tab aktif (Prioritas #1).
 * Mencegah duplikasi objek fix cache yang identik namun tetap merekam setiap perubahan timestamp/koordinat/akurasi.
 */
export function recordGpsFixSample(position: GeolocationPosition | null): number {
  if (!position || !position.coords) {
    return gpsFixHistory.length;
  }

  const { coords, timestamp } = position;
  const lat = coords.latitude;
  const lon = coords.longitude;
  if (typeof lat !== 'number' || typeof lon !== 'number' || isNaN(lat) || isNaN(lon)) {
    return gpsFixHistory.length;
  }

  const now = Date.now();
  const fixTs = timestamp && typeof timestamp === 'number' && timestamp > 0 ? timestamp : now;
  const acc = coords.accuracy ?? null;
  const alt = coords.altitude ?? null;
  const altAcc = coords.altitudeAccuracy ?? null;
  const spd = coords.speed ?? null;
  const hdg = coords.heading ?? null;

  const last = gpsFixHistory.length > 0 ? gpsFixHistory[gpsFixHistory.length - 1] : null;
  if (
    last &&
    last.timestamp === fixTs &&
    last.latitude === lat &&
    last.longitude === lon &&
    last.accuracy === acc
  ) {
    // Fix identik dari cache browser, tidak perlu diduplikasi
    return gpsFixHistory.length;
  }

  gpsFixHistory.push({
    latitude: lat,
    longitude: lon,
    accuracy: acc,
    altitude: alt,
    altitudeAccuracy: altAcc,
    speed: spd,
    heading: hdg,
    timestamp: fixTs,
    recordedAt: now
  });

  if (gpsFixHistory.length > MAX_HISTORY_ITEMS) {
    gpsFixHistory.shift();
  }

  persistRecentGpsFixes();

  return gpsFixHistory.length;
}

function parseCoordinatePair(coordStr: string): { lat: number; lon: number } | null {
  if (!coordStr) return null;
  const clean = coordStr.replace(/[()\[\]]/g, '').trim();
  const parts = clean.split(/[\s,]+/);
  if (parts.length >= 2) {
    const lat = parseFloat(parts[0]);
    const lon = parseFloat(parts[1]);
    if (!isNaN(lat) && !isNaN(lon) && lat !== 0 && lon !== 0) {
      return { lat, lon };
    }
  }
  return null;
}

/**
 * Detects GPS Integrity & Risk Score based on Geolocation API signals:
 * 1. Movement & Speed Analysis (Haversine Distance, Elapsed Time, Speed km/h, Cross-Activity Velocity)
 * 2. Accuracy Pattern Analysis (Zero-Accuracy, Unnatural Precision vs Poor Signal)
 * 3. Timestamp Progression Analysis (Dynamic Fix vs Browser Caching)
 * 4. Elevation 3D Fix Evidence
 * 5. Historical Consistency Analysis (Zero Drift, Zero Accuracy Variance, Kinematic Check)
 */
export function detectFakeGps(
  position: GeolocationPosition | null,
  coordsActualStr: string = '',
  previousPosition?: GeolocationPosition | null,
  checkHistoryCount: number = 1,
  formOpenPosition?: GeolocationPosition | null,
  previousActivityRef?: PreviousActivityReference | null,
  extraOptions?: FakeGpsExtraOptions
): FakeGpsCheckResult {
  const now = Date.now();
  const capturedAt = now;

  const defaultEvaluations = {
    timestamp: {
      parameterName: 'Timestamp Hardware Delta (ms)',
      status: 'WARNING' as const,
      score: 50,
      detailValue: 'Delta: - ms (Null)',
      analysisNote: 'Objek Geolocation Position tidak tersedia.'
    },
    accuracy: {
      parameterName: 'Akurasi Radius (Accuracy)',
      status: 'WARNING' as const,
      score: 50,
      detailValue: 'Akurasi Tidak Terbaca',
      analysisNote: 'Nilai akurasi horizontal tidak dapat diakses.'
    },
    elevation: {
      parameterName: 'Data Elevasi Vertikal (Altitude)',
      status: 'WARNING' as const,
      score: 50,
      detailValue: 'Elevasi Tidak Terbaca',
      analysisNote: 'Data ketinggian vertikal tidak dapat diakses.'
    }
  };

  const defaultSignals = {
    movement: { status: 'VALID' as const, score: 100, detail: 'Tidak Ada Data Pergerakan', note: 'Fix awal / tidak ada pembanding' },
    timestamp: { status: 'WARNING' as const, score: 50, detail: 'Tidak Ada Data Timestamp', note: 'Objek position tidak tersedia' },
    accuracy: { status: 'WARNING' as const, score: 50, detail: 'Akurasi Tidak Terbaca', note: 'Tidak ada data akurasi' },
    altitude: { status: 'VALID' as const, score: 100, detail: 'Ketinggian Tidak Tersedia', note: 'Browser standar / Indoor' },
    consistency: { status: 'VALID' as const, score: 100, detail: 'Histori Terbatas', note: 'Membutuhkan polling berulang' }
  };

  // Kasus: Objek Geolocation null/kosong
  if (!position) {
    if (!coordsActualStr || coordsActualStr.includes('tidak') || coordsActualStr.includes('gagal')) {
      return {
        isFake: false,
        reason: 'GPS tidak aktif / tidak tersedia',
        confidence: 'NONE',
        overallScore: 50,
        timeDeltaMs: null,
        isTimestampStagnant: false,
        evaluations: defaultEvaluations,
        riskLevel: 'NORMAL',
        riskScore: 0,
        qualityGrade: 'POOR',
        reasons: [],
        signals: defaultSignals,
        diagnostics: {
          speedKmh: null,
          distanceMeters: null,
          elapsedSeconds: null,
          fixCountInHistory: gpsFixHistory.length,
          summaryText: 'GPS tidak aktif atau izin lokasi ditolak'
        },
        capturedAt
      };
    }

    return {
      isFake: true,
      reason: 'Koordinat GPS didapatkan tanpa objek Geolocation API bawaan browser',
      confidence: 'HIGH',
      overallScore: 0,
      timeDeltaMs: null,
      isTimestampStagnant: false,
      evaluations: defaultEvaluations,
      riskLevel: 'HIGH_RISK',
      riskScore: 90,
      qualityGrade: 'POOR',
      reasons: ['Koordinat didapatkan tanpa objek Geolocation API resmi browser'],
      signals: {
        ...defaultSignals,
        timestamp: { status: 'ANOMALI', score: 0, detail: 'Non-API Fix', note: 'Injeksi koordinat eksternal' }
      },
      diagnostics: {
        speedKmh: null,
        distanceMeters: null,
        elapsedSeconds: null,
        fixCountInHistory: gpsFixHistory.length,
        summaryText: 'Injeksi koordinat eksternal tanpa objek Geolocation API'
      },
      capturedAt
    };
  }

  const { coords, timestamp } = position;
  const lat = coords.latitude;
  const lon = coords.longitude;
  const acc = coords.accuracy;
  const alt = coords.altitude;
  const altAcc = coords.altitudeAccuracy;
  const spd = coords.speed;
  const hdg = coords.heading;

  const reasons: string[] = [];
  let riskScoreCumulative = 0; // Cumulative risk (0 - 100)

  const currentFixTs = timestamp && typeof timestamp === 'number' && timestamp > 0 ? timestamp : now;

  // Determine prevFix either from parameter or from internal buffer (avoiding self-comparison if already recorded)
  let prevFix: GpsFixHistoryItem | null = null;
  if (previousPosition && previousPosition.coords) {
    prevFix = {
      latitude: previousPosition.coords.latitude,
      longitude: previousPosition.coords.longitude,
      accuracy: previousPosition.coords.accuracy ?? null,
      altitude: previousPosition.coords.altitude ?? null,
      altitudeAccuracy: previousPosition.coords.altitudeAccuracy ?? null,
      speed: previousPosition.coords.speed ?? null,
      heading: previousPosition.coords.heading ?? null,
      timestamp: previousPosition.timestamp || now,
      recordedAt: now
    };
  } else if (gpsFixHistory.length > 0) {
    const lastInBuffer = gpsFixHistory[gpsFixHistory.length - 1];
    const isSameAsLast =
      lastInBuffer.timestamp === currentFixTs &&
      lastInBuffer.latitude === lat &&
      lastInBuffer.longitude === lon &&
      lastInBuffer.accuracy === acc;

    if (isSameAsLast) {
      prevFix = gpsFixHistory.length >= 2 ? gpsFixHistory[gpsFixHistory.length - 2] : null;
    } else {
      prevFix = lastInBuffer;
    }
  }

  // Save current fix to internal history buffer if not already the exact last entry
  recordGpsFixSample(position);
  const effectiveHistoryCount = Math.max(checkHistoryCount, gpsFixHistory.length);

  // --------------------------------------------------------------------------
  // 1. MOVEMENT & SPEED ANALYSIS (Haversine Distance & Speed)
  // --------------------------------------------------------------------------
  let distanceMeters: number | null = null;
  let elapsedSeconds: number | null = null;
  let calculatedSpeedKmh: number | null = null;
  let moveStatus: 'VALID' | 'ANOMALI' | 'WARNING' = 'VALID';
  let moveScore = 100;
  let moveDetail = 'Fix Awal / Diam';
  let moveNote = 'Lokasi stasioner atau fix pertama.';

  if (prevFix) {
    const rawDistanceMeters = calculateHaversineDistanceInMeters(
      prevFix.latitude,
      prevFix.longitude,
      lat,
      lon
    );
    // Kurangi radius ketidakpastian akurasi jika salah satu fix berasal dari jaringan/indoor kasar (> 80m)
    const prevAccVal = prevFix.accuracy ?? 0;
    const currAccVal = acc ?? 0;
    const convergenceAllowance = (prevAccVal > 80 || currAccVal > 80) ? (prevAccVal + currAccVal) * 1.5 : 0;
    distanceMeters = Math.max(0, rawDistanceMeters - convergenceAllowance);

    const elapsedMs = Math.abs(currentFixTs - prevFix.timestamp);
    elapsedSeconds = elapsedMs / 1000;

    if (elapsedSeconds > 0) {
      // Speed in km/h = (meters / seconds) * 3.6
      calculatedSpeedKmh = (distanceMeters / elapsedSeconds) * 3.6;
    } else {
      calculatedSpeedKmh = distanceMeters > 50 ? 9999 : 0;
    }

    if (distanceMeters > 5) {
      moveDetail = `${distanceMeters.toFixed(1)}m dalam ${elapsedSeconds.toFixed(1)}s (${calculatedSpeedKmh !== null ? calculatedSpeedKmh.toFixed(1) : 0} km/h)`;

      if (calculatedSpeedKmh !== null && calculatedSpeedKmh > 150) {
        // Teleportasi ekstrim (> 150 km/h)
        moveStatus = 'ANOMALI';
        moveScore = 10;
        const startCoordsStr = `${prevFix.latitude.toFixed(6)}, ${prevFix.longitude.toFixed(6)}`;
        const endCoordsStr = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
        moveNote = `Teleportasi ekstrim: pergerakan ${distanceMeters.toFixed(0)}m dalam ${elapsedSeconds.toFixed(1)}s (kecepatan ${calculatedSpeedKmh.toFixed(0)} km/h) dari [${startCoordsStr}] ke [${endCoordsStr}] di luar batas fisik operasional.`;
        reasons.push(`Dugaan Teleportasi lokasi (${distanceMeters.toFixed(0)}m dalam ${elapsedSeconds.toFixed(1)}s, ${calculatedSpeedKmh.toFixed(0)} km/h | Awal: ${startCoordsStr} -> Akhir: ${endCoordsStr})`);
        riskScoreCumulative += 80;
      } else if (calculatedSpeedKmh !== null && calculatedSpeedKmh > 100) {
        // Kecepatan tinggi / jalan tol (100 - 150 km/h)
        moveStatus = 'WARNING';
        moveScore = 70;
        moveNote = `Pergerakan kendaraan cepat (${calculatedSpeedKmh.toFixed(0)} km/h). Normal pada perjalanan jalan tol / kendaraan cepat.`;
        riskScoreCumulative += 15;
      } else {
        moveStatus = 'VALID';
        moveScore = 100;
        moveNote = `Pergerakan normal dalam batas fisik (${calculatedSpeedKmh !== null ? calculatedSpeedKmh.toFixed(1) : 0} km/h).`;
      }
    } else {
      moveDetail = `Stasioner (${distanceMeters.toFixed(1)}m)`;
      moveNote = 'Pengguna diam di lokasi yang sama.';
    }
  }

  // 1a-extra. Scan seluruh pasangan berurutan di gpsFixHistory (dalam 10 menit terakhir)
  // untuk menangkap lompatan saat berpindah aplikasi (visibilitychange) meskipun user menunggu beberapa detik sebelum submit
  if (moveStatus !== 'ANOMALI' && gpsFixHistory.length >= 2) {
    for (let i = 1; i < gpsFixHistory.length; i++) {
      const p1 = gpsFixHistory[i - 1];
      const p2 = gpsFixHistory[i];
      if (now - p1.recordedAt > 10 * 60 * 1000) continue;

      const rawStepDist = calculateHaversineDistanceInMeters(p1.latitude, p1.longitude, p2.latitude, p2.longitude);
      const p1Acc = p1.accuracy ?? 0;
      const p2Acc = p2.accuracy ?? 0;
      const stepConvergence = (p1Acc > 80 || p2Acc > 80) ? (p1Acc + p2Acc) * 1.5 : 0;
      const stepDist = Math.max(0, rawStepDist - stepConvergence);

      const stepElapsedMs = Math.max(500, Math.abs(p2.timestamp - p1.timestamp));
      const stepElapsedSec = stepElapsedMs / 1000;
      const stepSpeedKmh = (stepDist / stepElapsedSec) * 3.6;

      if (stepDist > 200 && stepSpeedKmh > 150) {
        moveStatus = 'ANOMALI';
        moveScore = 10;
        const startCoordsStr = `${p1.latitude.toFixed(6)}, ${p1.longitude.toFixed(6)}`;
        const endCoordsStr = `${p2.latitude.toFixed(6)}, ${p2.longitude.toFixed(6)}`;
        const distStr = stepDist >= 1000 ? `${(stepDist / 1000).toFixed(1)} km` : `${Math.round(stepDist)}m`;
        const jumpReason = `Dugaan Teleportasi antar-sampel sesi (${distStr} dalam ${stepElapsedSec.toFixed(1)}s, ${Math.round(stepSpeedKmh)} km/h | Awal: ${startCoordsStr} -> Akhir: ${endCoordsStr})`;
        reasons.push(jumpReason);
        riskScoreCumulative += 80;
        moveNote += ` [LOMPATAN SESI: ${jumpReason}]`;
        break;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 1b. ADDITIONAL TELEPORTATION CHECK (Form Open / Baseline vs Form Submit Comparison)
  // --------------------------------------------------------------------------
  if (formOpenPosition && formOpenPosition.coords && lat !== null && lon !== null) {
    const openLat = formOpenPosition.coords.latitude;
    const openLon = formOpenPosition.coords.longitude;
    const openTs = formOpenPosition.timestamp || (currentFixTs - 10000);
    const openAcc = formOpenPosition.coords.accuracy ?? 0;
    const currAccVal = acc ?? 0;

    const rawFormDistMeters = calculateHaversineDistanceInMeters(openLat, openLon, lat, lon);
    const formConvergence = (openAcc > 80 || currAccVal > 80) ? (openAcc + currAccVal) * 1.5 : 0;
    const formDistMeters = Math.max(0, rawFormDistMeters - formConvergence);

    const formElapsedMs = Math.max(500, Math.abs(currentFixTs - openTs));
    const formElapsedSec = formElapsedMs / 1000;
    const formSpeedKmh = (formDistMeters / formElapsedSec) * 3.6;

    if (formDistMeters > 50) {
      const startCoordsStr = `${openLat.toFixed(6)}, ${openLon.toFixed(6)}`;
      const endCoordsStr = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
      if (formSpeedKmh > 150) {
        moveStatus = 'ANOMALI';
        moveScore = Math.min(moveScore, 10);
        const distStr = formDistMeters >= 1000 ? `${(formDistMeters / 1000).toFixed(1)} km` : `${Math.round(formDistMeters)}m`;
        const reasonStr = `Dugaan Teleportasi saat pengisian form (${distStr} dalam ${formElapsedSec.toFixed(1)}s, ${Math.round(formSpeedKmh)} km/h | Awal: ${startCoordsStr} -> Akhir: ${endCoordsStr})`;
        reasons.push(reasonStr);
        riskScoreCumulative += 80;
        moveNote += ` [ANOMALI FORM: ${reasonStr}]`;
      } else if (formSpeedKmh > 100) {
        moveStatus = 'ANOMALI';
        moveScore = Math.min(moveScore, 30);
        const distStr = formDistMeters >= 1000 ? `${(formDistMeters / 1000).toFixed(1)} km` : `${Math.round(formDistMeters)}m`;
        const reasonStr = `Lompatan lokasi saat pengisian form (${distStr} dalam ${formElapsedSec.toFixed(1)}s, ${Math.round(formSpeedKmh)} km/h | Awal: ${startCoordsStr} -> Akhir: ${endCoordsStr})`;
        reasons.push(reasonStr);
        riskScoreCumulative += 60;
        moveNote += ` [ANOMALI FORM: ${reasonStr}]`;
      } else if (formDistMeters > 1000 && formElapsedSec < 60) {
        moveStatus = 'ANOMALI';
        moveScore = Math.min(moveScore, 20);
        const reasonStr = `Teleportasi lokasi ${(formDistMeters / 1000).toFixed(1)} km dalam ${Math.round(formElapsedSec)}s (${Math.round(formSpeedKmh)} km/h | Awal: ${startCoordsStr} -> Akhir: ${endCoordsStr})`;
        reasons.push(reasonStr);
        riskScoreCumulative += 75;
        moveNote += ` [ANOMALI FORM: ${reasonStr}]`;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 1c. PRIORITAS #2: CROSS-ACTIVITY VELOCITY CHECK (Antar Laporan di Hari yang Sama)
  // --------------------------------------------------------------------------
  if (previousActivityRef && previousActivityRef.coordinatesActual && previousActivityRef.timestampMs > 0) {
    const prevActCoords = parseCoordinatePair(previousActivityRef.coordinatesActual);
    const actElapsedMs = now - previousActivityRef.timestampMs;
    // Evaluasi jika laporan sebelumnya berada di hari yang sama (antara 3 detik s/d 14 jam yang lalu)
    if (prevActCoords && actElapsedMs >= 3000 && actElapsedMs <= 14 * 3600 * 1000) {
      const actDistMeters = calculateHaversineDistanceInMeters(
        prevActCoords.lat,
        prevActCoords.lon,
        lat,
        lon
      );
      const actElapsedSec = actElapsedMs / 1000;
      const actSpeedKmh = (actDistMeters / actElapsedSec) * 3.6;

      // Hanya evaluasi jika perpindahan jarak > 1.5 km agar kebal terhadap fluktuasi GPS indoor antar gedung
      if (actDistMeters > 1500 && (actSpeedKmh > 150 || (actDistMeters > 2500 && actElapsedSec < 90))) {
        moveStatus = 'ANOMALI';
        moveScore = Math.min(moveScore, 10);
        const distKmStr = `${(actDistMeters / 1000).toFixed(1)} km`;
        const durationStr = actElapsedSec < 120
          ? `${Math.round(actElapsedSec)} detik`
          : `${Math.round(actElapsedSec / 60)} menit`;
        const prevSiteLabel = previousActivityRef.siteId ? ` [${previousActivityRef.siteId}]` : '';
        const crossActReason = `Dugaan Teleportasi antar-laporan kegiatan (${distKmStr} dalam ${durationStr}, ~${Math.round(actSpeedKmh)} km/h dari laporan sebelumnya${prevSiteLabel})`;
        reasons.push(crossActReason);
        riskScoreCumulative += 80;
        moveNote += ` [ANOMALI ANTAR-LAPORAN: ${crossActReason}]`;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 1d. PHOTO CAPTURE SNAPSHOT VS SUBMIT COORDINATE JUMP CHECK
  // Menangkap pelaku yang mengaktifkan/mematikan Fake GPS di antara saat jepret foto dan saat klik simpan
  // --------------------------------------------------------------------------
  if (extraOptions?.photoCaptureCoords && lat !== null && lon !== null) {
    const photoCoords = parseCoordinatePair(extraOptions.photoCaptureCoords);
    if (photoCoords) {
      const rawPhotoDist = calculateHaversineDistanceInMeters(
        photoCoords.lat,
        photoCoords.lon,
        lat,
        lon
      );
      const photoAccVal = extraOptions.photoCaptureAccuracy ?? 0;
      const currAccVal = acc ?? 0;
      const photoConvergence = (photoAccVal > 80 || currAccVal > 80) ? (photoAccVal + currAccVal) * 1.5 : 0;
      const photoDistMeters = Math.max(0, rawPhotoDist - photoConvergence);

      const photoTs = extraOptions.photoCaptureTimestampMs || (now - 10000);
      const photoElapsedSec = Math.max(1, Math.abs(now - photoTs) / 1000);
      const photoSpeedKmh = (photoDistMeters / photoElapsedSec) * 3.6;

      if (photoDistMeters > 150 && (photoSpeedKmh > 150 || (photoDistMeters > 500 && photoElapsedSec < 60))) {
        moveStatus = 'ANOMALI';
        moveScore = Math.min(moveScore, 10);
        const distStr = photoDistMeters >= 1000 ? `${(photoDistMeters / 1000).toFixed(1)} km` : `${Math.round(photoDistMeters)}m`;
        const photoJumpReason = `Lompatan koordinat antara saat ambil foto dan simpan laporan (${distStr} dalam ${Math.round(photoElapsedSec)}s, ~${Math.round(photoSpeedKmh)} km/h)`;
        reasons.push(photoJumpReason);
        riskScoreCumulative += 75;
        moveNote += ` [ANOMALI FOTO-SUBMIT: ${photoJumpReason}]`;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 1e. KINEMATIC MISMATCH (Koordinat berpindah cepat namun sensor speed = 0 m/s konstan)
  // --------------------------------------------------------------------------
  if (
    prevFix &&
    distanceMeters !== null &&
    distanceMeters > 100 &&
    calculatedSpeedKmh !== null &&
    calculatedSpeedKmh > 60 &&
    spd === 0 &&
    prevFix.speed === 0
  ) {
    if (moveStatus === 'VALID') {
      moveStatus = 'WARNING';
      moveScore = Math.min(moveScore, 65);
    }
    const kinReason = `Ketidaksesuaian sensor kecepatan (speed 0 m/s saat lokasi berpindah ~${Math.round(calculatedSpeedKmh)} km/h)`;
    reasons.push(kinReason);
    riskScoreCumulative += 25;
    moveNote += ` [KINEMATIC: ${kinReason}]`;
  }

  // --------------------------------------------------------------------------
  // 1f. CROSS-DAY EXACT 6-DECIMAL COORDINATE REPLAY (Bookmark/Favorite Pin Fake GPS)
  // --------------------------------------------------------------------------
  const prevDayMatches = Array.isArray(extraOptions?.previousDayExactMatches)
    ? extraOptions!.previousDayExactMatches
    : [];
  if (prevDayMatches.length > 0 && (acc === null || acc <= 65)) {
    const distinctDates = Array.from(new Set(prevDayMatches.map((m) => m.tanggal).filter(Boolean)));
    if (distinctDates.length >= 2) {
      reasons.push(`Koordinat 6 desimal identik persis pada ${distinctDates.length} hari berbeda (${distinctDates.slice(0, 3).join(', ')}) — indikasi kuat Bookmark/Pin Fake GPS`);
      riskScoreCumulative += 75;
    } else if (distinctDates.length === 1) {
      reasons.push(`Koordinat 6 desimal identik persis dengan laporan tanggal ${distinctDates[0]} — indikasi Bookmark/Pin Fake GPS`);
      riskScoreCumulative += 55;
    }
  }

  // --------------------------------------------------------------------------
  // 2. ACCURACY PATTERN ANALYSIS
  // --------------------------------------------------------------------------
  let accStatus: 'VALID' | 'ANOMALI' | 'WARNING' = 'VALID';
  let accScore = 100;
  let accDetail = '';
  let accNote = '';
  let isZeroAcc = false;

  if (acc !== null && acc !== undefined && !isNaN(acc)) {
    accDetail = `${acc.toFixed(2)} Meter`;

    if (acc === 0) {
      isZeroAcc = true;
      accStatus = 'ANOMALI';
      accScore = 0;
      accNote = 'Akurasi 0 meter merujuk pada pemotongan nilai estimasi error pada Fake GPS / Mock Location Spoofer.';
      reasons.push('Akurasi GPS 0m (Injeksi Provider Mock Location)');
      riskScoreCumulative += 80;
    } else if (acc <= 0.8) {
      accStatus = 'ANOMALI';
      accScore = 25;
      accNote = `Akurasi ${acc.toFixed(2)}m terlalu presisi secara tidak alami tanpa perlengkapan RTK/DGPS industri.`;
      reasons.push(`Akurasi GPS terlalu presisi (${acc.toFixed(1)}m)`);
      riskScoreCumulative += 30;
    } else if (Number.isInteger(acc) && acc <= 2) {
      accStatus = 'WARNING';
      accScore = 60;
      accNote = `Akurasi bernilai bulat konstan (${acc}m). Umum ditemukan pada beberapa software penguji lokasi.`;
      riskScoreCumulative += 15;
    } else if (acc > 500) {
      // Sinyal Buruk (Indoor / Urban Canyon / BTS) -> Terapkan Kualitas POOR, tetapi BUKAN Fake GPS
      accStatus = 'WARNING';
      accScore = 50;
      accNote = `Akurasi radius sangat luas (${Math.round(acc)}m). Pengguna kemungkinan berada di dalam gedung / area sinyal GPS lemah.`;
      // TIDAK menambah riskScoreCumulative untuk menghindari False Positive
    } else {
      accStatus = 'VALID';
      accScore = 100;
      accNote = 'Akurasi radius berada pada rentang fluktuasi alami penerima GPS fisik hardware.';
    }

    // Cek pemotongan presisi desimal koordinat (khas pin manual / Fake GPS: keduanya <= 4 desimal saat klaim akurasi <= 15m)
    const latDecimals = countSignificantDecimals(lat);
    const lonDecimals = countSignificantDecimals(lon);
    if (acc > 0 && acc <= 15 && latDecimals <= 4 && lonDecimals <= 4) {
      if (accStatus === 'VALID') {
        accStatus = 'WARNING';
        accScore = Math.min(accScore, 70);
      }
      reasons.push(`Presisi desimal koordinat terpotong (${latDecimals}/${lonDecimals} desimal pada akurasi ${acc.toFixed(1)}m)`);
      riskScoreCumulative += 20;
    }
  } else {
    accStatus = 'ANOMALI';
    accScore = 20;
    accDetail = 'Null Accuracy';
    accNote = 'Browser tidak menerima estimasi radius kesalahan dari sensor.';
    riskScoreCumulative += 25;
  }

  // --------------------------------------------------------------------------
  // 3. TIMESTAMP PROGRESSION ANALYSIS
  // --------------------------------------------------------------------------
  let tsStatus: 'VALID' | 'ANOMALI' | 'WARNING' = 'VALID';
  let tsScore = 100;
  let tsDetail = '';
  let tsNote = '';
  let calculatedDeltaMs: number | null = null;
  let isStagnant = false;

  if (timestamp && typeof timestamp === 'number' && timestamp > 0) {
    calculatedDeltaMs = now - timestamp;
    const absDeltaMs = Math.abs(calculatedDeltaMs);
    const formattedDeltaMs = `${calculatedDeltaMs.toLocaleString('id-ID')} ms`;

    // Evaluasi apakah timestamp stagnan saat polling berulang
    const prevTimestamp = prevFix?.timestamp;
    const isTimestampUnchanged = prevTimestamp !== undefined && prevTimestamp !== null && prevTimestamp === timestamp;

    if (effectiveHistoryCount > 1 && isTimestampUnchanged) {
      isStagnant = true;
      if (distanceMeters !== null && distanceMeters > 50) {
        // Stagnan padahal posisi berpindah jauh -> ANOMALI SANGAT KUAT
        tsStatus = 'ANOMALI';
        tsScore = 10;
        tsDetail = `${formattedDeltaMs} (STAGNAN DENGAN LOMPATAN)`;
        const startCoordsStr = prevFix ? `${prevFix.latitude.toFixed(6)}, ${prevFix.longitude.toFixed(6)}` : '-';
        const endCoordsStr = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
        tsNote = `Timestamp hardware (${timestamp}) tidak diperbarui saat lokasi berpindah sejauh ${distanceMeters.toFixed(0)}m dari [${startCoordsStr}] ke [${endCoordsStr}]. Indikasi replay attack/mock.`;
        reasons.push(`Timestamp stagnan saat koordinat berpindah (${distanceMeters.toFixed(0)}m | Awal: ${startCoordsStr} -> Akhir: ${endCoordsStr})`);
        riskScoreCumulative += 60;
      } else {
        // Stagnan saat pengguna diam -> Caching browser wajar (Bukan Fake GPS)
        tsStatus = 'WARNING';
        tsScore = 70;
        tsDetail = `${formattedDeltaMs} (Caching Browser)`;
        tsNote = `Timestamp hardware stagnan karena pengguna diam di tempat. Browser menghemat daya dengan caching fix terakhir.`;
      }
    } else if (calculatedDeltaMs < -5000) {
      tsStatus = 'ANOMALI';
      tsScore = 20;
      tsDetail = `${formattedDeltaMs} (Masa Depan)`;
      tsNote = `Timestamp hardware berada di masa depan (+${(absDeltaMs / 1000).toFixed(1)}s) relatif terhadap jam sistem.`;
      reasons.push(`Timestamp hardware di masa depan (+${(absDeltaMs / 1000).toFixed(1)}s)`);
      riskScoreCumulative += 60;
    } else if (absDeltaMs > 60000) {
      tsStatus = 'ANOMALI';
      tsScore = 40;
      tsDetail = `${formattedDeltaMs} (Latensi Sangat Tinggi)`;
      tsNote = `Delta waktu sangat besar (${formattedDeltaMs}). Terdapat lag tinggi antara fix hardware dan waktu sistem.`;
      riskScoreCumulative += 20;
    } else if (absDeltaMs > 20000) {
      tsStatus = 'WARNING';
      tsScore = 80;
      tsDetail = `${formattedDeltaMs} (Drift Sedang)`;
      tsNote = `Delta waktu ${formattedDeltaMs}. Fix GPS agak lambat direkam sistem, namun masih dalam toleransi jaringan.`;
    } else {
      tsStatus = 'VALID';
      tsScore = 100;
      tsDetail = `${formattedDeltaMs} (Dinami Fresh Fix)`;
      tsNote = `Timestamp hardware terus diperbarui secara dinamis oleh satelit.`;
    }
  } else {
    tsStatus = 'ANOMALI';
    tsScore = 10;
    tsDetail = 'Null / Invalid Timestamp';
    tsNote = 'Hardware tidak memancarkan timestamp perbaikan sinyal satelit.';
    reasons.push('Timestamp GPS hardware tidak valid / null');
    riskScoreCumulative += 30;
  }

  // --------------------------------------------------------------------------
  // 4. ALTITUDE & ELEVATION ANALYSIS (Supporting Evidence)
  // --------------------------------------------------------------------------
  let altStatus: 'VALID' | 'ANOMALI' | 'WARNING' = 'VALID';
  let altScore = 100;
  let altDetail = '';
  let altNote = '';

  if (alt !== null && alt !== undefined && !isNaN(alt)) {
    if (altAcc !== null && altAcc !== undefined && !isNaN(altAcc)) {
      altDetail = `Alt: ${alt.toFixed(1)}m (Acc: ${altAcc.toFixed(1)}m)`;
    } else {
      altDetail = `Alt: ${alt.toFixed(1)}m (Acc: -)`;
    }

    if (alt === 0 && (altAcc === 0 || altAcc === null || altAcc === undefined) && isZeroAcc) {
      altStatus = 'ANOMALI';
      altScore = 30;
      altNote = 'Elevasi bernilai 0.0m konstan tanpa deviasi vertikal dikombinasikan dengan akurasi horizontal 0m.';
      reasons.push('Elevasi 0m konstan tanpa akurasi ketinggian');
      riskScoreCumulative += 25;
    } else {
      altStatus = 'VALID';
      altScore = 100;
      altNote = 'Sensor memancarkan data Ketinggian/Elevasi 3D Fix hardware yang valid.';
    }
  } else {
    // Altitude null adalah hal NORMAL pada banyak browser / perangkat indoor.
    altStatus = 'VALID';
    altScore = 100;
    altDetail = 'Ketinggian Tidak Tersedia (Null)';
    altNote = 'Sinyal satelit 3D Fix vertikal tidak tersedia (Perangkat Indoor / Browser Standar). Normal.';
  }

  // --------------------------------------------------------------------------
  // 5. HISTORICAL CONSISTENCY & ZERO DRIFT / GPS JITTER ANALYSIS
  // --------------------------------------------------------------------------
  let consStatus: 'VALID' | 'ANOMALI' | 'WARNING' = 'VALID';
  let consScore = 100;
  let consDetail = `${gpsFixHistory.length} Fix Terakumulasi`;
  let consNote = 'Pola histori konsisten.';
  let isZeroDriftDetected = false;
  let avgJitterMeters: number | null = null;

  if (gpsFixHistory.length >= 3) {
    // Hitung delta jarak & waktu antar sampel berurutan pada histori fix
    const distanceDeltas: number[] = [];
    const timeDeltas: number[] = [];
    let zeroDistanceCount = 0;
    let totalJitter = 0;
    let jitterCount = 0;

    for (let i = 1; i < gpsFixHistory.length; i++) {
      const prev = gpsFixHistory[i - 1];
      const curr = gpsFixHistory[i];
      const d = calculateHaversineDistanceInMeters(
        prev.latitude,
        prev.longitude,
        curr.latitude,
        curr.longitude
      );
      const dt = curr.timestamp - prev.timestamp;

      distanceDeltas.push(d);
      timeDeltas.push(dt);

      if (d === 0 || d < 0.0001) {
        zeroDistanceCount++;
      } else if (d > 0 && d <= 5) {
        totalJitter += d;
        jitterCount++;
      }
    }

    if (jitterCount > 0) {
      avgJitterMeters = totalJitter / jitterCount;
    }

    // Cek apakah sampel beku 0.000000m (rasio >= 80% beku pada >= 3 sampel aktif, kebal terhadap 1 outlier/simulated drift)
    const isTimestampAdvancing = timeDeltas.some(dt => dt > 0);
    const recentAccs = gpsFixHistory.map(item => item.accuracy).filter((a): a is number => a !== null);
    const isAccConstantlyExact = recentAccs.length >= 3 && recentAccs.every(val => val === recentAccs[0]);
    const zeroRatio = distanceDeltas.length > 0 ? zeroDistanceCount / distanceDeltas.length : 0;
    const isHighZeroDriftRatio =
      zeroDistanceCount >= 3 &&
      zeroRatio >= 0.8;
    const isQuickFrozenSubmit =
      distanceDeltas.length === 2 &&
      zeroDistanceCount === 2 &&
      isTimestampAdvancing &&
      isAccConstantlyExact &&
      acc !== null &&
      acc <= 5;

    if (isHighZeroDriftRatio && isTimestampAdvancing && (isAccConstantlyExact || (acc !== null && acc <= 15))) {
      // Zero Drift Anomaly: >= 80% sampel beku 0.00m tanpa fluktuasi satelit alami yang konsisten
      isZeroDriftDetected = true;
      consStatus = 'ANOMALI';
      consScore = 10;
      consDetail = `Zero Drift (${zeroDistanceCount}/${distanceDeltas.length} fix statis 0.00m)`;
      consNote = `Anomali Zero Drift: ${Math.round(zeroRatio * 100)}% koordinat beku 0.00m (${zeroDistanceCount}/${distanceDeltas.length} fix aktif) tanpa fluktuasi radio satelit alami. Indikasi injeksi lokasi palsu.`;
      reasons.push(`Anomali Zero Drift GPS (${zeroDistanceCount}/${distanceDeltas.length} sampel fix beku 0.00m tanpa jitter satelit alami)`);
      riskScoreCumulative += 65;
    } else if (isQuickFrozenSubmit) {
      // Submit cepat dengan 2 delta berturut-turut beku 0.00m + akurasi konstan ketat <= 5m -> Warning pendukung
      consStatus = 'WARNING';
      consScore = 55;
      consDetail = `Statis Awal (2/2 fix 0.00m, acc ${acc}m)`;
      consNote = `Koordinat & akurasi (${acc}m) beku identik pada 2 perbaikan awal berturut-turut.`;
      reasons.push(`Koordinat awal beku identik 0.00m dengan akurasi konstan (${acc}m)`);
      riskScoreCumulative += 25;
    } else if (avgJitterMeters !== null && avgJitterMeters > 0) {
      // Jika terdapat fluktuasi mikro satelit alami (jitter > 0m) dengan rasio alami, sinyal GPS hardware VALID
      consStatus = 'VALID';
      consScore = 100;
      consDetail = `Jitter Alami (${avgJitterMeters.toFixed(2)}m)`;
      consNote = `Terverifikasi Fluktuasi Mikro GPS Alami (rata-rata jitter ${avgJitterMeters.toFixed(2)}m/fix). Sinyal radio satelit fisik hardware valid.`;
    } else if (recentAccs.length >= 4 && isAccConstantlyExact && recentAccs[0] < 3) {
      consStatus = 'WARNING';
      consScore = 60;
      consDetail = `Akurasi Beku (${recentAccs[0]}m)`;
      consNote = `Nilai akurasi (${recentAccs[0]}m) beku konstan dalam ${recentAccs.length} fix berturut-turut.`;
      riskScoreCumulative += 15;
    }
  }

  // --------------------------------------------------------------------------
  // FINAL RISK SCORE & LEVEL DETERMINATION
  // --------------------------------------------------------------------------
  // Cap risk score between 0 and 100
  const finalRiskScore = Math.min(100, Math.max(0, riskScoreCumulative));
  const overallScore = Math.max(0, 100 - finalRiskScore);

  let riskLevel: GpsRiskLevel = 'NORMAL';
  if (finalRiskScore >= 70) {
    riskLevel = 'HIGH_RISK';
  } else if (finalRiskScore >= 50) {
    riskLevel = 'SUSPICIOUS';
  } else if (finalRiskScore >= 30) {
    riskLevel = 'WARNING';
  } else {
    riskLevel = 'NORMAL';
  }

  // Determine GPS Quality Grade based on horizontal accuracy & availability
  let qualityGrade: GpsQualityGrade = 'EXCELLENT';
  if (acc === null || acc > 500) {
    qualityGrade = 'POOR';
  } else if (acc > 100) {
    qualityGrade = 'FAIR';
  } else if (acc > 25) {
    qualityGrade = 'GOOD';
  } else {
    qualityGrade = 'EXCELLENT';
  }

  // isFake is TRUE ONLY for HIGH_RISK or strong SUSPICIOUS with explicit reasons
  const isFake = riskLevel === 'HIGH_RISK' || (riskLevel === 'SUSPICIOUS' && reasons.length >= 2);

  const confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE' =
    finalRiskScore >= 70 ? 'HIGH' : finalRiskScore >= 50 ? 'MEDIUM' : finalRiskScore >= 30 ? 'LOW' : 'NONE';

  const evaluations: {
    timestamp: ParameterEvaluation;
    accuracy: ParameterEvaluation;
    elevation: ParameterEvaluation;
    consistency?: ParameterEvaluation;
  } = {
    timestamp: {
      parameterName: 'Timestamp Hardware Delta (ms)',
      status: tsStatus,
      score: tsScore,
      detailValue: tsDetail,
      analysisNote: tsNote
    },
    accuracy: {
      parameterName: 'Akurasi Radius (Accuracy)',
      status: accStatus,
      score: accScore,
      detailValue: accDetail,
      analysisNote: accNote
    },
    elevation: {
      parameterName: 'Data Elevasi Vertikal (Altitude)',
      status: altStatus,
      score: altScore,
      detailValue: altDetail,
      analysisNote: altNote
    },
    consistency: {
      parameterName: 'Deteksi Zero Drift & Jitter GPS',
      status: consStatus,
      score: consScore,
      detailValue: consDetail,
      analysisNote: consNote
    }
  };

  const signals = {
    movement: {
      status: moveStatus,
      score: moveScore,
      detail: moveDetail,
      note: moveNote,
      calculatedSpeedKmh,
      distanceMeters
    },
    timestamp: {
      status: tsStatus,
      score: tsScore,
      detail: tsDetail,
      note: tsNote,
      timeDeltaMs: calculatedDeltaMs,
      isStagnant
    },
    accuracy: {
      status: accStatus,
      score: accScore,
      detail: accDetail,
      note: accNote,
      currentAccuracyMeters: acc,
      isZeroAccuracy: isZeroAcc
    },
    altitude: {
      status: altStatus,
      score: altScore,
      detail: altDetail,
      note: altNote,
      altitudeMeters: alt
    },
    consistency: {
      status: consStatus,
      score: consScore,
      detail: consDetail,
      note: consNote,
      patternNotes: `Histori: ${gpsFixHistory.length} fix terekam.`,
      isZeroDrift: isZeroDriftDetected,
      averageJitterMeters: avgJitterMeters
    }
  };

  const summaryText = isFake
    ? `Anomali GPS Terdeteksi (${riskLevel}): ${reasons.join(', ')}`
    : riskLevel === 'SUSPICIOUS' || riskLevel === 'WARNING'
    ? `Kualitas GPS ${qualityGrade} (${riskLevel}): ${reasons.length > 0 ? reasons.join(', ') : 'Pergerakan / sinyal agak tidak teratur'}`
    : `GPS Valid (${qualityGrade} - Risk Score: ${finalRiskScore}/100)`;

  return {
    isFake,
    reason: isFake ? reasons.join('; ') : (reasons.length > 0 ? `Perhatian: ${reasons.join('; ')}` : 'GPS Valid'),
    confidence,
    overallScore,
    timeDeltaMs: calculatedDeltaMs,
    isTimestampStagnant: isStagnant,
    evaluations,

    riskLevel,
    riskScore: finalRiskScore,
    qualityGrade,
    reasons,
    signals,
    diagnostics: {
      speedKmh: calculatedSpeedKmh,
      distanceMeters,
      elapsedSeconds,
      fixCountInHistory: gpsFixHistory.length,
      summaryText
    },
    capturedAt
  };
}



