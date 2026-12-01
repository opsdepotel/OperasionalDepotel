import React, { useState, useEffect } from 'react';
import { ZoomIn, ZoomOut, RotateCcw, RotateCw, RefreshCw } from 'lucide-react';

interface ZoomableImageProps {
  src: string;
  alt: string;
  className?: string;
  maxHeightClass?: string;
  referrerPolicy?: React.HTMLAttributeReferrerPolicy;
  onError?: (e: React.SyntheticEvent<HTMLImageElement, Event>) => void;
  onLoad?: () => void;
  darkTheme?: boolean;
}

export const ZoomableImage: React.FC<ZoomableImageProps> = ({
  src,
  alt,
  className = '',
  maxHeightClass = 'max-h-[55vh]',
  referrerPolicy = 'no-referrer',
  onError,
  onLoad,
  darkTheme = false
}) => {
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [rotation, setRotation] = useState<number>(0);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  useEffect(() => {
    setZoomScale(1);
    setRotation(0);
    setPanOffset({ x: 0, y: 0 });
    setIsDragging(false);
  }, [src]);

  const handleResetZoomPan = () => {
    setZoomScale(1);
    setRotation(0);
    setPanOffset({ x: 0, y: 0 });
    setIsDragging(false);
  };

  const canDrag = zoomScale > 1 || rotation % 180 !== 0;

  const handleMouseDown = (e: React.MouseEvent) => {
    if (!canDrag) return;
    e.preventDefault();
    setIsDragging(true);
    setDragStart({ x: e.clientX - panOffset.x, y: e.clientY - panOffset.y });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDragging || !canDrag) return;
    e.preventDefault();
    setPanOffset({
      x: e.clientX - dragStart.x,
      y: e.clientY - dragStart.y
    });
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (!canDrag || e.touches.length !== 1) return;
    setIsDragging(true);
    setDragStart({
      x: e.touches[0].clientX - panOffset.x,
      y: e.touches[0].clientY - panOffset.y
    });
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!isDragging || !canDrag || e.touches.length !== 1) return;
    setPanOffset({
      x: e.touches[0].clientX - dragStart.x,
      y: e.touches[0].clientY - dragStart.y
    });
  };

  const handleTouchEnd = () => {
    setIsDragging(false);
  };

  const normalizedAngle = ((rotation % 360) + 360) % 360;

  return (
    <div className="flex flex-col items-center w-full relative">
      {/* Zoom & Rotate Controls Toolbar */}
      <div className={`flex items-center gap-1 mb-2 border rounded-xl p-1 shrink-0 z-10 ${
        darkTheme 
          ? 'bg-slate-900 border-slate-800' 
          : 'bg-white border-slate-200 shadow-sm'
      }`}>
        <button
          type="button"
          onClick={() => setZoomScale(prev => {
            const next = Math.max(0.5, Math.round((prev - 0.25) * 100) / 100);
            if (next <= 1 && rotation % 180 === 0) setPanOffset({ x: 0, y: 0 });
            return next;
          })}
          disabled={zoomScale <= 0.5}
          className={`p-1.5 rounded-lg transition-all cursor-pointer ${
            darkTheme 
              ? 'text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-30 disabled:hover:bg-transparent' 
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent'
          }`}
          title="Kecilkan (Zoom Out)"
        >
          <ZoomOut className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={handleResetZoomPan}
          className={`px-2 py-1 text-[11px] font-bold rounded-lg transition-all cursor-pointer min-w-[46px] text-center ${
            darkTheme 
              ? 'text-indigo-400 hover:text-white hover:bg-slate-800' 
              : 'text-indigo-600 hover:text-indigo-800 hover:bg-slate-100'
          }`}
          title="Reset Ukuran & Rotasi (100% / 0°)"
        >
          {Math.round(zoomScale * 100)}%
        </button>

        <button
          type="button"
          onClick={() => setZoomScale(prev => Math.min(3.5, Math.round((prev + 0.25) * 100) / 100))}
          disabled={zoomScale >= 3.5}
          className={`p-1.5 rounded-lg transition-all cursor-pointer ${
            darkTheme 
              ? 'text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-30 disabled:hover:bg-transparent' 
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent'
          }`}
          title="Perbesar (Zoom In)"
        >
          <ZoomIn className="w-4 h-4" />
        </button>

        <div className={`w-px h-4 mx-0.5 ${darkTheme ? 'bg-slate-800' : 'bg-slate-200'}`} />

        <button
          type="button"
          onClick={() => setRotation(prev => prev - 90)}
          className={`p-1.5 rounded-lg transition-all cursor-pointer ${
            darkTheme 
              ? 'text-slate-300 hover:text-white hover:bg-slate-800' 
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
          }`}
          title="Putar Kiri 90° (Anticlockwise)"
        >
          <RotateCcw className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={() => setRotation(prev => prev + 90)}
          className={`p-1.5 rounded-lg transition-all cursor-pointer ${
            darkTheme 
              ? 'text-slate-300 hover:text-white hover:bg-slate-800' 
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
          }`}
          title="Putar Kanan 90° (Clockwise)"
        >
          <RotateCw className="w-4 h-4" />
        </button>

        {normalizedAngle !== 0 && (
          <span
            className={`px-1.5 py-0.5 text-[10px] font-bold rounded-md ${
              darkTheme
                ? 'bg-slate-800 text-amber-400'
                : 'bg-amber-50 text-amber-700 border border-amber-200'
            }`}
            title={`Sudut rotasi saat ini: ${normalizedAngle}°`}
          >
            {normalizedAngle}°
          </span>
        )}

        {(zoomScale !== 1 || panOffset.x !== 0 || panOffset.y !== 0 || normalizedAngle !== 0) && (
          <button
            type="button"
            onClick={handleResetZoomPan}
            className={`p-1.5 text-amber-500 hover:text-amber-600 rounded-lg transition-all cursor-pointer ${
              darkTheme ? 'hover:bg-slate-800' : 'hover:bg-slate-100'
            }`}
            title="Reset Zoom, Rotasi & Posisi Foto"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Image Stage Container */}
      <div
        className="w-full flex justify-center items-center overflow-hidden p-2 relative min-h-[200px] select-none touch-none"
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        <img
          src={src}
          alt={alt}
          title={canDrag ? "Klik & geser untuk menggeser foto. Klik ganda untuk reset." : "Klik ganda (2x) untuk Zoom In / Out"}
          onDragStart={(e) => e.preventDefault()}
          style={{
            transform: `translate3d(${panOffset.x}px, ${panOffset.y}px, 0) scale(${zoomScale}) rotate(${rotation}deg)`,
            transformOrigin: 'center center',
            transition: isDragging ? 'none' : 'transform 0.2s cubic-bezier(0.2, 0, 0, 1)'
          }}
          onDoubleClick={() => {
            if (zoomScale === 1 && normalizedAngle === 0) {
              setZoomScale(2);
            } else {
              handleResetZoomPan();
            }
          }}
          className={`max-w-full ${maxHeightClass} w-auto h-auto object-contain rounded-xl shadow-sm transition-opacity duration-300 ${
            canDrag ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
          } ${className}`}
          referrerPolicy={referrerPolicy}
          onError={onError}
          onLoad={onLoad}
        />
      </div>
    </div>
  );
};
