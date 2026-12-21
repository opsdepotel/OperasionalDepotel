/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BudgetRequest,
  ItemReviewHistory,
  RequestStatus,
  UsageReportItem,
  UserProfile
} from '../types';
import {
  formatOverrideExpiryLabel,
  getAllUserMurniOverrideSummaries,
  getOverrideTargetCandidates,
  OverrideTargetCandidate
} from '../lib/uidMonitoringUtils';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
  User,
  X,
  Ban,
  History
} from 'lucide-react';

interface AdminTransferOverrideModalProps {
  isOpen: boolean;
  onClose: () => void;
  profiles: UserProfile[];
  requests: BudgetRequest[];
  usageItems: UsageReportItem[];
  histories: ItemReviewHistory[];
  onGrantOverride: (targetReq: BudgetRequest, reason: string, expiresAtMs: number | null) => Promise<void>;
  onRevokeOverride: (targetReq: BudgetRequest, reason: string) => Promise<void>;
}

type ExpiryMode = 'NONE' | '6H' | '12H' | '24H' | '48H' | 'CUSTOM';

const formatIDR = (num: number | undefined): string =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(num || 0);

const getStatusLabel = (status: RequestStatus): string => {
  switch (status) {
    case RequestStatus.PENDING_APPROVAL:
      return 'Menunggu Approval Manager';
    case RequestStatus.PARTIALLY_APPROVED:
      return 'Disetujui Sebagian';
    case RequestStatus.APPROVED:
      return 'Disetujui Manager';
    case RequestStatus.PENDING_PENGAJUAN_TRANSFER:
      return 'Siap Ditransfer Finance';
    case RequestStatus.PENDING_TALANGAN_TRANSFER:
      return 'Talangan Siap Ditransfer';
    default:
      return String(status).replace(/_/g, ' ');
  }
};

