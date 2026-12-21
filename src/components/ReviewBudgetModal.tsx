/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { BudgetRequest, RequestStatus, SiteInfo, ItemReviewHistory, ItemStatus, UserProfile, Role, UsageReportItem } from '../types';
import { parseNumericValue } from '../lib/googleApi';
import { checkUserMurniTransferGuard } from '../lib/uidMonitoringUtils';
import { ItemHistoryModal } from './ItemHistoryModal';
import { FormProgressOverlay } from './FormProgressOverlay';
import { Shield, Check, X, AlertCircle, Coins, MessageSquare, MapPin, ExternalLink, History } from 'lucide-react';

interface ReviewBudgetModalProps {
  request: BudgetRequest;
  requesterName?: string;
  profiles?: UserProfile[];
  sites?: SiteInfo[];
  histories?: ItemReviewHistory[];
  allRequests?: BudgetRequest[];
  usageItems?: UsageReportItem[];
  role?: Role;
  onApprove: (approvedAmount: number, comment: string) => Promise<void>;
  onReject: (reason: string) => Promise<void>;
  onClose: () => void;
}

export const ReviewBudgetModal: React.FC<ReviewBudgetModalProps> = ({
  request,
  requesterName,
  profiles = [],
  sites = [],
  histories = [],
  allRequests = [],
  usageItems = [],
  role,
  onApprove,
  onReject,
  onClose
}) => {
  const requesterProfile = profiles.find(p => p.email.toLowerCase() === request.userEmail.toLowerCase());
  const isRequesterManagerOrFinance = requesterProfile?.role === Role.MANAGER || requesterProfile?.role === Role.FINANCE;
  const userMurniApprovalGuard = React.useMemo(
    () => checkUserMurniTransferGuard(requesterProfile, request, allRequests, usageItems, histories),
    [requesterProfile, request, allRequests, usageItems, histories]
  );
  const supervisorTitle = isRequesterManagerOrFinance ? 'Direktur' : 'Manager';
  const reviewerRoleTitle = role === Role.FINANCE ? 'Finance' : role === Role.DIREKTUR ? 'Direktur' : supervisorTitle;
  const displayReviewerRole = reviewerRoleTitle;

  // Manager / Direktur approval info helper for Finance Role
  const managerDirekturHistory = histories.find(h => 
    (h.requestUid === request.id || h.itemUid === request.id) &&
    (
      h.actionType === 'APPROVAL_MANAGER' || 
      h.actionType === 'APPROVAL_DIREKTUR' || 
      h.actionType === 'REVISI_MANAGER' || 
      h.actionType === 'REVISI_DIREKTUR'
    )
  );

  const isDirekturApproval = 
    managerDirekturHistory?.actionType.includes('DIREKTUR') ||
    managerDirekturHistory?.actorRole === Role.DIREKTUR ||
    isRequesterManagerOrFinance;

  const managerDirekturRoleLabel = isDirekturApproval ? 'Direktur' : 'Manager';

  const managerDirekturName = 
    managerDirekturHistory?.actorNama || 
    profiles.find(p => p.email.toLowerCase() === request.managerEmail.toLowerCase())?.nama || 
    request.managerEmail || 
    (isDirekturApproval ? 'Direktur' : 'Manager');

  const managerApprovedAmount = 
    managerDirekturHistory?.nominal || 
    (request.managerActionAmount > 0 ? request.managerActionAmount : request.jumlahPengajuan);

  const managerCommentText = 
    managerDirekturHistory?.catatan || 
    request.managerComment || 
    '';

  const initialNominal = request.adminActionAmount > 0 
    ? request.adminActionAmount 
    : request.managerActionAmount > 0 
      ? request.managerActionAmount 
      : request.jumlahPengajuan;

  const [approvedAmount, setApprovedAmount] = useState(String(initialNominal));
  const [comment, setComment] = useState('');
  const [action, setAction] = useState<'APPROVE' | 'REJECT' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitStep, setSubmitStep] = useState<string>('');
  const [isSuccess, setIsSuccess] = useState<boolean>(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);

  // Parse Site ID and match database for multi-site vertical list
  const parseSiteList = (rawSiteId: string, sitesList: SiteInfo[]) => {
    if (!rawSiteId || !rawSiteId.trim()) return [];

    // 1. Check if regex matches standard site ID format (e.g. BKS123, JKT456)
    const siteIdRegex = /[A-Za-z]{3}\d{3}/g;
    const regexMatches = rawSiteId.match(siteIdRegex) || [];
    const uniqueRegexMatches = Array.from(new Set(regexMatches.map(m => m.trim().toUpperCase())));

    let tokensToProcess: string[] = [];

    if (uniqueRegexMatches.length > 0) {
      tokensToProcess = uniqueRegexMatches;
    } else {
      // 2. Fallback: split by delimiters (comma, semicolon, slash, newline, pipe, plus)
      const splitTokens = rawSiteId
        .split(/[,;\/\n\r|+]+/)
        .map(s => s.trim())
        .filter(Boolean);

      const tokenSet = new Set<string>();
      splitTokens.forEach(t => tokenSet.add(t.toUpperCase()));
      tokensToProcess = Array.from(tokenSet);
    }

    if (tokensToProcess.length === 0) {
      tokensToProcess = [rawSiteId.trim().toUpperCase()];
    }

    return tokensToProcess.map(id => {
      const cleanId = id.toUpperCase();
      const found = sitesList.find(s => 
        s.siteId.toUpperCase().trim() === cleanId || 
        s.siteId.toUpperCase().replaceAll('-', '').trim() === cleanId.replaceAll('-', '')
      );

      if (found) {
        return { 
          id: found.siteId, 
          name: found.siteName, 
          coordinates: found.coordinates || '', 
          isVerified: true 
        };
      }
      if (cleanId === 'DUREN-SAWIT' || cleanId === 'DURENSAWIT') {
        return { 
          id: 'DUREN-SAWIT', 
          name: 'Depot / Pos Utama', 
          coordinates: '', 
          isVerified: true 
        };
      }
      return { 
        id: id, 
        name: null, 
        coordinates: '', 
        isVerified: false 
      };
    });
  };

  const parsedSites = parseSiteList(request.siteId, sites);

  const formatIDR = (num: any) => {
    const val = parseNumericValue(num);
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0
    }).format(val);
  };

  const isTalangan = request.id.startsWith('OPT-') || request.keterangan.startsWith('[DANA TALANGAN]');

  const handleApproveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!comment.trim()) {
      setError(`Catatan / komentar ${reviewerRoleTitle} wajib diisi.`);
      return;
    }

    const amt = isTalangan ? request.jumlahPengajuan : parseNumericValue(approvedAmount);
    if (!isTalangan) {
      if (amt <= 0) {
        setError('Nominal persetujuan harus lebih besar dari Rp 0.');
        return;
      }
      if (amt > request.jumlahPengajuan) {
        setError(`Nominal persetujuan tidak boleh melebihi jumlah pengajuan (${formatIDR(request.jumlahPengajuan)}).`);
        return;
      }
    }

    setIsSubmitting(true);
    setIsSuccess(false);
    setSubmitStep('Menyimpan persetujuan anggaran ke database...');
    try {
      await onApprove(amt, comment.trim());
      setSubmitStep('Persetujuan berhasil disimpan!');
      setIsSuccess(true);
      await new Promise(r => setTimeout(r, 600));
    } catch (err: any) {
      setError(err.message || 'Gagal menyetujui pengajuan.');
      setIsSubmitting(false);
    }
  };

  const handleRejectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!comment.trim()) {
      setError('Alasan penolakan wajib dicantumkan.');
      return;
    }

    setIsSubmitting(true);
    setIsSuccess(false);
    setSubmitStep('Menyimpan permintaan revisi ke database...');
    try {
      await onReject(comment.trim());
      setSubmitStep('Permintaan revisi berhasil dikirim!');
      setIsSuccess(true);
      await new Promise(r => setTimeout(r, 600));
    } catch (err: any) {
      setError(err.message || 'Gagal menolak pengajuan.');
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 max-w-2xl w-full max-h-[90vh] overflow-y-auto animate-in fade-in zoom-in-95 duration-150 space-y-4 my-auto relative overflow-hidden">
        <FormProgressOverlay
          isOpen={isSubmitting}
          title={submitStep.includes('revisi') ? 'Mengirim Revisi Pengajuan' : 'Memproses Persetujuan Anggaran'}
          step={submitStep}
          isSuccess={isSuccess}
        />
      {/* Title */}
      <div className="flex items-center justify-between pb-2 border-b border-slate-100">
        <div>
          <h2 className="font-display font-bold text-slate-800 text-sm">Tinjau Pengajuan Anggaran</h2>
          <p className="text-[10px] text-slate-400">Reviewer: {displayReviewerRole}</p>
        </div>
        <button
          onClick={onClose}
          className="text-xs font-semibold text-slate-400 hover:text-slate-600 px-2 py-1 rounded-lg hover:bg-slate-50"
        >
          Tutup
        </button>
      </div>

      {/* Details Card */}
      <div className="bg-slate-50 rounded-xl p-3.5 space-y-2 text-xs text-slate-600">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <span className="text-[10px] text-slate-400 block font-semibold">UID Pengajuan</span>
            <span className="font-mono font-bold text-slate-800">{request.id}</span>
          </div>
          <div>
            <span className="text-[10px] text-slate-400 block font-semibold">Diajukan Oleh</span>
            <span className="font-semibold text-slate-800">{requesterName || request.userEmail}</span>
          </div>
          <div className="col-span-2">
            <span className="text-[10px] text-slate-400 block font-semibold mb-1">
              Lokasi / Site {parsedSites.length > 1 ? `(${parsedSites.length} Multi-Site)` : ''}
            </span>
            {parsedSites.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {parsedSites.map((siteItem, idx) => {
                  const gmapsUrl = siteItem.coordinates
                    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(siteItem.coordinates.trim())}`
                    : '';

                  return (
                    <div 
                      key={idx} 
                      className="flex flex-col gap-1 bg-white px-3 py-2 rounded-xl border border-slate-200 shadow-2xs"
                    >
                      {/* Top Row: Site ID & Site Name */}
                      <div className="flex items-center gap-2">
                        <MapPin className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                        <span className="font-mono font-bold text-indigo-600 text-xs shrink-0">{siteItem.id}</span>
                        {siteItem.name && (
                          <span className="text-xs font-semibold text-slate-700 border-l border-slate-200 pl-2">
                            {siteItem.name}
                          </span>
                        )}
                      </div>

                      {/* Bottom Row: Clickable Coordinates */}
                      {siteItem.coordinates && (
                        <div className="pt-0.5">
                          <a
                            href={gmapsUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[11px] font-mono font-medium text-indigo-600 hover:text-indigo-800 hover:underline transition-colors"
                            title="Buka lokasi koordinat di Google Maps"
                          >
                            <MapPin className="w-3 h-3 text-indigo-500" />
                            <span>{siteItem.coordinates}</span>
                            <ExternalLink className="w-2.5 h-2.5 opacity-70" />
                          </a>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <span className="font-bold text-slate-800">{request.siteId || '-'}</span>
            )}
          </div>
          <div>
            <span className="text-[10px] text-slate-400 block font-semibold">Tanggal Pemakaian</span>
            <span className="font-semibold text-slate-800">{request.tanggalPemakaian}</span>
          </div>
        </div>
        <div className="pt-2 border-t border-slate-200">
          <span className="text-[10px] text-slate-400 block font-semibold">Tujuan / Keterangan</span>
          <p className="text-slate-700 font-medium whitespace-pre-wrap">{request.keterangan}</p>
        </div>
        <div className="pt-2 border-t border-slate-200 flex justify-between items-center bg-white px-3 py-2 rounded-lg border border-slate-150">
          <span className="text-[10px] text-slate-500 font-bold">JUMLAH DIAJUKAN:</span>
          <span className="text-sm font-bold text-slate-800">{formatIDR(request.jumlahPengajuan)}</span>
        </div>
      </div>

      {/* Information Approval Manager / Direktur (Tampil untuk Role Finance atau ketika ada persetujuan sebelumnya) */}
      {(role === Role.FINANCE || Boolean(request.managerComment) || Boolean(managerDirekturHistory)) && (
        <div className="bg-indigo-50/70 border border-indigo-100/80 rounded-xl p-3.5 space-y-2 text-xs">
          <div className="flex items-center justify-between pb-2 border-b border-indigo-100">
            <span className="font-bold text-indigo-900 flex items-center gap-1.5 text-xs">
              <Shield className="w-4 h-4 text-indigo-600 shrink-0" />
              <span>Informasi Persetujuan {managerDirekturRoleLabel}</span>
            </span>
            <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 text-[10px] font-bold rounded-md flex items-center gap-1">
              <Check className="w-3 h-3 text-emerald-600" />
              <span>Disetujui</span>
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 text-slate-700">
            <div>
              <span className="text-[10px] text-slate-400 block font-semibold">Peninjau ({managerDirekturRoleLabel})</span>
              <span className="font-semibold text-slate-800">{managerDirekturName}</span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 block font-semibold">Nominal Disetujui {managerDirekturRoleLabel}</span>
              <span className="font-bold text-indigo-700">{formatIDR(managerApprovedAmount)}</span>
            </div>
          </div>

          <div className="pt-1.5 border-t border-indigo-100/70">
            <span className="text-[10px] text-slate-400 block font-semibold">Catatan / Komentar {managerDirekturRoleLabel}</span>
            <p className="text-slate-800 font-medium italic mt-1 bg-white/90 p-2.5 rounded-lg border border-indigo-100/60 shadow-2xs">
              {managerCommentText ? `"${managerCommentText}"` : '-'}
            </p>
          </div>
        </div>
      )}

      {/* Previous Review History Clickable Label */}
      {(() => {
        const reqHistories = histories
          .filter(h => h.requestUid === request.id || h.itemUid === request.id)
          .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

        if (reqHistories.length === 0) return null;

        return (
          <div className="flex items-center justify-between bg-slate-50 border border-slate-200/80 rounded-xl p-2.5 text-xs">
            <span className="font-bold text-slate-700 flex items-center gap-1.5 text-[11px]">
              <History className="w-3.5 h-3.5 text-indigo-500" />
              <span>Riwayat Approval & Revisi</span>
            </span>
            <button
              type="button"
              onClick={() => setShowHistoryModal(true)}
              className="px-2.5 py-1 bg-white hover:bg-indigo-50 text-indigo-700 font-bold rounded-lg text-[10px] transition-all flex items-center gap-1 cursor-pointer border border-indigo-200 shadow-2xs"
            >
              <History className="w-3 h-3 text-indigo-600" />
              <span>Riwayat</span>
            </button>
          </div>
        );
      })()}

      {error && (
        <div className="bg-red-50 border border-red-100 text-red-600 rounded-xl p-3 text-xs flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {userMurniApprovalGuard.isOverridden && userMurniApprovalGuard.overrideInfo && (
        <div className="bg-indigo-50 border border-indigo-300 text-indigo-900 rounded-xl p-3 text-xs flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <span className="font-bold text-indigo-950 block">Pengecualian Sekali Pakai Aktif (Administrator)</span>
            <p className="text-[11px] leading-relaxed text-indigo-800">
              Administrator ({userMurniApprovalGuard.overrideInfo.grantedByNama}) telah membuka blokir transfer sekali pakai untuk UID ini
              ({userMurniApprovalGuard.overrideInfo.expiresAtLabel}).
              {userMurniApprovalGuard.overrideInfo.reason ? ` Alasan: "${userMurniApprovalGuard.overrideInfo.reason}".` : ''}
            </p>
          </div>
        </div>
      )}

      {userMurniApprovalGuard.isBlocked && (
        <div className="bg-amber-50 border border-amber-300 text-amber-900 rounded-xl p-3 text-xs flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <span className="font-bold text-amber-950 block">Catatan — Pemohon Masih Memiliki UID Belum Dilaporkan</span>
            <p className="text-[11px] leading-relaxed text-amber-800">
              {userMurniApprovalGuard.reason} Persetujuan tetap dapat dilakukan, namun <strong>transfer oleh Finance akan diblokir</strong> sampai laporan nota UID tersebut diselesaikan.
            </p>
          </div>
        </div>
      )}

      {/* Decision Selection */}
      {!action && (
        <div className="grid grid-cols-2 gap-3">
          <button
            onClick={() => setAction('APPROVE')}
            className="py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-sm shadow-emerald-50"
          >
            <Check className="w-4 h-4" />
            <span>Setujui Pengajuan</span>
          </button>
          <button
            onClick={() => setAction('REJECT')}
            className="py-2.5 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-sm shadow-amber-50"
          >
            <X className="w-4 h-4" />
            <span>Revisi Pengajuan</span>
          </button>
        </div>
      )}

      {/* Approve Form */}
      {action === 'APPROVE' && (
        <form onSubmit={handleApproveSubmit} className="space-y-3 pt-2 border-t border-slate-50">
          <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 mb-1">
            <Check className="w-4 h-4" />
            <span>Persetujuan Anggaran (Penuh / Sebagian)</span>
          </div>

          {!isTalangan ? (
            <div>
              <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">Nominal Disetujui (Rupiah)</label>
              <div className="relative">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={approvedAmount}
                  onChange={(e) => setApprovedAmount(e.target.value.replace(/\D/g, ''))}
                  placeholder="contoh: 1500000"
                  className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                  required
                />
                <Coins className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              </div>
              {approvedAmount && parseNumericValue(approvedAmount) > 0 && (
                <p className="text-[10px] text-indigo-600 font-semibold mt-1">
                  Format: {formatIDR(approvedAmount)}
                </p>
              )}
            </div>
          ) : (
            <div className="bg-emerald-50 border border-emerald-100 text-emerald-800 rounded-xl p-3 text-xs space-y-1">
              <p className="font-semibold flex items-center gap-1.5 text-emerald-700">
                <Coins className="w-3.5 h-3.5" />
                <span>Persetujuan Dana Talangan Pribadi</span>
              </p>
              <p className="text-[10px] text-slate-500 leading-relaxed font-medium">
                Menyetujui estimasi pengajuan Dana Talangan Pribadi sebesar <strong>{formatIDR(request.jumlahPengajuan)}</strong>. Setelah disetujui Manager, Finance akan mengonfirmasi UID agar pemohon dapat mengunggah bukti rincian pemakaian dana.
              </p>
            </div>
          )}

          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">
              Catatan / Komentar {reviewerRoleTitle} <span className="text-red-500">*</span> (Wajib)
            </label>
            <div className="relative">
              <input
                type="text"
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Misal: Disetujui penuh untuk pembelian sparepart"
                className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                required
              />
              <MessageSquare className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            </div>
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setAction(null)}
              className="w-1/3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-xl text-xs font-bold transition-all cursor-pointer"
            >
              Kembali
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="w-2/3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 disabled:bg-slate-300 transition-all cursor-pointer"
            >
              {isSubmitting ? 'Memproses...' : 'Kirim Persetujuan'}
            </button>
          </div>
        </form>
      )}

      {/* Reject/Revision Form */}
      {action === 'REJECT' && (
        <form onSubmit={handleRejectSubmit} className="space-y-3 pt-2 border-t border-slate-50">
          <div className="flex items-center gap-2 text-xs font-bold text-amber-700 mb-1">
            <X className="w-4 h-4" />
            <span>Permintaan Revisi Pengajuan</span>
          </div>

          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">Catatan / Alasan Revisi (Wajib)</label>
            <div className="relative">
              <textarea
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Tuliskan catatan revisi secara rinci agar dipahami oleh pemohon..."
                rows={3}
                className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                required
              />
              <MessageSquare className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            </div>
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setAction(null)}
              className="w-1/3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-xl text-xs font-bold transition-all cursor-pointer"
            >
              Kembali
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="w-2/3 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 disabled:bg-slate-300 transition-all cursor-pointer"
            >
              {isSubmitting ? 'Memproses...' : 'Kirim Permintaan Revisi'}
            </button>
          </div>
        </form>
      )}

      {/* History Approval Popup Modal */}
      {showHistoryModal && (
        <ItemHistoryModal
          item={{
            id: request.id,
            requestId: request.id,
            tanggalPenggunaan: request.tanggalPemakaian,
            nominal: request.jumlahPengajuan,
            keterangan: request.keterangan,
            buktiUrl: request.buktiTransferUrl || '',
            buktiFileId: request.buktiTransferFileId || '',
            statusManager: request.status === RequestStatus.APPROVED ? ItemStatus.APPROVED : request.status === RequestStatus.REJECTED ? ItemStatus.REJECTED : ItemStatus.PENDING,
            managerComment: request.managerComment || '',
            statusAdmin: request.adminActionAmount > 0 ? ItemStatus.APPROVED : ItemStatus.PENDING,
            adminComment: request.adminComment || '',
            updatedAt: request.createdAt
          }}
          histories={histories}
          onClose={() => setShowHistoryModal(false)}
        />
      )}
      </div>
    </div>
  );
};
