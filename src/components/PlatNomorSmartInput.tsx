/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, RotateCcw, Sparkles, Car, Bike } from 'lucide-react';
import { UserActivity } from '../types';
import {
  buildKnownPlatIndex,
  evaluatePlatNomorInput,
  getRecommendedHistoryPlats,
  isStandardPlatNomor,
  isValidIndonesianPlatNomor,
  KnownPlatRecord,
  NormalizedVehicleType,
  normalizeVehicleType,
  sanitizePlatNomor
} from '../lib/platNomorUtils';

export interface PlatNomorSmartInputProps {
  id: string;
  value: string;
  onChange: (nextVal: string) => void;
  activities?: UserActivity[];
  currentUserEmail?: string;
  /** Jenis kendaraan yang sedang dipilih di form (misal 'Mobil', 'Sepeda Motor', atau '') */
  selectedVehicleType?: string;
  /** Label konteks jenis kendaraan bila bukan dari dropdown langsung (misal 'BBM Pickup (Mobil)') */
  expectedVehicleLabel?: string;
  /** Callback opsional untuk menyelaraskan pilihan Jenis Kendaraan di form (misal pada Laporan Kegiatan Harian) */
  onSelectVehicleType?: (vehicleType: 'Mobil' | 'Sepeda Motor') => void;
  disabled?: boolean;
  required?: boolean;
  label?: string;
  requiredMarkClassName?: string;
  showRequirementBadge?: boolean;
  requirementBadgeText?: string;
  placeholder?: string;
  showFormatHint?: boolean;
  shortFormatWarning?: boolean;
  /** Mode validasi: 'standard' (default untuk form lama) atau 'indonesian-flexible' (1-2 huruf + 1-4 angka + 1-3 huruf) */
  validationMode?: 'standard' | 'indonesian-flexible';
  /** Menampilkan pilihan plat nomor dari riwayat Activity (termasuk saat kosong atau baru 1-3 karakter) */
  showHistoryPicker?: boolean;
  /** Label opsional untuk penanda plat dari riwayat pengguna terkait (default: 'Riwayat Anda') */
  userHistoryBadgeText?: string;
  onClearParentError?: () => void;
}

interface AutoFillNoticeState {
  sourceDigits: string;
  filledPlat: string;
  vehicleType: NormalizedVehicleType;
  alternatives: KnownPlatRecord[];
}