export const AdminTransferOverrideModal: React.FC<AdminTransferOverrideModalProps> = ({
  isOpen,
  onClose,
  profiles,
  requests,
  usageItems,
  histories,
  onGrantOverride,
  onRevokeOverride
}) => {
  const [activeTab, setActiveTab] = useState<'NEW' | 'HISTORY'>('NEW');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedUid, setSelectedUid] = useState<string>('');
  const [reason, setReason] = useState('');
  const [expiryMode, setExpiryMode] = useState<ExpiryMode>('NONE');
  const [customDateTime, setCustomDateTime] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Inline revoke confirmation state (no window.confirm)
  const [revokingUid, setRevokingUid] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [isRevoking, setIsRevoking] = useState(false);

  const candidates = useMemo(
    () => getOverrideTargetCandidates(profiles, requests, usageItems, histories),
    [profiles, requests, usageItems, histories]
  );

  const summaries = useMemo(
    () => getAllUserMurniOverrideSummaries(profiles, requests, usageItems, histories),
    [profiles, requests, usageItems, histories]
  );

  const activeCount = useMemo(
    () => summaries.filter(s => s.overrideInfo.status === 'ACTIVE').length,
    [summaries]
  );

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(c => {
      const nama = (c.requesterProfile.nama || '').toLowerCase();
      const email = (c.requesterProfile.email || '').toLowerCase();
      const uid = (c.request.id || '').toLowerCase();
      const site = (c.request.siteId || '').toLowerCase();
      const ket = (c.request.keterangan || '').toLowerCase();
      return nama.includes(q) || email.includes(q) || uid.includes(q) || site.includes(q) || ket.includes(q);
    });
  }, [candidates, searchQuery]);

  const filteredSummaries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return summaries;
    return summaries.filter(s => {
      const nama = (s.requesterProfile?.nama || '').toLowerCase();
      const email = (s.request?.userEmail || '').toLowerCase();
      const uid = (s.requestUid || '').toLowerCase();
      const rsn = (s.overrideInfo.reason || '').toLowerCase();
      return nama.includes(q) || email.includes(q) || uid.includes(q) || rsn.includes(q);
    });
  }, [summaries, searchQuery]);

  const selectedCandidate: OverrideTargetCandidate | null = useMemo(() => {
    if (!selectedUid) return null;
    const upper = selectedUid.trim().toUpperCase();
    return candidates.find(c => c.request.id.trim().toUpperCase() === upper) || null;
  }, [candidates, selectedUid]);

  if (!isOpen) return null;

  const computeExpiresAtMs = (): { ok: boolean; value: number | null; error?: string } => {
    if (expiryMode === 'NONE') return { ok: true, value: null };
    const now = Date.now();
    if (expiryMode === '6H') return { ok: true, value: now + 6 * 60 * 60 * 1000 };
    if (expiryMode === '12H') return { ok: true, value: now + 12 * 60 * 60 * 1000 };
    if (expiryMode === '24H') return { ok: true, value: now + 24 * 60 * 60 * 1000 };
    if (expiryMode === '48H') return { ok: true, value: now + 48 * 60 * 60 * 1000 };
    if (expiryMode === 'CUSTOM') {
      if (!customDateTime) {
        return { ok: false, value: null, error: 'Silakan pilih tanggal & jam batas waktu terlebih dahulu.' };
      }
      const parsed = new Date(customDateTime).getTime();
      if (!Number.isFinite(parsed) || parsed <= now + 60_000) {
        return { ok: false, value: null, error: 'Batas waktu harus minimal 1 menit di masa mendatang.' };
      }
      return { ok: true, value: parsed };
    }
    return { ok: true, value: null };
  };

  const previewExpiryText = (() => {
    if (expiryMode === 'NONE') return 'Tanpa batas waktu (hangus otomatis setelah UID ditransfer 1x atau dicabut)';
    const res = computeExpiresAtMs();
    if (!res.ok || !res.value) return res.error || 'Pilih batas waktu';
    return `Otomatis kedaluwarsa pada ${formatOverrideExpiryLabel(res.value)}`;
  })();

  const handleGrantSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!selectedCandidate) {
      setErrorMsg('Pilih satu UID pengajuan User Murni yang akan dibuka blokirnya.');
      return;
    }

    const cleanReason = reason.trim();
    if (cleanReason.length < 5) {
      setErrorMsg('Alasan pengecualian wajib diisi (minimal 5 karakter).');
      return;
    }

    const expiryRes = computeExpiresAtMs();
    if (!expiryRes.ok) {
      setErrorMsg(expiryRes.error || 'Batas waktu tidak valid.');
      return;
    }

    setIsSubmitting(true);
    try {
      await onGrantOverride(selectedCandidate.request, cleanReason, expiryRes.value);
      const grantedUid = selectedCandidate.request.id;
      const targetNama = selectedCandidate.requesterProfile.nama || selectedCandidate.requesterProfile.email;
      setSuccessMsg(
        `Pengecualian sekali pakai untuk UID ${grantedUid} (${targetNama}) berhasil diaktifkan${
          expiryRes.value ? ` hingga ${formatOverrideExpiryLabel(expiryRes.value)}` : ''
        }.`
      );
      setSelectedUid('');
      setReason('');
      setExpiryMode('NONE');
      setCustomDateTime('');
      setActiveTab('HISTORY');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mengaktifkan pengecualian sekali pakai.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmRevoke = async (req: BudgetRequest) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsRevoking(true);
    try {
      await onRevokeOverride(req, revokeReason.trim() || 'Pengecualian dicabut oleh Administrator.');
      setSuccessMsg(`Pengecualian untuk UID ${req.id} berhasil dicabut.`);
      setRevokingUid(null);
      setRevokeReason('');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mencabut pengecualian.');
    } finally {
      setIsRevoking(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting && !isRevoking) onClose();
      }}
    >
      <div className="bg-white rounded-3xl max-w-3xl w-full max-h-[92vh] my-auto flex flex-col shadow-2xl border border-slate-200 overflow-hidden">
        {/* Header */}
        <div className="bg-gradient-to-r from-violet-900 via-indigo-900 to-slate-900 text-white p-5 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-white/15 border border-white/25 flex items-center justify-center shrink-0">
              <KeyRound className="w-5 h-5 text-amber-300" />
            </div>
            <div>
              <h3 className="text-base font-display font-bold text-white leading-tight">
                Pengecualian Transfer Sekali Pakai
              </h3>
              <p className="text-[11px] text-indigo-200 mt-0.5">
                Khusus Administrator — Buka blokir sementara aturan User Murni untuk 1 UID pengajuan tertentu.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting || isRevoking}
            className="w-9 h-9 rounded-xl bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 shrink-0"
            aria-label="Tutup modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tabs + Search */}
        <div className="px-5 pt-4 pb-3 border-b border-slate-200 bg-slate-50/70 space-y-3 shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setActiveTab('NEW');
                setErrorMsg(null);
              }}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                activeTab === 'NEW'
                  ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-200'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Buka Blokir Baru</span>
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                activeTab === 'NEW' ? 'bg-white/20 text-white' : 'bg-rose-100 text-rose-700'
              }`}>
                {candidates.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveTab('HISTORY');
                setErrorMsg(null);
              }}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                activeTab === 'HISTORY'
                  ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-200'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Aktif &amp; Riwayat</span>
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                activeTab === 'HISTORY' ? 'bg-white/20 text-white' : activeCount > 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
              }`}>
                {activeCount > 0 ? `${activeCount} Aktif` : summaries.length}
              </span>
            </button>
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari nama user, email, UID pengajuan, atau site..."
              className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400"
            />
          </div>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {successMsg && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span>{successMsg}</span>
            </div>
          )}

          {activeTab === 'NEW' ? (
            <div className="space-y-4">
              <div className="p-3 bg-indigo-50/70 border border-indigo-200/80 rounded-xl text-[11px] text-indigo-900 leading-relaxed flex items-start gap-2">
                <ShieldAlert className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                <div>
                  Pengecualian berlaku <strong>sekali pakai untuk 1 UID terpilih</strong> dan tercatat di riwayat audit (<code>ItemReviewHistory</code>). Setelah Finance menyelesaikan transfer UID tersebut, izin otomatis hangus dan tidak menular ke UID lain milik user.
                </div>
              </div>

              {filteredCandidates.length === 0 ? (
                <div className="py-10 text-center space-y-2 border border-dashed border-slate-200 rounded-2xl bg-slate-50/50">
                  <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto" />
                  <p className="text-sm font-bold text-slate-700">
                    Tidak ada UID User Murni yang sedang terblokir
                  </p>
                  <p className="text-xs text-slate-500 max-w-md mx-auto">
                    {searchQuery.trim()
                      ? 'Tidak ada hasil yang cocok dengan pencarian Anda.'
                      : 'Semua antrean pengajuan User Murni saat ini bebas blokir atau sudah memiliki pengecualian aktif.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                    Pilih UID Pengajuan yang Akan Dibuka Blokirnya ({filteredCandidates.length})
                  </div>
                  <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                    {filteredCandidates.map((cand) => {
                      const isSelected = selectedCandidate?.request.id === cand.request.id;
                      const req = cand.request;
                      return (
                        <button
                          key={req.id}
                          type="button"
                          onClick={() => {
                            setSelectedUid(req.id);
                            setErrorMsg(null);
                            setSuccessMsg(null);
                          }}
                          className={`w-full text-left p-3.5 rounded-2xl border transition-all cursor-pointer ${
                            isSelected
                              ? 'border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-200'
                              : 'border-slate-200 bg-white hover:border-indigo-300 hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="space-y-1 min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-mono font-bold text-xs text-indigo-800 bg-indigo-100/80 px-2 py-0.5 rounded-md">
                                  {req.id}
                                </span>
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-100 text-slate-700">
                                  {getStatusLabel(req.status)}
                                </span>
                                {cand.latestOverride?.status === 'EXPIRED' && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-100 text-amber-800">
                                    Izin Lama Kedaluwarsa
                                  </span>
                                )}
                                {cand.latestOverride?.status === 'REVOKED' && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-rose-100 text-rose-700">
                                    Izin Lama Dicabut
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                                <User className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                <span className="truncate">{cand.requesterProfile.nama || cand.requesterProfile.email}</span>
                                <span className="text-[10px] font-normal text-slate-500 truncate">
                                  ({cand.requesterProfile.divisi || cand.requesterProfile.email})
                                </span>
                              </div>
                              <p className="text-[11px] text-slate-600 line-clamp-1">
                                {req.siteId} — {req.keterangan}
                              </p>
                            </div>
                            <div className="text-right shrink-0">
                              <div className="text-xs font-bold font-mono text-slate-900">
                                {formatIDR(req.managerActionAmount > 0 ? req.managerActionAmount : req.jumlahPengajuan)}
                              </div>
                              <div className="text-[10px] font-semibold text-rose-600 mt-0.5">
                                {cand.otherUnreportedUids.length} UID belum lapor
                              </div>
                            </div>
                          </div>
                          <div className="mt-2 pt-2 border-t border-slate-200/70 text-[10px] text-rose-700 flex flex-wrap gap-1 items-center">
                            <span className="font-semibold">Penyebab blokir:</span>
                            <span className="font-mono">{cand.otherUnreportedUids.map(u => u.id).join(', ')}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Grant Form */}
              {selectedCandidate && (
                <form onSubmit={handleGrantSubmit} className="p-4 rounded-2xl border border-indigo-200 bg-indigo-50/40 space-y-4">
                  <div className="flex items-center justify-between gap-2 border-b border-indigo-200/70 pb-2.5">
                    <div>
                      <span className="text-[10px] font-bold text-indigo-700 uppercase tracking-wider block">
                        UID Terpilih untuk Pengecualian
                      </span>
                      <span className="text-sm font-bold text-slate-900">
                        {selectedCandidate.request.id} — {selectedCandidate.requesterProfile.nama || selectedCandidate.requesterProfile.email}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedUid('')}
                      className="text-[11px] font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
                    >
                      Ganti
                    </button>
                  </div>

                  {/* Wajib Alasan */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-slate-800 block">
                      Alasan Pengecualian <span className="text-rose-500">*</span>
                    </label>
                    <textarea
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      rows={2}
                      required
                      placeholder="Contoh: Kebutuhan darurat site padam, nota UID sebelumnya sedang dalam perjalanan."
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                    />
                  </div>

                  {/* Opsional Batas Waktu */}
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5 text-indigo-600" />
                      <span>Batas Waktu Berlaku (Opsional)</span>
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      {(
                        [
                          { id: 'NONE', label: 'Tanpa Batas Waktu' },
                          { id: '6H', label: '6 Jam' },
                          { id: '12H', label: '12 Jam' },
                          { id: '24H', label: '24 Jam' },
                          { id: '48H', label: '48 Jam' },
                          { id: 'CUSTOM', label: 'Tanggal & Jam' }
                        ] as { id: ExpiryMode; label: string }[]
                      ).map(opt => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setExpiryMode(opt.id)}
                          className={`px-3 py-1.5 rounded-lg text-[11px] font-bold transition-all cursor-pointer border ${
                            expiryMode === opt.id
                              ? 'bg-indigo-600 text-white border-indigo-600'
                              : 'bg-white text-slate-700 border-slate-200 hover:border-indigo-300'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    {expiryMode === 'CUSTOM' && (
                      <input
                        type="datetime-local"
                        value={customDateTime}
                        onChange={(e) => setCustomDateTime(e.target.value)}
                        className="w-full sm:w-auto px-3 py-2 text-xs bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                      />
                    )}

                    <p className="text-[11px] text-slate-600 italic">
                      {previewExpiryText}
                    </p>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setSelectedUid('')}
                      disabled={isSubmitting}
                      className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                    >
                      Batal
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 shadow-sm flex items-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      {isSubmitting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <KeyRound className="w-4 h-4" />
                      )}
                      <span>{isSubmitting ? 'Menyimpan...' : 'Aktifkan Pengecualian Sekali Pakai'}</span>
                    </button>
                  </div>
                </form>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {filteredSummaries.length === 0 ? (
                <div className="py-10 text-center space-y-2 border border-dashed border-slate-200 rounded-2xl bg-slate-50/50">
                  <History className="w-8 h-8 text-slate-300 mx-auto" />
                  <p className="text-sm font-bold text-slate-700">
                    Belum ada riwayat pengecualian transfer
                  </p>
                  <p className="text-xs text-slate-500">
                    Semua pengecualian sekali pakai yang diberikan Administrator akan tercatat di sini.
                  </p>
                </div>
              ) : (
                filteredSummaries.map((item) => {
                  const info = item.overrideInfo;
                  const statusBadge =
                    info.status === 'ACTIVE'
                      ? { label: 'AKTIF (1x Pakai)', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' }
                      : info.status === 'USED'
                      ? { label: 'TERPAKAI', cls: 'bg-sky-100 text-sky-800 border-sky-200' }
                      : info.status === 'EXPIRED'
                      ? { label: 'KEDALUWARSA', cls: 'bg-amber-100 text-amber-800 border-amber-200' }
                      : { label: 'DICABUT', cls: 'bg-rose-100 text-rose-800 border-rose-200' };

                  const isRevokingThis = revokingUid === item.requestUid;

                  return (
                    <div
                      key={item.requestUid}
                      className="p-4 rounded-2xl border border-slate-200 bg-white space-y-2.5 shadow-2xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono font-bold text-xs text-slate-900 bg-slate-100 px-2 py-0.5 rounded-md">
                              {item.requestUid}
                            </span>
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${statusBadge.cls}`}>
                              {statusBadge.label}
                            </span>
                          </div>
                          <div className="text-xs font-bold text-slate-800">
                            {item.requesterProfile?.nama || item.request?.userEmail || 'User tidak ditemukan'}
                            {item.request && (
                              <span className="font-normal text-slate-500">
                                {' '}· {formatIDR(item.request.managerActionAmount > 0 ? item.request.managerActionAmount : item.request.jumlahPengajuan)}
                              </span>
                            )}
                          </div>
                        </div>

                        {info.status === 'ACTIVE' && item.request && !isRevokingThis && (
                          <button
                            type="button"
                            onClick={() => {
                              setRevokingUid(item.requestUid);
                              setRevokeReason('');
                              setErrorMsg(null);
                            }}
                            className="px-3 py-1.5 rounded-lg text-[11px] font-bold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 flex items-center gap-1 cursor-pointer"
                          >
                            <Ban className="w-3.5 h-3.5" />
                            <span>Cabut Izin</span>
                          </button>
                        )}
                      </div>

                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100 text-[11px] text-slate-700 space-y-1">
                        <div>
                          <span className="font-bold text-slate-500">Alasan:</span> {info.reason || '-'}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10.5px] text-slate-500">
                          <span>Diberikan oleh: <strong className="text-slate-700">{info.grantedByNama}</strong></span>
                          <span>Waktu: <strong className="text-slate-700">{info.grantedAt || '-'}</strong></span>
                          <span>Batas waktu: <strong className={info.expiresAtMs ? 'text-indigo-700' : 'text-slate-700'}>{info.expiresAtLabel}</strong></span>
                        </div>
                        {info.status === 'REVOKED' && (
                          <div className="text-[10.5px] text-rose-700 pt-1 border-t border-slate-200/70">
                            Dicabut oleh <strong>{info.revokedByNama}</strong> ({info.revokedAt || '-'}): {info.revokeReason || '-'}
                          </div>
                        )}
                      </div>

                      {isRevokingThis && item.request && (
                        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 space-y-2">
                          <div className="text-[11px] font-bold text-rose-900">
                            Konfirmasi Pencabutan Izin Pengecualian
                          </div>
                          <input
                            type="text"
                            value={revokeReason}
                            onChange={(e) => setRevokeReason(e.target.value)}
                            placeholder="Alasan pencabutan (opsional)..."
                            className="w-full px-3 py-1.5 text-xs bg-white border border-rose-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-300"
                          />
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setRevokingUid(null)}
                              disabled={isRevoking}
                              className="px-3 py-1.5 rounded-lg text-[11px] font-bold bg-white border border-slate-200 text-slate-600 cursor-pointer disabled:opacity-50"
                            >
                              Batal
                            </button>
                            <button
                              type="button"
                              onClick={() => handleConfirmRevoke(item.request!)}
                              disabled={isRevoking}
                              className="px-3 py-1.5 rounded-lg text-[11px] font-bold bg-rose-600 hover:bg-rose-700 text-white flex items-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              {isRevoking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Ban className="w-3.5 h-3.5" />}
                              <span>Ya, Cabut</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
