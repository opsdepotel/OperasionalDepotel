/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState, useDeferredValue } from 'react';
import { createPortal } from 'react-dom';
import { UserActivity, UserProfile } from '../types';
import { useBackHandler } from '../hooks/useBackHandler';
import {
  X,
  Search,
  ShieldCheck,
  CheckCircle2,
  MapPin,
  Image as ImageIcon,
  Loader2,
  AlertTriangle,
  ArrowUpDown,
  RefreshCw,
  Clock,
  Car
} from 'lucide-react';

interface AdminBackupVerificationModalProps {
  isOpen: boolean;
  onClose: () => void;
  activities: UserActivity[];
  profiles: UserProfile[];
  onVerifyActivity: (activity: UserActivity) => Promise<void>;
  onRefresh?: () => Promise<void>;
  onPreviewDocument?: (doc: { url: string; fileId?: string; title: string }) => void;
}

const DATE_FMT_ID = new Intl.DateTimeFormat('id-ID', {
  day: '2-digit',
  month: 'short',
  year: 'numeric'
});

function parseDateMs(act: UserActivity): number {
  const tryParse = (raw?: string): number => {
    if (!raw) return 0;
    const s = String(raw).trim();
    if (!s) return 0;
    // ISO YYYY-MM-DD or YYYY-MM-DD HH:mm:ss
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (iso) {
      return new Date(
        Number(iso[1]),
        Number(iso[2]) - 1,
        Number(iso[3]),
        Number(iso[4] || 0),
        Number(iso[5] || 0),
        Number(iso[6] || 0)
      ).getTime();
    }
    // DD/MM/YYYY[,] HH[:.]mm[:.]ss
    const idFmt = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[,\s]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?)?/);
    if (idFmt) {
      return new Date(
        Number(idFmt[3]),
        Number(idFmt[2]) - 1,
        Number(idFmt[1]),
        Number(idFmt[4] || 0),
        Number(idFmt[5] || 0),
        Number(idFmt[6] || 0)
      ).getTime();
    }
    const parsed = Date.parse(s);
    return Number.isNaN(parsed) ? 0 : parsed;
  };

  return tryParse(act.createdAt) || tryParse(act.timestamp) || tryParse(act.tanggal);
}

function formatDisplayDate(tanggal?: string): string {
  if (!tanggal) return '-';
  const iso = String(tanggal).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const dt = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    if (!Number.isNaN(dt.getTime())) {
      return DATE_FMT_ID.format(dt);
    }
  }
  return tanggal;
}