const VehicleBadge: React.FC<{ vehicleType: NormalizedVehicleType }> = ({ vehicleType }) => {
  if (!vehicleType) return null;
  const isMobil = vehicleType === 'Mobil';
  return (
    <span
      className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-bold border ${
        isMobil
          ? 'bg-sky-50 text-sky-700 border-sky-200'
          : 'bg-violet-50 text-violet-700 border-violet-200'
      }`}
    >
      {isMobil ? <Car className="w-2.5 h-2.5 shrink-0" /> : <Bike className="w-2.5 h-2.5 shrink-0" />}
      <span>{vehicleType}</span>
    </span>
  );
};

export const PlatNomorSmartInput: React.FC<PlatNomorSmartInputProps> = ({
  id,
  value,
  onChange,
  activities = [],
  currentUserEmail,
  selectedVehicleType = '',
  expectedVehicleLabel,
  onSelectVehicleType,
  disabled = false,
  required = false,
  label = 'PLAT NOMOR KENDARAAN',
  requiredMarkClassName = 'text-red-500',
  showRequirementBadge = true,
  requirementBadgeText,
  placeholder,
  showFormatHint = true,
  shortFormatWarning = false,
  validationMode = 'standard',
  showHistoryPicker = false,
  userHistoryBadgeText = 'Riwayat Anda',
  onClearParentError
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dismissedDigitsRef = useRef<Set<string>>(new Set());
  const prevVehicleTypeRef = useRef<string>(selectedVehicleType);

  const [autoFillNotice, setAutoFillNotice] = useState<AutoFillNoticeState | null>(null);

  const isFlexibleMode = validationMode === 'indonesian-flexible';
  const normalizedSelectedVehicle = normalizeVehicleType(selectedVehicleType);
  const displayExpectedVehicle = expectedVehicleLabel || normalizedSelectedVehicle;
  const safeValue = typeof value === 'string' ? value : String(value ?? '');

  const knownPlats = useMemo(() => {
    try {
      const safeActivities = Array.isArray(activities) ? activities : [];
      return buildKnownPlatIndex(safeActivities, currentUserEmail, isFlexibleMode);
    } catch (err) {
      console.warn('[PlatNomorSmartInput] Failed to build known plat index:', err);
      return [] as KnownPlatRecord[];
    }
  }, [activities, currentUserEmail, isFlexibleMode]);

  const cleanedValue = sanitizePlatNomor(safeValue);

  // Reset daftar angka yang pernah dibatalkan ketika jenis kendaraan berubah
  useEffect(() => {
    if (prevVehicleTypeRef.current !== selectedVehicleType) {
      prevVehicleTypeRef.current = selectedVehicleType;
      dismissedDigitsRef.current.clear();
      setAutoFillNotice(null);
    }
  }, [selectedVehicleType]);

  // Bersihkan notifikasi auto-fill jika nilai berubah dari luar (misal form di-reset atau item lain diedit)
  useEffect(() => {
    if (autoFillNotice && cleanedValue !== autoFillNotice.filledPlat) {
      setAutoFillNotice(null);
    }
  }, [cleanedValue, autoFillNotice]);

  const matchResult = useMemo(() => {
    try {
      return evaluatePlatNomorInput(cleanedValue, knownPlats, selectedVehicleType);
    } catch (err) {
      console.warn('[PlatNomorSmartInput] Failed to evaluate plat input:', err);
      return {
        autoFillMatch: null,
        exactMatches: [],
        nearMatches: [],
        vehicleMismatchRecord: null,
        crossVehicleDigitMatches: [],
        exactMatchedRecord: null,
        isDigitsOnlyInput: false
      };
    }
  }, [cleanedValue, knownPlats, selectedVehicleType]);

  const isCurrentFormatValid = isFlexibleMode
    ? isValidIndonesianPlatNomor(cleanedValue)
    : isStandardPlatNomor(cleanedValue);
  const isFormatInvalid = cleanedValue.length > 0 && !isCurrentFormatValid;
  const isFormatValid = cleanedValue.length > 0 && isCurrentFormatValid;
  const isDigitsOnlyValue = cleanedValue.length > 0 && /^\d+$/.test(cleanedValue);
  const hasVehicleMismatch = Boolean(matchResult.vehicleMismatchRecord);

  const quickHistoryPlats = useMemo(() => {
    if (!showHistoryPicker || knownPlats.length === 0) return [] as KnownPlatRecord[];
    try {
      return getRecommendedHistoryPlats(knownPlats, selectedVehicleType, cleanedValue, 6);
    } catch {
      return [] as KnownPlatRecord[];
    }
  }, [showHistoryPicker, knownPlats, selectedVehicleType, cleanedValue]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawVal = e?.target?.value ?? '';
    const nextCleaned = sanitizePlatNomor(rawVal);
    const isTypingForward = nextCleaned.length > cleanedValue.length;

    if (onClearParentError) onClearParentError();

    // Auto-fill hanya aktif saat user mengetik maju berupa angka >= 4 digit dan belum pernah dibatalkan untuk angka tsb
    if (
      isTypingForward &&
      /^\d{4,}$/.test(nextCleaned) &&
      !dismissedDigitsRef.current.has(nextCleaned) &&
      knownPlats.length > 0
    ) {
      try {
        const nextEval = evaluatePlatNomorInput(nextCleaned, knownPlats, selectedVehicleType);
        if (nextEval.autoFillMatch) {
          const matched = nextEval.autoFillMatch;
          const alternatives = (nextEval.exactMatches || []).filter((r) => r.plat !== matched.plat);
          onChange(matched.plat);
          setAutoFillNotice({
            sourceDigits: nextCleaned,
            filledPlat: matched.plat,
            vehicleType: matched.vehicleType,
            alternatives
          });
          return;
        }
      } catch (err) {
        console.warn('[PlatNomorSmartInput] Auto-fill evaluation error:', err);
      }
    }

    setAutoFillNotice(null);
    onChange(nextCleaned);
  };

  const handleCancelAutoFill = () => {
    if (!autoFillNotice) return;
    dismissedDigitsRef.current.add(autoFillNotice.sourceDigits);
    const restoreDigits = autoFillNotice.sourceDigits;
    setAutoFillNotice(null);
    onChange(restoreDigits);
    if (onClearParentError) onClearParentError();
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  };

  const handleApplySuggestion = (rec: KnownPlatRecord, alsoSyncVehicleType: boolean) => {
    setAutoFillNotice(null);
    onChange(rec.plat);
    if (alsoSyncVehicleType && onSelectVehicleType && rec.vehicleType) {
      onSelectVehicleType(rec.vehicleType);
    }
    if (onClearParentError) onClearParentError();
  };

  const resolvedPlaceholder =
    placeholder || 'Contoh: B1234XYZ atau ketik 4 angka (mis. 1234)';

  const badgeText =
    requirementBadgeText ?? (required ? 'Wajib diisi' : 'Opsional');

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={id}
          className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider"
        >
          {label} {required && <span className={requiredMarkClassName}>*</span>}
        </label>
        {showRequirementBadge && (
          <span
            className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
              required
                ? 'bg-amber-50 text-amber-700 border border-amber-200'
                : 'bg-slate-100 text-slate-500 border border-slate-200'
            }`}
          >
            {badgeText}
          </span>
        )}
      </div>

      <input
        ref={inputRef}
        id={id}
        type="text"
        value={safeValue}
        onChange={handleInputChange}
        onBeforeInput={(e: React.FormEvent<HTMLInputElement>) => {
          try {
            const nativeEvent = e?.nativeEvent as InputEvent | undefined;
            if (typeof nativeEvent?.data === 'string' && /[^a-zA-Z0-9]/.test(nativeEvent.data)) {
              e.preventDefault();
            }
          } catch {
            // Ignore non-standard mobile IME event shapes
          }
        }}
        disabled={disabled}
        required={required}
        pattern={
          isFlexibleMode
            ? required
              ? '[A-Z]{1,2}[0-9]{1,4}[A-Z]{1,3}'
              : '([A-Z]{1,2}[0-9]{1,4}[A-Z]{1,3})?'
            : required
              ? '[A-Z0-9]+'
              : '[A-Z0-9]*'
        }
        title={
          isFlexibleMode
            ? 'Format plat Indonesia: 1-2 huruf depan + 1-4 angka + 1-3 huruf belakang tanpa spasi (contoh: B1234XYZ, B123XY, AB1234CD)'
            : 'Format baku: ANNNNAA atau ANNNNAAA (A = huruf, N = angka) tanpa spasi atau simbol'
        }
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        placeholder={resolvedPlaceholder}
        className={`w-full px-3 py-2 border rounded-xl text-xs font-mono font-bold uppercase tracking-wider focus:outline-none transition-all ${
          disabled
            ? 'bg-slate-100/70 border-slate-200 text-slate-400 cursor-not-allowed'
            : hasVehicleMismatch
              ? 'bg-rose-50/40 border-rose-400 text-slate-800 focus:ring-1 focus:ring-rose-500/40'
              : isFormatInvalid
                ? 'bg-amber-50/40 border-amber-400 text-slate-800 focus:ring-1 focus:ring-amber-500/40'
                : isFormatValid
                  ? 'bg-white border-emerald-400 text-slate-800 focus:ring-1 focus:ring-emerald-500/40'
                  : 'bg-white border-slate-200 text-slate-800 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30'
        }`}
      />

      {showFormatHint && (
        <p className="text-[10px] text-slate-400 font-medium">
          Format baku: <strong className="text-slate-600 font-mono">ANNNNAA</strong> / <strong className="text-slate-600 font-mono">ANNNNAAA</strong> tanpa spasi. Bisa ketik <strong className="text-slate-600">4 angka</strong> (mis. <span className="font-mono font-semibold text-slate-500">9038</span>) untuk pengisian otomatis dari riwayat aktivitas.
        </p>
      )}

      {/* 1. Notifikasi Pengisian Otomatis (dengan tombol Batal agar user tidak pernah terkunci) */}
      {!disabled && autoFillNotice && (
        <div className="mt-1.5 text-[10px] bg-indigo-50/90 border border-indigo-200 text-indigo-900 rounded-lg px-2.5 py-2 space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-1.5 min-w-0">
              <Sparkles className="w-3.5 h-3.5 text-indigo-600 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <span>
                  Diisi otomatis dari angka <strong className="font-mono">{autoFillNotice.sourceDigits}</strong> →{' '}
                  <strong className="font-mono">{autoFillNotice.filledPlat}</strong>
                </span>
                {autoFillNotice.vehicleType && (
                  <span className="ml-1.5 inline-block align-middle">
                    <VehicleBadge vehicleType={autoFillNotice.vehicleType} />
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={handleCancelAutoFill}
              className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-indigo-200 text-indigo-700 hover:bg-indigo-100 font-bold text-[10px] transition-colors cursor-pointer"
            >
              <RotateCcw className="w-2.5 h-2.5" />
              <span>Batal</span>
            </button>
          </div>

          {autoFillNotice.alternatives.length > 0 && (
            <div className="pt-1 border-t border-indigo-200/70">
              <span className="text-[9px] font-semibold text-indigo-700 block mb-1">
                Kandidat lain dengan angka yang sama:
              </span>
              <div className="flex flex-wrap gap-1.5">
                {autoFillNotice.alternatives.map((alt) => (
                  <button
                    key={alt.plat}
                    type="button"
                    onClick={() => handleApplySuggestion(alt, false)}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-white border border-indigo-200 hover:border-indigo-400 hover:bg-indigo-50 text-slate-800 font-mono font-bold text-[10px] transition-colors cursor-pointer"
                  >
                    <span>{alt.plat}</span>
                    <VehicleBadge vehicleType={alt.vehicleType} />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 2. Peringatan Ketidaksesuaian Jenis Kendaraan (untuk plat lengkap yang tercatat di jenis kendaraan berbeda) */}
      {!disabled && matchResult.vehicleMismatchRecord && (
        <div className="mt-1.5 text-[10px] font-semibold text-rose-800 bg-rose-50/90 border border-rose-300 rounded-lg px-2.5 py-2 space-y-1.5">
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
            <div className="leading-relaxed">
              <strong>Jenis Kendaraan Tidak Sesuai:</strong> Plat{' '}
              <strong className="font-mono">{matchResult.vehicleMismatchRecord.plat}</strong> di riwayat aktivitas tercatat sebagai{' '}
              <strong>{matchResult.vehicleMismatchRecord.vehicleType}</strong>, sedangkan pilihan saat ini{' '}
              <strong>{displayExpectedVehicle}</strong>.
            </div>
          </div>
          {onSelectVehicleType && matchResult.vehicleMismatchRecord.vehicleType && (
            <div className="pl-5">
              <button
                type="button"
                onClick={() => onSelectVehicleType(matchResult.vehicleMismatchRecord!.vehicleType as 'Mobil' | 'Sepeda Motor')}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-rose-300 text-rose-700 hover:bg-rose-100 font-bold text-[10px] transition-colors cursor-pointer"
              >
                <span>Ubah Jenis Kendaraan ke {matchResult.vehicleMismatchRecord.vehicleType}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* 3. Peringatan Angka Ditemukan di Jenis Kendaraan Berbeda (tidak auto-fill agar tidak salah kendaraan) */}
      {!disabled && matchResult.crossVehicleDigitMatches.length > 0 && (
        <div className="mt-1.5 text-[10px] bg-amber-50/95 border border-amber-300 text-amber-900 rounded-lg px-2.5 py-2 space-y-1.5">
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
            <div className="leading-relaxed font-semibold">
              Nomor <strong className="font-mono">{cleanedValue}</strong> tidak ditemukan pada riwayat{' '}
              <strong>{displayExpectedVehicle}</strong>, namun ditemukan pada jenis kendaraan berbeda:
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5 pl-5">
            {matchResult.crossVehicleDigitMatches.map((rec) => (
              <button
                key={rec.plat}
                type="button"
                onClick={() => handleApplySuggestion(rec, Boolean(onSelectVehicleType))}
                className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-white border border-amber-300 hover:border-amber-500 hover:bg-amber-50 text-slate-800 text-[10px] font-bold transition-colors cursor-pointer"
              >
                <span className="font-mono">{rec.plat}</span>
                <VehicleBadge vehicleType={rec.vehicleType} />
                {onSelectVehicleType && rec.vehicleType && (
                  <span className="text-[9px] font-semibold text-amber-700">
                    (Pakai &amp; ubah jenis)
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 4. Daftar Pilihan saat beberapa plat nomor cocok persis dengan angka yang diketik */}
      {!disabled && !autoFillNotice && matchResult.exactMatches.length > 0 && (
        <div className="mt-1.5 text-[10px] bg-sky-50/90 border border-sky-200 text-sky-900 rounded-lg px-2.5 py-2 space-y-1.5">
          <div className="flex items-start gap-1.5 font-semibold">
            <Sparkles className="w-3.5 h-3.5 text-sky-600 shrink-0 mt-0.5" />
            <span>
              Ditemukan {matchResult.exactMatches.length} plat nomor dengan angka{' '}
              <strong className="font-mono">{cleanedValue}</strong>. Pilih yang sesuai:
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5 pl-5">
            {matchResult.exactMatches.map((rec) => (
              <button
                key={rec.plat}
                type="button"
                onClick={() => handleApplySuggestion(rec, false)}
                className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-white border border-sky-200 hover:border-sky-400 hover:bg-sky-50 text-slate-800 text-[10px] font-bold transition-colors cursor-pointer"
              >
                <span className="font-mono">{rec.plat}</span>
                <VehicleBadge vehicleType={rec.vehicleType} />
                {rec.userCount > 0 && (
                  <span className="text-[9px] font-semibold text-emerald-700">{userHistoryBadgeText}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 5. Notifikasi Plat Nomor Mendekati Input */}
      {!disabled && !autoFillNotice && matchResult.nearMatches.length > 0 && (
        <div className="mt-1.5 text-[10px] bg-sky-50/85 border border-sky-200 text-sky-900 rounded-lg px-2.5 py-2 space-y-1.5">
          <div className="flex items-start gap-1.5 font-semibold">
            <Sparkles className="w-3.5 h-3.5 text-sky-600 shrink-0 mt-0.5" />
            <span>
              Plat nomor di riwayat yang mendekati <strong className="font-mono">{cleanedValue}</strong> (klik untuk mengisi):
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5 pl-5">
            {matchResult.nearMatches.map((rec) => {
              const isDifferentVehicle =
                Boolean(normalizedSelectedVehicle) &&
                Boolean(rec.vehicleType) &&
                rec.vehicleType !== normalizedSelectedVehicle;

              return (
                <button
                  key={rec.plat}
                  type="button"
                  onClick={() => handleApplySuggestion(rec, Boolean(isDifferentVehicle && onSelectVehicleType))}
                  className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-white border text-slate-800 text-[10px] font-bold transition-colors cursor-pointer ${
                    isDifferentVehicle
                      ? 'border-amber-300 hover:border-amber-500 hover:bg-amber-50'
                      : 'border-sky-200 hover:border-sky-400 hover:bg-sky-50'
                  }`}
                >
                  <span className="font-mono">{rec.plat}</span>
                  <VehicleBadge vehicleType={rec.vehicleType} />
                  {rec.userCount > 0 && (
                    <span className="text-[9px] font-semibold text-emerald-700">{userHistoryBadgeText}</span>
                  )}
                  {isDifferentVehicle && onSelectVehicleType && (
                    <span className="text-[9px] font-semibold text-amber-700">(Beda jenis)</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 5b. Pilihan Cepat dari Daftar Riwayat Activity (khusus mode showHistoryPicker) */}
      {!disabled &&
        showHistoryPicker &&
        !autoFillNotice &&
        !matchResult.exactMatchedRecord &&
        matchResult.exactMatches.length === 0 &&
        matchResult.nearMatches.length === 0 &&
        matchResult.crossVehicleDigitMatches.length === 0 &&
        quickHistoryPlats.length > 0 && (
          <div className="mt-1.5 text-[10px] bg-slate-50 border border-slate-200 text-slate-700 rounded-lg px-2.5 py-2 space-y-1.5">
            <div className="flex items-start gap-1.5 font-semibold text-slate-600">
              <Sparkles className="w-3.5 h-3.5 text-indigo-500 shrink-0 mt-0.5" />
              <span>
                {cleanedValue
                  ? `Pilihan dari riwayat Activity yang cocok dengan "${cleanedValue}" (klik untuk mengisi):`
                  : 'Pilihan plat nomor dari riwayat Activity (klik untuk mengisi):'}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5 pl-5">
              {quickHistoryPlats.map((rec) => (
                <button
                  key={rec.plat}
                  type="button"
                  onClick={() => handleApplySuggestion(rec, false)}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-white border border-slate-200 hover:border-indigo-400 hover:bg-indigo-50/70 text-slate-800 text-[10px] font-bold transition-colors cursor-pointer"
                >
                  <span className="font-mono">{rec.plat}</span>
                  <VehicleBadge vehicleType={rec.vehicleType} />
                  {rec.userCount > 0 && (
                    <span className="text-[9px] font-semibold text-emerald-700">{userHistoryBadgeText}</span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

      {/* 6. Peringatan / Konfirmasi Format Plat Nomor */}
      {isFormatInvalid && (
        <div
          className={`mt-1.5 text-[10px] font-semibold rounded-lg px-2.5 py-1.5 flex items-start gap-1.5 border ${
            isFlexibleMode
              ? 'text-rose-800 bg-rose-50/90 border-rose-300'
              : 'text-amber-800 bg-amber-50/90 border-amber-300'
          }`}
        >
          <AlertTriangle
            className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${isFlexibleMode ? 'text-rose-600' : 'text-amber-600'}`}
          />
          {isFlexibleMode ? (
            isDigitsOnlyValue ? (
              <span>
                <strong>Tidak boleh hanya angka:</strong> Lengkapi plat nomor sesuai format plat Indonesia (1–2 huruf depan + 1–4 angka + 1–3 huruf belakang, contoh:{' '}
                <span className="font-mono font-bold">B1234XYZ</span> / <span className="font-mono font-bold">AB123CD</span>) atau pilih dari daftar riwayat.
              </span>
            ) : (
              <span>
                <strong>Format plat nomor belum valid:</strong> Wajib menggunakan format plat Indonesia (1–2 huruf depan + 1–4 angka + 1–3 huruf belakang tanpa spasi, contoh:{' '}
                <span className="font-mono font-bold">B1234XYZ</span>, <span className="font-mono font-bold">B123XY</span>, atau{' '}
                <span className="font-mono font-bold">AB1234CD</span>).
              </span>
            )
          ) : shortFormatWarning ? (
            <span>
              <strong>Peringatan:</strong> Format plat nomor belum sesuai format baku. Mohon sesuaikan dengan format baku.
            </span>
          ) : (
            <span>
              <strong>Peringatan:</strong> Format plat nomor belum sesuai format baku{' '}
              <strong className="font-mono">ANNNNAA</strong> atau <strong className="font-mono">ANNNNAAA</strong>{' '}
              (A = huruf, N = angka, contoh: <span className="font-mono font-bold">B1234XY</span> atau{' '}
              <span className="font-mono font-bold">B1234XYZ</span>). Mohon sesuaikan dengan format baku.
            </span>
          )}
        </div>
      )}

      {isFormatValid && !hasVehicleMismatch && (
        <div className="mt-1 text-[10px] font-semibold text-emerald-700 bg-emerald-50/80 border border-emerald-200/70 rounded-lg px-2.5 py-1 flex items-center flex-wrap gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          <span>
            {isFlexibleMode
              ? 'Format plat nomor Indonesia sudah sesuai.'
              : 'Format plat nomor sudah sesuai format baku.'}
          </span>
          {matchResult.exactMatchedRecord?.vehicleType && (
            <span className="inline-flex items-center gap-1 text-slate-600 font-medium">
              <span>• Tercatat:</span>
              <VehicleBadge vehicleType={matchResult.exactMatchedRecord.vehicleType} />
            </span>
          )}
        </div>
      )}
    </div>
  );
};
