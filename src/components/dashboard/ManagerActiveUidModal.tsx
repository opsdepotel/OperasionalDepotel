/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useDeferredValue, useEffect, lazy, Suspense } from 'react';
import { BudgetRequest, UsageReportItem, RequestStatus, UserProfile, ItemReviewHistory } from '../../types';
import { formatDivisiSubDivisi } from '../../lib/googleApi';
import { Clock, X, Search, FolderOpen, ChevronDown, ChevronUp } from 'lucide-react';

const OP_TimeLine = lazy(() =>
  import('../OP_TimeLine').then(m => ({ default: m.OP_TimeLine }))
);

export interface ManagerActiveUidModalProps {
  email: string;
  requests: BudgetRequest[];
  profiles: UserProfile[];
  usageItems: UsageReportItem[];
  histories: ItemReviewHistory[];
  onClose: () => void;
  getStatusLabel: (status: RequestStatus, userEmail?: string) => string;
  renderStatusBadge: (status: RequestStatus, userEmail?: string) => React.ReactNode;
  formatIDR: (num: any) => string;
}

const INITIAL_VISIBLE_COUNT = 25;
const LOAD_MORE_STEP = 25;

export const ManagerActiveUidModal: React.FC<ManagerActiveUidModalProps> = ({
  email,
  requests,
  profiles,
  usageItems,
  histories,
  onClose,
  getStatusLabel,
  renderStatusBadge,
  formatIDR
}) => {
  const [searchManagerUidText, setSearchManagerUidText] = useState('');
  const deferredSearchText = useDeferredValue(searchManagerUidText);
  const [expandedManagerTimelines, setExpandedManagerTimelines] = useState<Record<string, boolean>>({});
  const [visibleCount, setVisibleCount] = useState<number>(INITIAL_VISIBLE_COUNT);

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_COUNT);
  }, [deferredSearchText]);

  const profilesByEmailMap = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const p of profiles || []) {
      const key = (p.email || '').trim().toLowerCase();
      if (key && !map.has(key)) {
        map.set(key, p);
      }
    }
    return map;
  }, [profiles]);

  const subActiveRequests = useMemo(() => {
    const managerEmailLower = email.toLowerCase();
    const subEmails = new Set(
      profiles
        .filter(p => (p.managerEmail || '').toLowerCase() === managerEmailLower)
        .map(p => (p.email || '').toLowerCase())
    );

    return requests.filter(r => {
      const reqEmailLower = (r.userEmail || '').toLowerCase();
      const isSubordinate =
        (r.managerEmail && r.managerEmail.toLowerCase() === managerEmailLower) ||
        subEmails.has(reqEmailLower);
      const isNotSelf = reqEmailLower !== managerEmailLower;
      const isActive =
        r.status !== RequestStatus.CLOSED &&
        r.status !== RequestStatus.CANCELLED &&
        r.status !== RequestStatus.REJECTED;
      return isSubordinate && isNotSelf && isActive;
    });
  }, [requests, profiles, email]);

  const subActiveRequestsFiltered = useMemo(() => {
    const searchLower = deferredSearchText.trim().toLowerCase();
    if (!searchLower) return subActiveRequests;

    return subActiveRequests.filter(r => {
      const reqEmailLower = (r.userEmail || '').toLowerCase();
      const reqProfile = profilesByEmailMap.get(reqEmailLower);
      const reqName = (reqProfile?.nama || (reqProfile as any)?.name || r.userEmail).toLowerCase();
      const siteInfo = (r.siteName || r.siteId || '').toLowerCase();
      const ket = (r.keterangan || '').toLowerCase();
      const uid = r.id.toLowerCase();
      const statusLbl = getStatusLabel(r.status, r.userEmail).toLowerCase();

      return (
        uid.includes(searchLower) ||
        reqName.includes(searchLower) ||
        reqEmailLower.includes(searchLower) ||
        siteInfo.includes(searchLower) ||
        ket.includes(searchLower) ||
        statusLbl.includes(searchLower)
      );
    });
  }, [subActiveRequests, deferredSearchText, profilesByEmailMap, getStatusLabel]);

  const visibleRequests = useMemo(
    () => subActiveRequestsFiltered.slice(0, visibleCount),
    [subActiveRequestsFiltered, visibleCount]
  );
  const remainingCount = Math.max(0, subActiveRequestsFiltered.length - visibleRequests.length);

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 animate-fade-in overflow-y-auto">
      <div className="bg-white w-full max-w-3xl rounded-2xl sm:rounded-3xl shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden my-auto animate-scale-up">
        {/* Header */}
        <div className="p-4 sm:p-5 bg-gradient-to-r from-slate-900 to-indigo-950 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/10 backdrop-blur-xs flex items-center justify-center text-indigo-300">
              <FolderOpen className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-display font-bold text-base text-white">Daftar UID Aktif (Tim Bawahan)</h3>
              <p className="text-xs text-slate-300 mt-0.5">
                Menampilkan {subActiveRequestsFiltered.length} UID milik tim bawahan yang sedang berjalan
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-slate-300 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search Input */}
        <div className="p-4 bg-slate-50 border-b border-slate-200 shrink-0 flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchManagerUidText}
              onChange={(e) => setSearchManagerUidText(e.target.value)}
              placeholder="Cari berdasarkan UID, nama pemohon, lokasi, keterangan..."
              className="w-full pl-9 pr-3 py-2 rounded-xl bg-white border border-slate-200 text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
            />
          </div>
        </div>

        {/* List Content */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-3 flex-1 bg-slate-50/50">
          {subActiveRequestsFiltered.length === 0 ? (
            <div className="text-center py-12 bg-white rounded-2xl border border-slate-200 p-6">
              <FolderOpen className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <p className="text-sm font-bold text-slate-700">Tidak ada UID aktif milik tim bawahan</p>
              <p className="text-xs text-slate-400 mt-1">
                {searchManagerUidText
                  ? 'Tidak ada data yang cocok dengan pencarian Anda.'
                  : 'Seluruh pengajuan UID bawahan telah selesai (closed) atau belum ada pengajuan baru.'}
              </p>
            </div>
          ) : (
            <>
              {visibleRequests.map((req) => {
                const reqProfile = profilesByEmailMap.get((req.userEmail || '').toLowerCase());
                const reqName = reqProfile?.nama || (reqProfile as any)?.name || req.userEmail.split('@')[0];
                const divisiText = formatDivisiSubDivisi(reqProfile?.divisi || req.divisi, reqProfile?.subDivisi || req.subDivisi);
                const isTalangan =
                  req.id.startsWith('OPT-') ||
                  req.id.startsWith('BBMDS') ||
                  req.id.startsWith('BBM_DurenSawit') ||
                  req.tipePengajuan === 'DANA_TALANGAN';
                const nominal = req.managerActionAmount || req.jumlahPengajuan || req.nominalTotal || 0;
                const isExpanded = !!expandedManagerTimelines[req.id];

                return (
                  <div
                    key={req.id}
                    className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-xs hover:border-slate-300 transition-all flex flex-col gap-2.5"
                  >
                    {/* Top Row */}
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-xs text-slate-900 bg-slate-100 px-2.5 py-1 rounded-lg border border-slate-200">
                          {req.id}
                        </span>
                        {isTalangan && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-pink-50 text-pink-700 border border-pink-200">
                            Dana Talangan
                          </span>
                        )}
                        <span className="text-[11px] text-slate-400 font-medium">
                          {req.tanggalPengajuan || req.tanggal || '-'}
                        </span>
                      </div>
                      <div>{renderStatusBadge(req.status, req.userEmail)}</div>
                    </div>

                    {/* Subordinate info & Site */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs pt-1 border-t border-slate-100">
                      <div>
                        <span className="text-[10px] font-semibold text-slate-400 block uppercase">Pemohon:</span>
                        <span className="font-bold text-slate-800">{reqName}</span>
                        <span className="text-slate-500 text-[11px] block">{req.userEmail}</span>
                        {divisiText && (
                          <span className="text-[10px] text-slate-400 font-medium block">{divisiText}</span>
                        )}
                      </div>
                      <div>
                        <span className="text-[10px] font-semibold text-slate-400 block uppercase">Lokasi / Site:</span>
                        <span className="font-semibold text-slate-700">{req.siteName || req.siteId || '-'}</span>
                        {req.siteId && req.siteName && req.siteId !== req.siteName && (
                          <span className="text-[10px] text-slate-400 block">({req.siteId})</span>
                        )}
                      </div>
                    </div>

                    {/* Keterangan & Nominal */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-slate-50/80 p-2.5 rounded-xl border border-slate-100 mt-1">
                      <div className="flex-1">
                        <span className="text-[10px] font-semibold text-slate-400 block uppercase">Keterangan:</span>
                        <p className="text-xs text-slate-700 font-medium line-clamp-2">
                          {req.keterangan || '-'}
                        </p>
                      </div>
                      <div className="text-left sm:text-right shrink-0">
                        <span className="text-[10px] font-semibold text-slate-400 block uppercase">Estimasi / Nominal:</span>
                        <span className="text-sm font-display font-bold text-indigo-600">
                          {formatIDR(nominal)}
                        </span>
                      </div>
                    </div>

                    {/* Collapsible Timeline Toggle & Component */}
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedManagerTimelines(prev => ({
                            ...prev,
                            [req.id]: !isExpanded
                          }));
                        }}
                        className="w-full flex items-center justify-between px-3 py-1.5 bg-slate-100/80 hover:bg-indigo-50/80 border border-slate-200/80 rounded-xl text-xs font-bold text-slate-700 hover:text-indigo-700 transition-all cursor-pointer group shadow-2xs"
                      >
                        <span className="flex items-center gap-1.5 text-[11px] font-bold tracking-wide text-slate-700 group-hover:text-indigo-700">
                          <Clock className="w-3.5 h-3.5 text-indigo-600" />
                          <span>Timeline Proses Pengajuan</span>
                        </span>
                        <span className="flex items-center text-indigo-600">
                          {isExpanded ? (
                            <ChevronUp className="w-4 h-4 text-indigo-600" />
                          ) : (
                            <ChevronDown className="w-4 h-4 text-indigo-600" />
                          )}
                        </span>
                      </button>
                      {isExpanded && (
                        <Suspense
                          fallback={
                            <div className="mt-1 p-3 rounded-xl bg-slate-50 border border-slate-200 text-[11px] text-slate-400 text-center animate-pulse">
                              Memuat timeline...
                            </div>
                          }
                        >
                          <OP_TimeLine
                            request={req}
                            histories={histories}
                            usageItems={usageItems}
                            profiles={profiles}
                            theme="light"
                            className="mt-1 animate-fade-in"
                          />
                        </Suspense>
                      )}
                    </div>
                  </div>
                );
              })}

              {remainingCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl px-3.5 py-2.5 text-[11px] text-slate-600">
                  <span>
                    Menampilkan <strong className="text-slate-800">{visibleRequests.length}</strong> dari{' '}
                    <strong className="text-indigo-700">{subActiveRequestsFiltered.length}</strong> UID aktif
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleCount(prev => prev + LOAD_MORE_STEP)}
                    className="px-3 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold text-[11px] border border-indigo-200/80 transition-colors cursor-pointer"
                  >
                    Tampilkan {Math.min(LOAD_MORE_STEP, remainingCount)} Lainnya (sisa {remainingCount})
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold text-xs transition-all cursor-pointer"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>
  );
};
