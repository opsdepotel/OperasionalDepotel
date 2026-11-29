/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Component } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';

interface AppErrorBoundaryProps {
  children: React.ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  errorDetail: string;
}

export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  declare props: Readonly<AppErrorBoundaryProps>;
  declare setState: (state: Partial<AppErrorBoundaryState>) => void;
  state: AppErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
    errorDetail: '',
  };

  constructor(props: AppErrorBoundaryProps) {
    super(props);
  }

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    const err = error instanceof Error ? error : new Error(String(error || 'Unknown error'));
    return {
      hasError: true,
      errorMessage: err.message || 'Terjadi kesalahan saat menampilkan halaman.',
      errorDetail: err.name && err.name !== 'Error' ? `${err.name}: ${err.message}` : err.message,
    };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error('[AppErrorBoundary] Uncaught UI render error:', error, errorInfo?.componentStack);
  }

  private handleReload = () => {
    try {
      window.location.reload();
    } catch {
      window.location.href = window.location.href;
    }
  };

  private handleRetry = () => {
    this.setState({
      hasError: false,
      errorMessage: '',
      errorDetail: '',
    });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-lg p-6 space-y-4 text-center">
          <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto">
            <AlertTriangle className="w-6 h-6" />
          </div>

          <div className="space-y-1.5">
            <h1 className="text-base font-extrabold text-slate-900">
              Terjadi Kendala Tampilan
            </h1>
            <p className="text-xs text-slate-600 leading-relaxed">
              Aplikasi mengalami gangguan sementara saat memproses tampilan. Data akun dan laporan yang tersimpan di perangkat tetap aman.
            </p>
          </div>

          {this.state.errorDetail && (
            <div className="text-left bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-1">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Detail Pesan Error
              </p>
              <p className="text-[11px] font-mono text-rose-700 break-words leading-snug">
                {this.state.errorDetail}
              </p>
            </div>
          )}

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
            <button
              type="button"
              onClick={this.handleReload}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold transition-colors cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Muat Ulang Aplikasi</span>
            </button>
            <button
              type="button"
              onClick={this.handleRetry}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-colors cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Coba Lanjutkan</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
