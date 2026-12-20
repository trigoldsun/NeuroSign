import React, { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { AlertCircle, LoaderCircle, RefreshCw } from "lucide-react";
import { Button } from "./ui";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

let cachedFileUrl = "";
let cachedDoc: any = null;

export interface PdfCanvasProps {
  fileUrl: string;
  page: number;
  zoom?: number;
  overlay?: React.ReactNode;
  onDocument?: (numPages: number) => void;
  onRendered?: () => void;
  className?: string;
  compact?: boolean;
}

export function PdfCanvas({ fileUrl, page, zoom = 1, overlay, onDocument, onRendered, className, compact }: PdfCanvasProps) {
  const outerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<any>(null);
  const [width, setWidth] = useState(720);
  const [numPages, setNumPages] = useState(1);
  const [pageSize, setPageSize] = useState({ w: 595, h: 842 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [renderTick, setRenderTick] = useState(0);
  const renderedKeyRef = useRef("");
  const onDocumentRef = useRef(onDocument);
  const onRenderedRef = useRef(onRendered);
  onDocumentRef.current = onDocument;
  onRenderedRef.current = onRendered;

  useEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadedDoc: any = null;
    setLoading(true);
    setError("");
    setDoc(null);
    renderedKeyRef.current = "";
    const load = async () => {
      try {
        if (cachedDoc && cachedFileUrl === fileUrl) {
          loadedDoc = cachedDoc;
        } else {
          if (cachedDoc) {
            try {
              await cachedDoc.destroy();
            } catch {
              /* ignore */
            }
          }
          loadedDoc = await pdfjsLib.getDocument({
            url: fileUrl,
            cMapUrl: "/pdfjs/cmaps/",
            cMapPacked: true,
            standardFontDataUrl: "/pdfjs/standard_fonts/",
            wasmUrl: "/pdfjs/wasm/",
          }).promise;
          cachedDoc = loadedDoc;
          cachedFileUrl = fileUrl;
        }
        if (cancelled) return;
        setDoc(loadedDoc);
        setNumPages(loadedDoc.numPages);
        onDocumentRef.current?.(loadedDoc.numPages);
      } catch (err) {
        if (!cancelled) {
          setError("PDF 加载失败，请检查网络或文件状态");
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [fileUrl, renderTick]);

  useEffect(() => {
    if (!doc) return;
    const safePage = Math.max(1, Math.min(numPages, page));
    let cancelled = false;
    let renderTask: any = null;
    const render = async () => {
      try {
        const pdfPage = await doc.getPage(safePage);
        if (cancelled) return;
        const base = pdfPage.getViewport({ scale: 1 });
        setPageSize({ w: base.width, h: base.height });
        const padding = compact ? 12 : 44;
        const available = Math.max(240, width - padding);
        const fit = available / base.width;
        const scale = Math.max(0.25, Math.min(3.2, fit * zoom));
        const viewport = pdfPage.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx) return;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        // The backing store is dpr times larger than the CSS viewport. Without this
        // transform pdf.js draws at 1x into the top-left corner, leaving blank areas
        // on HiDPI/Retina screens and misaligning the field overlay.
        const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
        renderTask = pdfPage.render({ canvasContext: ctx, viewport, canvas, ...(transform ? { transform } : {}) });
        await renderTask.promise;
        if (cancelled) return;
        setLoading(false);
        const key = `${fileUrl}|${safePage}|${Math.round(viewport.width)}x${Math.round(viewport.height)}`;
        if (renderedKeyRef.current !== key) {
          renderedKeyRef.current = key;
          onRenderedRef.current?.();
        }
      } catch (err: any) {
        if (!cancelled && err?.name !== "RenderingCancelledException") {
          setError("页面渲染失败，请重试");
          setLoading(false);
        }
      }
    };
    void render();
    return () => {
      cancelled = true;
      try {
        renderTask?.cancel?.();
      } catch {
        /* ignore */
      }
    };
  }, [doc, page, numPages, width, zoom, fileUrl, compact]);

  const retry = useCallback(() => {
    if (cachedFileUrl === fileUrl && cachedDoc) {
      cachedDoc.destroy().catch(() => undefined);
      cachedDoc = null;
      cachedFileUrl = "";
    }
    setRenderTick((t) => t + 1);
  }, [fileUrl]);

  const padding = compact ? 12 : 44;
  const baseFit = Math.max(0.25, Math.min(3.2, Math.max(240, width - padding) / pageSize.w));
  const scale = baseFit * zoom;
  const renderW = Math.max(1, Math.round(pageSize.w * scale));
  const renderH = Math.max(1, Math.round(pageSize.h * scale));

  return (
    <div className={`pdf-viewer ${compact ? "is-compact" : ""} ${className || ""}`} ref={outerRef}>
      {error ? (
        <div className="pdf-error">
          <AlertCircle size={22} />
          <p>{error}</p>
          <Button variant="outline" size="sm" icon={<RefreshCw size={14} />} onClick={retry}>
            重新加载
          </Button>
        </div>
      ) : (
        <div className="pdf-paper-shadow" style={{ width: renderW, height: doc ? renderH : 520 }}>
          <div className="pdf-paper" style={{ width: renderW, height: doc ? renderH : 520 }}>
            <canvas ref={canvasRef} aria-label={`文档第 ${page} 页`} />
            {doc ? <div className="pdf-overlay">{overlay}</div> : null}
            {loading ? (
              <div className="pdf-loading">
                <LoaderCircle className="spin" size={22} />
                <span>正在渲染页面…</span>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
