/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Radio,
  Users,
  Smartphone,
  Monitor,
  Search,
  LogIn,
  AlertCircle,
  Loader2,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  X,
} from 'lucide-react';
import { signInFirebaseGoogleBasic } from '../lib/firebase';
import { loadGoogleGsiScript } from '../lib/googleClientAuth';
import {
  computeEffectivePresenceStatus,
  PresenceStatus,
  subscribeToOnlineUsers,
  useFirebaseAuthUser,
  UserPresenceRecord,
} from '../lib/presenceService';

interface AdminOnlineUsersCardProps {
  currentAdminEmail?: string;
}

const VIEW_LABELS: Record<string, string> = {
  dashboard: 'Dashboard',
  'activity-log': 'Activity Log',
  'transfer-list': 'List Transfer',
  adjustment: 'Adjustment Saldo',
  'manage-users': 'Kelola User',
  'response-time': 'Response Waktu',
  'user-uid-monitoring': 'Monitoring UID',
  'profile-settings': 'Pengaturan Profil',
  'push-test': 'Blast Notifikasi',
  'shared-receipt': 'Sharing Nota BRImo',
};

const ROLE_BADGE_STYLES: Record<string, string> = {
  ADMINISTRATOR: 'bg-blue-100 text-blue-800 border-blue-200',
  DIREKTUR: 'bg-purple-100 text-purple-800 border-purple-200',
  FINANCE: 'bg-rose-100 text-rose-800 border-rose-200',
  MANAGER: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  USER: 'bg-indigo-100 text-indigo-800 border-indigo-200',
};

