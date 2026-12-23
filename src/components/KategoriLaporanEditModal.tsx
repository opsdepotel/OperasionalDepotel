/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { KategoriLaporanRow } from '../types';
import { STANDARD_EXPENSE_CATEGORIES } from '../lib/expenseCategoryRules';
import { saveManualKategoriLaporan } from '../lib/kategoriLaporanClient';
import { useBackHandler } from '../hooks/useBackHandler';
import { Loader2, Plus, Save, Sparkles, Trash2, X } from 'lucide-react';

export interface EditableDraftEntry {
  key: string;
  keterangan: string;
  kategori: string;
  nominal: string;
}

export interface KategoriEditGroupState {
  itemId: string;
  requestUid: string;
  tanggal: string;
  expectedNominal: number;
  originalKeterangan: string;
  mode?: 'MANUAL' | 'AI_REVIEW';
  subtitleNote?: string;
  entries: EditableDraftEntry[];
}

interface KategoriLaporanEditModalProps {
  editingGroup: KategoriEditGroupState | null;
  spreadsheetId?: string | null;
  formatIDR: (num: any) => string;
  onClose: () => void;
  onSaved: (itemId: string, updatedRows: KategoriLaporanRow[]) => void;
}

export const KategoriLaporanEditModal: React.FC<KategoriLaporanEditModalProps> = ({
  editingGroup,
  spreadsheetId,
  formatIDR,
  onClose,
  onSaved
}) => {
  const [draftGroup, setDraftGroup] = useState<KategoriEditGroupState | null>(editingGroup);
  const [hasUserEdited, setHasUserEdited] = useState(false);
  const [isSavingManual, setIsSavingManual] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);

  useEffect(() => {
    setDraftGroup(editingGroup);
    setHasUserEdited(false);
    setManualError(null);
  }, [editingGroup]);

  useBackHandler(
    Boolean(draftGroup),
    () => {
      if (!isSavingManual) onClose();
    },
    'kategori-laporan-edit-modal'
  );

  if (!draftGroup) return null;

  const isAiReview = draftGroup.mode === 'AI_REVIEW';
  const editingTotal = draftGroup.entries.reduce(
    (s, e) => s + Math.max(0, Math.round(Number(String(e.nominal).replace(/[^\d]/g, '')) || 0)),
    0
  );
  const editingDiff = draftGroup.expectedNominal - editingTotal;

  const updateDraftEntries = (
    updater: (prevEntries: EditableDraftEntry[]) => EditableDraftEntry[]
  ) => {
    setHasUserEdited(true);
    setDraftGroup(prev => (prev ? { ...prev, entries: updater(prev.entries) } : null));
  };

  const handleSaveManual = async () => {
    setManualError(null);

    const parsedEntries = draftGroup.entries
      .map(e => ({
        keterangan: e.keterangan.trim() || '-',
        kategori: e.kategori || 'Lainnya',
        nominal: Math.max(0, Math.round(Number(String(e.nominal).replace(/[^\d]/g, '')) || 0))
      }))
      .filter(e => e.nominal > 0);

    if (parsedEntries.length === 0) {
      setManualError('Minimal satu rincian kategori harus memiliki nominal lebih dari Rp 0.');
      return;
    }

    const saveSumber: 'AI_FOTO' | 'MANUAL' =
      isAiReview && !hasUserEdited ? 'AI_FOTO' : 'MANUAL';

    setIsSavingManual(true);
    try {
      const updatedRows = await saveManualKategoriLaporan({
        spreadsheetId: spreadsheetId || undefined,
        itemId: draftGroup.itemId,
        requestUid: draftGroup.requestUid,
        tanggalPenggunaan: draftGroup.tanggal,
        itemNominal: draftGroup.expectedNominal,
        sumber: saveSumber,
        entries: parsedEntries
      });

      onSaved(draftGroup.itemId, updatedRows);
      onClose();
    } catch (err: any) {
      setManualError(err?.message || 'Gagal menyimpan perubahan kategori.');
    } finally {
      setIsSavingManual(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-900/65 backdrop-blur-xs p-3 sm:p-4">
      <div className="bg-white w-full max-w-2xl rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-900 text-white flex items-center justify-between">
          <div>
            <h3 className="font-display font-bold text-sm flex items-center gap-2">
              {isAiReview && <Sparkles className="w-4 h-4 text-indigo-300 shrink-0" />}
              <span>
                {isAiReview
                  ? 'Konfirmasi / Sesuaikan Kategori Laporan (Hasil AI)'
                  : 'Koreksi / Pecah Kategori Nota'}
              </span>
            </h3>
            <p className="text-[11px] text-slate-300 font-mono mt-0.5">
              {draftGroup.requestUid} · {draftGroup.itemId}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              if (!isSavingManual) onClose();
            }}
            className="p-1.5 rounded-lg hover:bg-white/10 text-slate-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 sm:p-5 overflow-y-auto space-y-3.5">
          {isAiReview && (
            <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-900 text-xs flex items-start gap-2">
              <Sparkles className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-bold">Isian otomatis sesuai pembacaan nota AI</p>
                <p className="text-[11px] text-indigo-800">
                  {draftGroup.subtitleNote ||
                    'Anda bisa langsung klik Simpan Hasil AI, atau ubah kategori/nominal/keterangan terlebih dahulu sebelum menyimpan ke sheet KategoriLaporan.'}
                </p>
              </div>
            </div>
          )}

          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Nominal Nota di Sheet Laporan:</span>
              <span className="font-bold text-slate-900 tabular-nums">
                {formatIDR(draftGroup.expectedNominal)}
              </span>
            </div>
            {draftGroup.originalKeterangan && (
              <div className="text-[11px] text-slate-600">
                Keterangan asli: <span className="font-medium">{draftGroup.originalKeterangan}</span>
              </div>
            )}
          </div>

          {manualError && (
            <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs">
              {manualError}
            </div>
          )}

          <div className="space-y-2.5">
            {draftGroup.entries.map((entry, idx) => (
              <div
                key={entry.key}
                className="p-3 rounded-xl border border-slate-200 bg-white space-y-2"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-slate-500">
                    Baris #{idx + 1}
                  </span>
                  {draftGroup.entries.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        updateDraftEntries(entries => entries.filter(e => e.key !== entry.key))
                      }
                      className="text-rose-600 hover:text-rose-800 text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Hapus</span>
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] font-bold text-slate-500 mb-1">
                      Kategori
                    </label>
                    <select
                      value={entry.kategori}
                      onChange={e => {
                        const val = e.target.value;
                        updateDraftEntries(entries =>
                          entries.map(it =>
                            it.key === entry.key ? { ...it, kategori: val } : it
                          )
                        );
                      }}
                      className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200"
                    >
                      {STANDARD_EXPENSE_CATEGORIES.map(c => (
                        <option key={c.code} value={c.label}>
                          {c.label}
                        </option>
                      ))}
                      <option value="Lainnya">Lainnya</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[10px] font-bold text-slate-500 mb-1">
                      Nominal (Rp)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={entry.nominal}
                      onChange={e => {
                        const val = e.target.value;
                        updateDraftEntries(entries =>
                          entries.map(it =>
                            it.key === entry.key ? { ...it, nominal: val } : it
                          )
                        );
                      }}
                      className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 tabular-nums"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-1">
                    Keterangan Rincian
                  </label>
                  <input
                    type="text"
                    value={entry.keterangan}
                    onChange={e => {
                      const val = e.target.value;
                      updateDraftEntries(entries =>
                        entries.map(it =>
                          it.key === entry.key ? { ...it, keterangan: val } : it
                        )
                      );
                    }}
                    placeholder="Misal: Toll Jakarta-Bekasi"
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200"
                  />
                </div>
              </div>
            ))}
          </div>

          <button
            type="button"
            onClick={() =>
              updateDraftEntries(entries => [
                ...entries,
                {
                  key: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  keterangan: '',
                  kategori: STANDARD_EXPENSE_CATEGORIES[1]?.label || 'Toll',
                  nominal: editingDiff > 0 ? String(editingDiff) : '0'
                }
              ])
            }
            className="w-full py-2 rounded-xl border border-dashed border-indigo-300 text-indigo-700 hover:bg-indigo-50 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Tambah Baris Kategori</span>
          </button>

          <div
            className={`p-3 rounded-xl border text-xs flex items-center justify-between ${
              Math.abs(editingDiff) <= 100
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-amber-50 border-amber-200 text-amber-800'
            }`}
          >
            <span>
              Total Rincian: <strong>{formatIDR(editingTotal)}</strong>
            </span>
            <span>
              Selisih: <strong>{formatIDR(editingDiff)}</strong>
            </span>
          </div>
        </div>

        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              if (!isSavingManual) onClose();
            }}
            className="px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 text-xs font-semibold cursor-pointer"
          >
            {isAiReview ? 'Lewati / Batal' : 'Batal'}
          </button>
          <button
            type="button"
            onClick={() => void handleSaveManual()}
            disabled={isSavingManual}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {isSavingManual ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Menyimpan...</span>
              </>
            ) : (
              <>
                <Save className="w-3.5 h-3.5" />
                <span>
                  {isAiReview && !hasUserEdited
                    ? 'Simpan Hasil AI ke KategoriLaporan'
                    : 'Simpan Penyesuaian Kategori'}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