function extractTimeLabel(raw?: string): string {
  if (!raw) return '';
  const m = String(raw).match(/(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?/);
  if (!m) return '';
  return `${m[1].padStart(2, '0')}:${m[2]}${m[3] ? `:${m[3]}` : ''}`;
}

function parseCoords(coordStr?: string): { lat: number; lng: number } | null {
  if (!coordStr) return null;
  const parts = String(coordStr)
    .split(',')
    .map(p => Number(p.trim()));
  if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
  if (Math.abs(parts[0]) > 90 || Math.abs(parts[1]) > 180) return null;
  if (parts[0] === 0 && parts[1] === 0) return null;
  return { lat: parts[0], lng: parts[1] };
}

function calcDistanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return Math.round(2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

function buildGoogleMapsUrl(coords: { lat: number; lng: number }): string {
  return `https://www.google.com/maps?q=${encodeURIComponent(`${coords.lat},${coords.lng}`)}`;
}

export const AdminBackupVerificationModal: React.FC<AdminBackupVerificationModalProps> = ({
  isOpen,
  onClose,
  activities,
  profiles,
  onVerifyActivity,
  onRefresh,
  onPreviewDocument
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearch = useDeferredValue(searchQuery);
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc');
  const [verifyingIds, setVerifyingIds] = useState<Record<string, boolean>>({});
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastVerifiedInfo, setLastVerifiedInfo] = useState<string | null>(null);

  useBackHandler(isOpen, onClose, 'adminBackupVerificationModal');

  const profileMap = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const p of profiles) {
      if (p.email) {
        map.set(p.email.trim().toLowerCase(), p);
      }
    }
    return map;
  }, [profiles]);

  const pendingBackupActivities = useMemo(() => {
    return activities
      .filter(act => act.isBackup === true && act.backupVerified !== true)
      .map(act => {
        const prof = profileMap.get((act.userEmail || '').trim().toLowerCase());
        const actualCoords = parseCoords(act.coordinatesActual);
        const dbCoords = parseCoords(act.coordinatesDb);
        const deviationMeters =
          actualCoords && dbCoords ? calcDistanceMeters(actualCoords, dbCoords) : null;
        return {
          act,
          userName: prof?.nama || act.userEmail || '-',
          userDivisi: prof?.divisi || '',
          sortMs: parseDateMs(act),
          timeLabel: extractTimeLabel(act.createdAt || act.timestamp),
          actualCoords,
          deviationMeters
        };
      })
      .sort((a, b) => (sortOrder === 'desc' ? b.sortMs - a.sortMs : a.sortMs - b.sortMs));
  }, [activities, profileMap, sortOrder]);

  const filteredItems = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    if (!q) return pendingBackupActivities;
    return pendingBackupActivities.filter(item => {
      const { act, userName, userDivisi } = item;
      const haystack = [
        act.id,
        act.siteId,
        act.siteName,
        act.userEmail,
        userName,
        userDivisi,
        act.platNomor,
        act.jenisKendaraan,
        act.keterangan,
        act.tanggal
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [pendingBackupActivities, deferredSearch]);

  const totalBackupActivities = useMemo(
    () => activities.filter(act => act.isBackup === true).length,
    [activities]
  );

  const totalVerifiedBackup = useMemo(
    () => activities.filter(act => act.isBackup === true && act.backupVerified === true).length,
    [activities]
  );

  if (!isOpen) return null;

  const handleVerifyClick = async (act: UserActivity) => {
    setErrorMessage(null);
    setVerifyingIds(prev => ({ ...prev, [act.id]: true }));
    try {
      await onVerifyActivity(act);
      setLastVerifiedInfo(`${act.siteId || act.id} (${formatDisplayDate(act.tanggal)}) berhasil diverifikasi.`);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Gagal memverifikasi aktivitas Backup Genset di Google Sheets.');
    } finally {
      setVerifyingIds(prev => {
        const next = { ...prev };
        delete next[act.id];
        return next;
      });
    }
  };

  const handleRefreshClick = async () => {
    if (!onRefresh || isRefreshing) return;
    setIsRefreshing(true);
    setErrorMessage(null);
    try {
      await onRefresh();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Gagal menyegarkan data Activity.');
    } finally {
      setIsRefreshing(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[100] bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="backup-verification-modal-title"
    >
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="backup-verification-modal-title"
                className="font-display font-bold text-base sm:text-lg tracking-tight text-white truncate"
              >
                Verifikasi Backup Genset
              </h2>
              <p className="text-xs text-slate-300 tabular-nums mt-0.5">
                {pendingBackupActivities.length} menunggu verifikasi &middot; {totalVerifiedBackup} dari {totalBackupActivities} aktivitas backup terverifikasi
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onRefresh && (
              <button
                type="button"
                onClick={handleRefreshClick}
                disabled={isRefreshing}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer"
                title="Muat ulang data dari Google Sheets"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Sinkronkan</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
              aria-label="Tutup modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Filter & Search Bar */}
        <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center gap-2.5 shrink-0">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Cari Site ID, nama site, petugas, plat nomor, atau keterangan..."
              className="w-full pl-9 pr-8 py-2 text-xs bg-white border border-slate-200 rounded-xl text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/15"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                aria-label="Hapus pencarian"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center justify-between sm:justify-end gap-2">
            <span className="text-[11px] font-medium text-slate-500 tabular-nums">
              Menampilkan <strong className="text-slate-800">{filteredItems.length}</strong> data
            </span>
            <button
              type="button"
              onClick={() => setSortOrder(prev => (prev === 'desc' ? 'asc' : 'desc'))}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-slate-200 hover:border-slate-300 text-xs font-semibold text-slate-700 transition-colors cursor-pointer"
            >
              <ArrowUpDown className="w-3.5 h-3.5 text-slate-500" />
              {sortOrder === 'desc' ? 'Terbaru' : 'Terlama'}
            </button>
          </div>
        </div>

        {/* Inline Feedback Banners */}
        {errorMessage && (
          <div className="mx-5 mt-3 px-3.5 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start justify-between gap-2 shrink-0">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="text-rose-500 hover:text-rose-700 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {lastVerifiedInfo && !errorMessage && (
          <div className="mx-5 mt-3 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{lastVerifiedInfo}</span>
            </div>
            <button
              type="button"
              onClick={() => setLastVerifiedInfo(null)}
              className="text-emerald-600 hover:text-emerald-800 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5">
          {filteredItems.length === 0 ? (
            <div className="py-16 text-center max-w-md mx-auto">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto mb-3">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <h3 className="font-display font-bold text-sm text-slate-800">
                {pendingBackupActivities.length === 0
                  ? 'Semua Backup Genset Terverifikasi'
                  : 'Tidak Ada Data yang Cocok'}
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                {pendingBackupActivities.length === 0
                  ? 'Tidak ada aktivitas dengan IsBackup = TRUE yang belum terverifikasi saat ini.'
                  : 'Coba ubah kata kunci pencarian untuk menemukan aktivitas backup genset.'}
              </p>
            </div>
          ) : (
            <>
              {/* Desktop Table */}
              <div className="hidden md:block border border-slate-200 rounded-xl overflow-hidden">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      <th className="py-3 px-4 w-36">Tanggal &amp; Waktu</th>
                      <th className="py-3 px-4 w-52">Site</th>
                      <th className="py-3 px-4">Petugas &amp; Keterangan</th>
                      <th className="py-3 px-4 w-32 text-center">Bukti</th>
                      <th className="py-3 px-4 w-36 text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {filteredItems.map(({ act, userName, userDivisi, timeLabel, actualCoords, deviationMeters }) => {
                      const isVerifying = Boolean(verifyingIds[act.id]);
                      return (
                        <tr
                          key={act.id}
                          className="hover:bg-slate-50/80 transition-colors align-top"
                        >
                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <div className="font-semibold text-slate-900 tabular-nums">
                              {formatDisplayDate(act.tanggal)}
                            </div>
                            {timeLabel && (
                              <div className="text-[11px] text-slate-500 tabular-nums mt-0.5 flex items-center gap-1">
                                <Clock className="w-3 h-3 text-slate-400" />
                                {timeLabel}
                              </div>
                            )}
                            <div className="text-[10px] font-mono text-slate-400 mt-1">
                              {act.id}
                            </div>
                          </td>

                          <td className="py-3.5 px-4">
                            <div className="font-bold text-slate-900">{act.siteId || '-'}</div>
                            <div className="text-[11px] text-slate-600 mt-0.5 leading-snug">
                              {act.siteName || '-'}
                            </div>
                            {(act.platNomor || act.jenisKendaraan) && (
                              <div className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md">
                                <Car className="w-3 h-3 text-slate-500" />
                                <span>
                                  {[act.jenisKendaraan, act.platNomor].filter(Boolean).join(' · ')}
                                </span>
                              </div>
                            )}
                          </td>

                          <td className="py-3.5 px-4">
                            <div className="font-semibold text-slate-900">
                              {userName}
                              {userDivisi && (
                                <span className="font-normal text-slate-500"> &ndash; {userDivisi}</span>
                              )}
                            </div>
                            {actualCoords && (
                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 tabular-nums">
                                <a
                                  href={buildGoogleMapsUrl(actualCoords)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-indigo-600 hover:text-indigo-800 hover:underline font-medium"
                                  title="Buka titik koordinat di Google Maps"
                                >
                                  <MapPin className="w-3 h-3 shrink-0" />
                                  {actualCoords.lat.toFixed(6)}, {actualCoords.lng.toFixed(6)}
                                </a>
                                {deviationMeters !== null && (
                                  <span className="text-slate-400">
                                    &middot; deviasi {deviationMeters.toLocaleString('id-ID')} m
                                  </span>
                                )}
                              </div>
                            )}
                            {act.keterangan && (
                              <p className="text-slate-700 mt-1.5 leading-relaxed whitespace-pre-line">
                                {act.keterangan}
                              </p>
                            )}
                            {act.indikasiFake && (
                              <div className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md">
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                Indikasi GPS anomali{act.fakeReason ? `: ${act.fakeReason}` : ''}
                              </div>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-center">
                            {act.buktiUrl ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onPreviewDocument?.({
                                    url: act.buktiUrl,
                                    fileId: act.buktiFileId,
                                    title: `Bukti Backup Genset - ${act.siteId || act.id}`
                                  })
                                }
                                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:border-indigo-300 hover:text-indigo-700 text-slate-700 text-[11px] font-semibold transition-colors cursor-pointer"
                              >
                                <ImageIcon className="w-3.5 h-3.5" />
                                Lihat Foto
                              </button>
                            ) : (
                              <span className="text-[11px] text-slate-400">Tidak ada</span>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => handleVerifyClick(act)}
                              disabled={isVerifying}
                              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs transition-colors disabled:opacity-60 cursor-pointer"
                            >
                              {isVerifying ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  Menyimpan...
                                </>
                              ) : (
                                <>
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  Verifikasi
                                </>
                              )}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Card List */}
              <div className="md:hidden space-y-3">
                {filteredItems.map(({ act, userName, userDivisi, timeLabel, actualCoords, deviationMeters }) => {
                  const isVerifying = Boolean(verifyingIds[act.id]);
                  return (
                    <div
                      key={act.id}
                      className="bg-white border border-slate-200 rounded-xl p-3.5 shadow-xs space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-bold text-xs text-slate-900">{act.siteId || '-'}</div>
                          <div className="text-[11px] text-slate-600 truncate">{act.siteName || '-'}</div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-[11px] font-semibold text-slate-800 tabular-nums">
                            {formatDisplayDate(act.tanggal)}
                          </div>
                          {timeLabel && (
                            <div className="text-[10px] text-slate-500 tabular-nums">{timeLabel}</div>
                          )}
                        </div>
                      </div>

                      <div className="pt-2 border-t border-slate-100 space-y-1.5 text-xs">
                        <div className="font-semibold text-slate-800">
                          {userName}
                          {userDivisi && <span className="font-normal text-slate-500"> &ndash; {userDivisi}</span>}
                        </div>

                        {(act.platNomor || act.jenisKendaraan) && (
                          <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md">
                            <Car className="w-3 h-3 text-slate-500" />
                            {[act.jenisKendaraan, act.platNomor].filter(Boolean).join(' · ')}
                          </div>
                        )}

                        {actualCoords && (
                          <div className="flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums">
                            <a
                              href={buildGoogleMapsUrl(actualCoords)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-indigo-600 hover:underline font-medium"
                            >
                              <MapPin className="w-3 h-3 shrink-0" />
                              {actualCoords.lat.toFixed(6)}, {actualCoords.lng.toFixed(6)}
                            </a>
                            {deviationMeters !== null && (
                              <span className="text-slate-400">
                                &middot; deviasi {deviationMeters.toLocaleString('id-ID')} m
                              </span>
                            )}
                          </div>
                        )}

                        {act.keterangan && (
                          <p className="text-slate-700 leading-relaxed whitespace-pre-line">
                            {act.keterangan}
                          </p>
                        )}

                        {act.indikasiFake && (
                          <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            Indikasi GPS anomali{act.fakeReason ? `: ${act.fakeReason}` : ''}
                          </div>
                        )}
                      </div>

                      <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2">
                        {act.buktiUrl ? (
                          <button
                            type="button"
                            onClick={() =>
                              onPreviewDocument?.({
                                url: act.buktiUrl,
                                fileId: act.buktiFileId,
                                title: `Bukti Backup Genset - ${act.siteId || act.id}`
                              })
                            }
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 text-[11px] font-semibold cursor-pointer"
                          >
                            <ImageIcon className="w-3.5 h-3.5" />
                            Lihat Foto
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-400">Tanpa foto bukti</span>
                        )}

                        <button
                          type="button"
                          onClick={() => handleVerifyClick(act)}
                          disabled={isVerifying}
                          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer"
                        >
                          {isVerifying ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              Menyimpan...
                            </>
                          ) : (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Verifikasi
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