function formatRelativeTime(timestampMs: number, nowMs: number): string {
  if (!timestampMs) return '-';
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 30) return 'Baru saja';
  if (diffSec < 60) return `${diffSec} dtk lalu`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} mnt lalu`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} jam lalu`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} hari lalu`;
}

function getFriendlyViewLabel(activeView: string): string {
  const key = (activeView || 'dashboard').trim().toLowerCase();
  return VIEW_LABELS[key] || activeView || 'Dashboard';
}

export const AdminOnlineUsersCard: React.FC<AdminOnlineUsersCardProps> = () => {
  const { fbUser, authReady } = useFirebaseAuthUser();
  const [records, setRecords] = useState<UserPresenceRecord[]>([]);
  const [isLoadingData, setIsLoadingData] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isPermissionError, setIsPermissionError] = useState<boolean>(false);
  const [isSigningIn, setIsSigningIn] = useState<boolean>(false);
  const [isExpanded, setIsExpanded] = useState<boolean>(true);
  const [filterMode, setFilterMode] = useState<'active' | 'all'>('active');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Local client clock tick every 15s to update relative timestamps & stale-offline detection (0 Firestore reads)
  useEffect(() => {
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    return () => window.clearInterval(id);
  }, []);

  // Preload Google Identity Services SDK in background so clicking "Hubungkan Google" opens popup synchronously
  useEffect(() => {
    void loadGoogleGsiScript().catch(() => {});
  }, []);

  const fbUid = fbUser?.uid || null;
  const isVerifiedGoogleAdmin = Boolean(fbUser && !fbUser.isAnonymous && fbUser.emailVerified);

  useEffect(() => {
    if (!authReady || !fbUid || !isVerifiedGoogleAdmin) {
      setRecords([]);
      setIsLoadingData(false);
      setErrorMessage(null);
      setIsPermissionError(false);
      return;
    }

    setIsLoadingData(true);
    setErrorMessage(null);
    setIsPermissionError(false);

    const unsubscribe = subscribeToOnlineUsers(
      (list) => {
        setRecords(list);
        setIsLoadingData(false);
        setErrorMessage(null);
        setIsPermissionError(false);
      },
      (err) => {
        setIsLoadingData(false);
        const raw = err?.message || '';
        const isPerm =
          raw.toLowerCase().includes('permission') ||
          raw.toLowerCase().includes('insufficient');
        setIsPermissionError(isPerm);
        if (isPerm) {
          setErrorMessage(
            `Akun Google (${fbUser?.email || '-'}) belum memiliki izin akses admin Firestore untuk membaca daftar user online.`
          );
        } else if (raw.toLowerCase().includes('quota')) {
          setErrorMessage('Kuota harian Firestore tercapai. Akan reset otomatis besok.');
        } else {
          setErrorMessage('Gagal memuat status user online dari Firebase. Periksa koneksi internet Anda.');
        }
      }
    );

    return unsubscribe;
  }, [authReady, fbUid, isVerifiedGoogleAdmin, fbUser?.email]);

  const enriched = useMemo(() => {
    const rank = (s: PresenceStatus) => (s === 'online' ? 0 : s === 'idle' ? 1 : 2);
    const byUserKey = new Map<string, UserPresenceRecord & { effectiveStatus: PresenceStatus }>();

    for (const rec of records) {
      const effectiveStatus: PresenceStatus = computeEffectivePresenceStatus(rec, nowMs);
      const item = { ...rec, effectiveStatus };
      const normalizedUserId = (rec.userId || '').trim().toLowerCase();
      const normalizedEmail = (rec.email || '').trim().toLowerCase();
      const dedupKey = normalizedUserId
        ? `user:${normalizedUserId}`
        : normalizedEmail && normalizedEmail !== 'user@depotel.co.id'
          ? `email:${normalizedEmail}`
          : `fb:${rec.uid}`;
      const prev = byUserKey.get(dedupKey);
      if (!prev) {
        byUserKey.set(dedupKey, item);
      } else {
        const prevRank = rank(prev.effectiveStatus);
        const curRank = rank(item.effectiveStatus);
        if (curRank < prevRank || (curRank === prevRank && item.lastSeenAtMs > prev.lastSeenAtMs)) {
          byUserKey.set(dedupKey, item);
        }
      }
    }

    return Array.from(byUserKey.values()).sort((a, b) => {
      const rDiff = rank(a.effectiveStatus) - rank(b.effectiveStatus);
      if (rDiff !== 0) return rDiff;
      return b.lastSeenAtMs - a.lastSeenAtMs;
    });
  }, [records, nowMs]);

  const counts = useMemo(() => {
    let online = 0;
    let idle = 0;
    let offline = 0;
    for (const item of enriched) {
      if (item.effectiveStatus === 'online') online++;
      else if (item.effectiveStatus === 'idle') idle++;
      else offline++;
    }
    return { online, idle, offline, activeTotal: online + idle, total: enriched.length };
  }, [enriched]);

  const filteredList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return enriched.filter((item) => {
      if (filterMode === 'active' && item.effectiveStatus === 'offline') {
        return false;
      }
      if (!q) return true;
      return (
        item.nama.toLowerCase().includes(q) ||
        item.email.toLowerCase().includes(q) ||
        item.userId.toLowerCase().includes(q) ||
        item.role.toLowerCase().includes(q) ||
        item.divisi.toLowerCase().includes(q) ||
        item.subDivisi.toLowerCase().includes(q)
      );
    });
  }, [enriched, filterMode, searchQuery]);

  const handleConnectGoogle = async () => {
    setIsSigningIn(true);
    setErrorMessage(null);
    setIsPermissionError(false);
    try {
      const signedInUser = await signInFirebaseGoogleBasic();
      if (!signedInUser) {
        setErrorMessage('Login Google selesai, tetapi sesi Firebase Auth tidak terbentuk. Silakan coba lagi.');
      }
    } catch (err: any) {
      const code = String(err?.code || '');
      const rawMsg = String(err?.message || err || '');
      if (
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request'
      ) {
        setErrorMessage('Jendela login Google ditutup sebelum selesai. Klik "Hubungkan Google" untuk mencoba lagi.');
      } else if (code === 'auth/popup-blocked') {
        setErrorMessage('Popup login Google diblokir oleh browser. Izinkan popup untuk situs ini lalu coba lagi.');
      } else if (code === 'auth/unauthorized-domain') {
        const host = typeof window !== 'undefined' ? window.location.hostname : '';
        setErrorMessage(
          `Domain "${host}" belum terdaftar di Authorized Domains Firebase Authentication. Tambahkan domain tersebut di Firebase Console -> Authentication -> Settings -> Authorized domains.`
        );
      } else {
        setErrorMessage(
          `Gagal menghubungkan akun Google Firebase${code ? ` (${code})` : ''}: ${rawMsg || 'Silakan coba lagi.'}`
        );
      }
    } finally {
      setIsSigningIn(false);
    }
  };

  return (
    <div
      id="admin-online-users-card"
      className="rounded-2xl border border-emerald-200/90 bg-gradient-to-br from-emerald-50/70 via-white to-teal-50/40 shadow-md overflow-hidden"
    >
      {/* Card Header */}
      <div className="p-4 sm:p-5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-600 to-teal-700 text-white flex items-center justify-center shrink-0 shadow-md shadow-emerald-200 relative">
            <Radio className="w-6 h-6" />
            {isVerifiedGoogleAdmin && !errorMessage && (
              <span className="absolute -top-1 -right-1 flex h-3.5 w-3.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-300 opacity-75" />
                <span className="relative inline-flex rounded-full h-3.5 w-3.5 bg-emerald-400 border-2 border-white" />
              </span>
            )}
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-display font-bold text-slate-900 text-sm">
                Monitoring User Online (Real-Time)
              </h3>
              <span className="text-[9px] font-bold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-md border border-emerald-200 uppercase tracking-wider">
                Khusus Administrator
              </span>
            </div>
            <div className="flex items-center gap-2 flex-wrap mt-1">
              {isVerifiedGoogleAdmin && !errorMessage ? (
                <>
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-100/80 px-2 py-0.5 rounded-md tabular-nums">
                    <span className="w-2 h-2 rounded-full bg-emerald-500" />
                    {counts.online} Online
                  </span>
                  {counts.idle > 0 && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-700 bg-amber-100/80 px-2 py-0.5 rounded-md tabular-nums">
                      <span className="w-2 h-2 rounded-full bg-amber-500" />
                      {counts.idle} Idle
                    </span>
                  )}
                  <span className="text-[10px] text-slate-500 font-medium">
                    Firebase Live &bull; 0 beban server Vercel
                  </span>
                </>
              ) : (
                <p className="text-[11px] text-slate-500 font-medium">
                  Pantau pengguna yang sedang aktif membuka aplikasi secara real-time via Firebase.
                </p>
              )}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setIsExpanded((prev) => !prev)}
          className="w-8 h-8 rounded-xl bg-white/90 hover:bg-emerald-50 border border-emerald-200/80 text-emerald-700 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
          aria-label={isExpanded ? 'Tutup rincian user online' : 'Buka rincian user online'}
        >
          {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>
      </div>

      {/* Card Body */}
      {isExpanded && (
        <div className="px-4 sm:px-5 pb-4 sm:pb-5 pt-1 border-t border-emerald-100/80 space-y-3">
          {!authReady ? (
            <div className="py-5 flex items-center justify-center gap-2 text-xs text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
              <span>Memeriksa koneksi Firebase...</span>
            </div>
          ) : !isVerifiedGoogleAdmin ? (
            <div className="space-y-2.5">
              <div className="bg-white border border-emerald-200/80 rounded-xl p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <p className="text-xs font-bold text-slate-800">
                    Aktifkan Pemantauan Real-Time Firebase
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Hubungkan akun Google Administrator Anda sekali untuk melihat daftar pengguna yang sedang online secara langsung.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleConnectGoogle}
                  disabled={isSigningIn}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm transition-all cursor-pointer disabled:opacity-60 shrink-0"
                >
                  {isSigningIn ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Menghubungkan...</span>
                    </>
                  ) : (
                    <>
                      <LogIn className="w-3.5 h-3.5" />
                      <span>Hubungkan Google</span>
                    </>
                  )}
                </button>
              </div>
              {errorMessage && (
                <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 flex items-start gap-2.5">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <p className="text-[11px] text-rose-800 font-medium leading-relaxed">{errorMessage}</p>
                </div>
              )}
            </div>
          ) : errorMessage ? (
            <div className="bg-rose-50 border border-rose-200 rounded-xl p-3.5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <p className="text-xs text-rose-800 font-medium">{errorMessage}</p>
              </div>
              {isPermissionError && (
                <button
                  type="button"
                  onClick={handleConnectGoogle}
                  disabled={isSigningIn}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-rose-100 border border-rose-300 text-rose-800 text-[11px] font-bold cursor-pointer shrink-0"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Ganti Akun Google</span>
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Filter & Search Toolbar */}
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 pt-2">
                <div className="inline-flex items-center gap-1 bg-slate-100/90 p-1 rounded-xl self-start">
                  <button
                    type="button"
                    onClick={() => setFilterMode('active')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                      filterMode === 'active'
                        ? 'bg-white text-emerald-700 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Aktif ({counts.activeTotal})
                  </button>
                  <button
                    type="button"
                    onClick={() => setFilterMode('all')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                      filterMode === 'all'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Semua Tercatat ({counts.total})
                  </button>
                </div>

                <div className="relative flex-1 sm:max-w-xs">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Cari nama, role, divisi..."
                    className="w-full pl-8 pr-8 py-1.5 bg-white border border-slate-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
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
              </div>

              {/* Presence List */}
              {isLoadingData ? (
                <div className="py-6 flex items-center justify-center gap-2 text-xs text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                  <span>Memuat pengguna online...</span>
                </div>
              ) : filteredList.length === 0 ? (
                <div className="bg-white/90 border border-slate-200/80 rounded-xl p-5 text-center space-y-1">
                  <Users className="w-6 h-6 text-slate-300 mx-auto" />
                  <p className="text-xs font-semibold text-slate-600">
                    {searchQuery
                      ? 'Tidak ada pengguna yang cocok dengan pencarian.'
                      : filterMode === 'active'
                        ? 'Belum ada pengguna lain yang terdeteksi online saat ini.'
                        : 'Belum ada riwayat aktivitas presence yang tercatat.'}
                  </p>
                  <p className="text-[10px] text-slate-400">
                    Daftar akan diperbarui otomatis secara real-time saat pengguna membuka aplikasi dengan sesi Firebase aktif.
                  </p>
                </div>
              ) : (
                <div className="space-y-2 max-h-80 overflow-y-auto pr-0.5">
                  {filteredList.map((item) => {
                    const isOnline = item.effectiveStatus === 'online';
                    const isIdle = item.effectiveStatus === 'idle';
                    const roleClass =
                      ROLE_BADGE_STYLES[item.role] || 'bg-slate-100 text-slate-700 border-slate-200';
                    const divLabel = [item.divisi, item.subDivisi].filter(Boolean).join(' / ');

                    return (
                      <div
                        key={item.uid}
                        className="bg-white border border-slate-200/90 hover:border-emerald-300/80 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                              isOnline
                                ? 'bg-emerald-500 ring-4 ring-emerald-100'
                                : isIdle
                                  ? 'bg-amber-400 ring-4 ring-amber-100'
                                  : 'bg-slate-300'
                            }`}
                            title={isOnline ? 'Online' : isIdle ? 'Idle' : 'Offline'}
                          />

                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-bold text-slate-900 truncate">
                                {item.nama}
                              </span>
                              <span
                                className={`text-[9px] font-bold px-1.5 py-0.5 rounded border uppercase ${roleClass}`}
                              >
                                {item.role}
                              </span>
                            </div>
                            <p className="text-[10px] text-slate-500 truncate mt-0.5">
                              {divLabel ? `${divLabel} • ` : ''}
                              {item.email}
                            </p>
                          </div>
                        </div>

                        <div className="text-right shrink-0 space-y-0.5">
                          <div className="inline-flex items-center gap-1 text-[10px] font-semibold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md">
                            {item.deviceType === 'mobile' ? (
                              <Smartphone className="w-3 h-3 text-indigo-600" />
                            ) : (
                              <Monitor className="w-3 h-3 text-slate-600" />
                            )}
                            <span>{getFriendlyViewLabel(item.activeView)}</span>
                          </div>
                          <p
                            className={`text-[10px] font-medium tabular-nums ${
                              isOnline
                                ? 'text-emerald-600'
                                : isIdle
                                  ? 'text-amber-600'
                                  : 'text-slate-400'
                            }`}
                          >
                            {isOnline
                              ? `Online • ${formatRelativeTime(item.lastSeenAtMs, nowMs)}`
                              : isIdle
                                ? `Idle • ${formatRelativeTime(item.lastSeenAtMs, nowMs)}`
                                : `Offline • ${formatRelativeTime(item.lastSeenAtMs, nowMs)}`}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Footer Info */}
              <div className="flex items-center justify-between text-[10px] text-slate-400 pt-1">
                <span className="truncate">
                  Terhubung sebagai: <strong className="text-slate-600">{fbUser.email}</strong>
                </span>
                <button
                  type="button"
                  onClick={handleConnectGoogle}
                  disabled={isSigningIn}
                  className="text-emerald-700 hover:text-emerald-900 font-semibold cursor-pointer shrink-0 ml-2"
                >
                  Ganti Akun
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
