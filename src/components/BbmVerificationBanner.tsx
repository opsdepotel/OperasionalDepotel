import React from 'react';
import { CheckCircle2, AlertTriangle, Loader2, ShieldCheck } from 'lucide-react';
import {
  BbmVehicleType,
  BbmVerificationEvaluation,
  ExtractedBbmReceiptData,
} from '../lib/bbmReceiptVerificationLogic';

interface BbmVerificationBannerProps {
  isChecking: boolean;
  evaluation: BbmVerificationEvaluation | null;
  extracted: ExtractedBbmReceiptData | null;
  vehicleType: BbmVehicleType;
  isGenset?: boolean;
  isMbpUser?: boolean;
  skippedReason?: string | null;
}

const formatRupiahCompact = (amount: number | null): string => {
  if (amount === null || !Number.isFinite(amount)) return 'Tidak terbaca';
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(amount);
};

export const BbmVerificationBanner: React.FC<BbmVerificationBannerProps> = ({
  isChecking,
  evaluation,
  extracted,
  vehicleType,
  isGenset,
  isMbpUser,
  skippedReason,
}) => {
  if (isChecking) {
    return (
      <div className="bg-indigo-50/70 border border-indigo-200/80 rounded-xl p-2.5 text-[11px] text-indigo-800 flex items-center gap-2 animate-fade-in">
        <Loader2 className="w-3.5 h-3.5 text-indigo-600 animate-spin shrink-0" />
        <div className="min-w-0">
          <p className="font-bold leading-tight">Memeriksa kesesuaian nota BBM...</p>
          <p className="text-[10px] text-indigo-600/90 mt-0.5">
            Mencocokkan nominal, tanggal{isMbpUser ? ', jenis BBM (Genset/Kendaraan)' : ''}{isGenset ? '' : vehicleType === 'Sepeda Motor' ? '' : ', dan plat nomor'}. Anda tetap dapat langsung menyimpan laporan.
          </p>
        </div>
      </div>
    );
  }

  if (evaluation) {
    if (evaluation.isVerified) {
      return (
        <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl p-2.5 text-[11px] text-emerald-800 space-y-1 animate-fade-in">
          <div className="flex items-center gap-1.5 font-bold">
            <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>Nota BBM Sesuai (Verified)</span>
          </div>
          {extracted && (
            <div className="text-[10px] text-emerald-700/90 flex flex-wrap gap-x-2.5 gap-y-0.5 pl-5">
              <span>Nominal: <strong>{formatRupiahCompact(extracted.nominalNota)}</strong></span>
              <span>Tanggal: <strong>{extracted.tanggalNota || '-'}</strong></span>
              {extracted.jenisBbm && (
                <span>BBM: <strong>{extracted.jenisBbm}</strong></span>
              )}
              {extracted.platNomorNota && (
                <span>Plat: <strong className="font-mono">{extracted.platNomorNota}</strong></span>
              )}
            </div>
          )}
          {evaluation.platSkipReason && (
            <p className="text-[9.5px] text-emerald-700/80 pl-5">
              Catatan: {evaluation.platSkipReason}.
            </p>
          )}
        </div>
      );
    }

    return (
      <div className="bg-amber-50/90 border border-amber-200 rounded-xl p-2.5 text-[11px] text-amber-900 space-y-1 animate-fade-in">
        <div className="flex items-start gap-1.5 font-bold">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <span>Hasil Pemeriksaan Nota: {evaluation.bbmVerified}</span>
          </div>
        </div>
        {extracted && extracted.isReceiptReadable && (
          <div className="text-[10px] text-amber-800/90 flex flex-wrap gap-x-2.5 gap-y-0.5 pl-5">
            <span>Nota terbaca — Nominal: <strong>{formatRupiahCompact(extracted.nominalNota)}</strong></span>
            <span>Tanggal: <strong>{extracted.tanggalNota || 'Tidak terbaca'}</strong></span>
            {extracted.jenisBbm && (
              <span>BBM: <strong>{extracted.jenisBbm}</strong></span>
            )}
            {extracted.platNomorNota && (
              <span>Plat: <strong className="font-mono">{extracted.platNomorNota}</strong></span>
            )}
          </div>
        )}
        <p className="text-[10px] text-amber-800/85 pl-5 leading-snug">
          Periksa kembali input Anda jika ada salah ketik. Laporan tetap dapat disimpan meskipun hasil tidak sesuai.
        </p>
      </div>
    );
  }

  if (skippedReason) {
    return (
      <div className="bg-slate-50 border border-slate-200/80 rounded-xl px-2.5 py-2 text-[10px] text-slate-600 flex items-center gap-1.5">
        <CheckCircle2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        <span>Pemeriksaan otomatis nota dilewati ({skippedReason}). Anda tetap dapat menyimpan laporan.</span>
      </div>
    );
  }

  return null;
};
