"use client";

import { parseVerifyPath } from "@veritag/sdk";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  isScanMuted,
  playScanSuccessFeedback,
  toggleScanMuted,
} from "@/lib/feedback";
import { enqueueOfflineScan } from "@/lib/offline-queue";

/** Filters a list of media devices to only video input (camera) devices. */
export function filterVideoInputDevices(devices: MediaDeviceInfo[]): MediaDeviceInfo[] {
  return devices.filter((d) => d.kind === "videoinput");
}

/** Detects whether a media stream track supports the torch (flashlight) capability. */
export function detectTorchCapability(track: MediaStreamTrack | undefined): boolean {
  if (!track || typeof track.getCapabilities !== "function") return false;
  const caps = track.getCapabilities();
  return Boolean((caps as unknown as { torch?: boolean }).torch);
}

export interface ZoomCapability {
  supported: boolean;
  min: number;
  max: number;
  step: number;
  current: number;
}

/** Detects whether a media stream track supports optical/digital zoom. */
export function detectZoomCapability(track: MediaStreamTrack | undefined): ZoomCapability {
  if (!track || typeof track.getCapabilities !== "function") {
    return { supported: false, min: 1, max: 1, step: 0.1, current: 1 };
  }
  const caps = track.getCapabilities() as unknown as {
    zoom?: { min?: number; max?: number; step?: number };
  };
  if (!caps.zoom || typeof caps.zoom.min !== "number" || typeof caps.zoom.max !== "number") {
    return { supported: false, min: 1, max: 1, step: 0.1, current: 1 };
  }
  const settings =
    typeof track.getSettings === "function"
      ? (track.getSettings() as unknown as { zoom?: number })
      : {};
  const min = caps.zoom.min;
  const max = caps.zoom.max;
  const step = caps.zoom.step && caps.zoom.step > 0 ? caps.zoom.step : 0.1;
  const current = typeof settings.zoom === "number" ? settings.zoom : min;
  return {
    supported: max > min,
    min,
    max,
    step,
    current,
  };
}

/**
 * Parses a raw QR payload (Veritag `/v/:brand/:batch/:serial` or GS1 Digital Link
 * `/01/:gtin/21/:serial`) into an internal app route, preserving any `#s=...` hash.
 */
export function parseQrRoute(rawPayload: string): string | null {
  const trimmed = rawPayload.trim();
  if (!trimmed) return null;

  try {
    const url = trimmed.startsWith("http")
      ? new URL(trimmed)
      : new URL(trimmed, "https://veritag.local");
    const hashSuffix = url.hash ? url.hash : "";

    const parsed = parseVerifyPath(url.pathname);
    if (parsed) {
      return `/v/${encodeURIComponent(parsed.brand)}/${encodeURIComponent(parsed.batch)}/${encodeURIComponent(parsed.serial)}${hashSuffix}`;
    }

    const gs1Match = url.pathname.match(/^\/01\/([^/]+)\/21\/([^/]+)\/?$/);
    if (gs1Match?.[1] && gs1Match?.[2]) {
      const gtin = decodeURIComponent(gs1Match[1]);
      const serial = decodeURIComponent(gs1Match[2]);
      return `/01/${encodeURIComponent(gtin)}/21/${encodeURIComponent(serial)}${hashSuffix}`;
    }
  } catch {
    return null;
  }

  return null;
}

/** Formats a user-friendly error message for camera access failures. */
export function formatCameraError(err: unknown): string {
  if (err instanceof DOMException) {
    switch (err.name) {
      case "NotAllowedError":
        return "Camera permission denied. Please allow camera access in your browser settings, then try again.";
      case "NotFoundError":
        return "No camera found on this device. Paste the QR URL or upload an SVG label instead.";
      case "NotReadableError":
        return "Camera is in use by another application. Close it and try again.";
      case "OverconstrainedError":
        return "Selected camera is not available. Try a different camera or use the default.";
      default:
        return `Camera error: ${err.message}. Try pasting the QR URL below.`;
    }
  }
  return "Unable to access camera. Try pasting the QR URL or uploading an SVG label.";
}

export function QrScanner() {
  const router = useRouter();
  const [pasteInput, setPasteInput] = useState("");
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanAnnouncement, setScanAnnouncement] = useState<string>("");
  const [cameraActive, setCameraActive] = useState(false);
  const [scannerMode, setScannerMode] = useState<"native" | "software" | null>(null);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | undefined>(undefined);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomCapability, setZoomCapability] = useState<ZoomCapability>({
    supported: false,
    min: 1,
    max: 1,
    step: 0.1,
    current: 1,
  });
  const [zoomLevel, setZoomLevel] = useState(1);
  const [muted, setMuted] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    setMuted(isScanMuted());
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      handleStopCamera();
    };
  }, []);

  function routeFromQrPayload(rawPayload: string): boolean {
    setScanError(null);
    const targetRoute = parseQrRoute(rawPayload);
    if (targetRoute) {
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        void enqueueOfflineScan(targetRoute);
      }
      router.push(targetRoute);
      return true;
    }
    setScanError("QR payload does not match /v/:brand/:batch/:serial or /01/:gtin/21/:serial format");
    return false;
  }

  async function enumerateVideoDevices(): Promise<MediaDeviceInfo[]> {
    if (typeof window === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return filterVideoInputDevices(devices);
    } catch {
      return [];
    }
  }

  async function handleStartCamera(targetDeviceId?: string) {
    setScanError(null);
    if (typeof window === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setScanError("Camera access is not available in this browser.");
      return;
    }

    // Stop any previously active stream before opening a new one.
    if (streamRef.current) {
      handleStopCamera();
    }

    try {
      const constraints: MediaStreamConstraints = targetDeviceId
        ? { video: { deviceId: { exact: targetDeviceId } } }
        : { video: { facingMode: "environment" } };

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      streamRef.current = stream;
      setCameraActive(true);
      setScanAnnouncement("Camera QR scanner started.");

      const videoTrack =
        typeof stream.getVideoTracks === "function"
          ? stream.getVideoTracks()[0]
          : stream.getTracks()[0];
      setTorchSupported(detectTorchCapability(videoTrack));
      setTorchOn(false);

      const zoom = detectZoomCapability(videoTrack);
      setZoomCapability(zoom);
      setZoomLevel(zoom.current);

      const devices = await enumerateVideoDevices();
      setVideoDevices(devices);
      if (targetDeviceId) {
        setSelectedDeviceId(targetDeviceId);
      } else {
        const activeId =
          videoTrack && typeof videoTrack.getSettings === "function"
            ? videoTrack.getSettings().deviceId
            : undefined;
        if (activeId) {
          setSelectedDeviceId(activeId);
        } else if (devices[0]?.deviceId) {
          setSelectedDeviceId(devices[0].deviceId);
        }
      }

      if (!videoRef.current) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      if (!isMountedRef.current) return;

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      if (!isMountedRef.current) return;

      const BarcodeDetectorCtor = (
        window as unknown as {
          BarcodeDetector?: new (opts: { formats: string[] }) => {
            detect: (source: HTMLVideoElement) => Promise<Array<{ rawValue?: string }>>;
          };
        }
      ).BarcodeDetector;

      if (BarcodeDetectorCtor && videoRef.current) {
        setScannerMode("native");
        setScanAnnouncement("Camera QR scanner started. Scanning...");
        const detector = new BarcodeDetectorCtor({ formats: ["qr_code"] });
        scanIntervalRef.current = setInterval(async () => {
          if (!videoRef.current || !streamRef.current) {
            if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
            return;
          }
          try {
            const codes = await detector.detect(videoRef.current);
            const firstVal = codes[0]?.rawValue;
            if (firstVal) {
              if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
              handleStopCamera();
              playScanSuccessFeedback();
              routeFromQrPayload(firstVal);
            }
          } catch {
            // Continue scanning frames
          }
        }, 400);
      } else if (videoRef.current) {
        setScannerMode("software");
        setScanAnnouncement("Software QR fallback active.");
        const { default: jsQR } = await import("jsqr");
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          scanIntervalRef.current = setInterval(() => {
            if (!videoRef.current || !streamRef.current) {
              if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
              return;
            }
            const width = videoRef.current.videoWidth || 320;
            const height = videoRef.current.videoHeight || 240;
            if (width === 0 || height === 0) return;
            canvas.width = width;
            canvas.height = height;
            ctx.drawImage(videoRef.current, 0, 0, width, height);
            try {
              const imageData = ctx.getImageData(0, 0, width, height);
              const code = jsQR(imageData.data, imageData.width, imageData.height);
              if (code?.data) {
                if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
                handleStopCamera();
                playScanSuccessFeedback();
                routeFromQrPayload(code.data);
              }
            } catch {
              // Continue scanning frames
            }
          }, 250);
        }
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      setScanError(formatCameraError(err));
    }
  }

  function handleStopCamera() {
    if (scanIntervalRef.current) {
      clearInterval(scanIntervalRef.current);
      scanIntervalRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setTorchOn(false);
    setTorchSupported(false);
    setZoomCapability({ supported: false, min: 1, max: 1, step: 0.1, current: 1 });
    setCameraActive(false);
    setScannerMode(null);
    setScanAnnouncement("Camera QR scanner stopped.");
  }

  async function handleToggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== "function") return;
    const nextTorch = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: nextTorch }],
      } as unknown as MediaTrackConstraints);
      setTorchOn(nextTorch);
    } catch {
      setScanError("Unable to toggle flashlight on this camera.");
    }
  }

  async function handleZoomChange(nextZoom: number) {
    setZoomLevel(nextZoom);
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== "function") return;
    try {
      await track.applyConstraints({
        advanced: [{ zoom: nextZoom }],
      } as unknown as MediaTrackConstraints);
    } catch {
      // Ignore unsupported zoom constraint errors during drag
    }
  }

  async function handleSvgUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const match = text.match(/data-qr-payload="([^"]+)"/);
    if (match?.[1]) {
      const decoded = match[1]
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">");
      playScanSuccessFeedback();
      routeFromQrPayload(decoded);
      return;
    }
    setScanError("Uploaded file did not contain a recognizable Veritag QR payload.");
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">
          QR Tag Scanner (Camera, File, or URL)
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setMuted(toggleScanMuted())}
            aria-label={muted ? "Unmute scan sound" : "Mute scan sound"}
            className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            {muted ? "🔇" : "🔊"}
          </button>

          {!cameraActive ? (
            <button
              type="button"
              onClick={() => void handleStartCamera()}
              aria-label="Open camera QR scanner"
              className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              Open Camera Scanner
            </button>
          ) : (
            <button
              type="button"
              onClick={handleStopCamera}
              aria-label="Stop camera QR scanner"
              className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
            >
              Stop Camera
            </button>
          )}
        </div>
      </div>

      {cameraActive && (
        <div className="space-y-2">
          <div className="relative overflow-hidden rounded-lg bg-black">
            <video
              ref={videoRef}
              aria-label="Live QR code camera preview"
              className="h-44 w-full object-cover"
              muted
              playsInline
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
            >
              <div className="h-28 w-28 rounded-xl border-2 border-emerald-400/85 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
            </div>
            <div className="absolute bottom-2 left-2 rounded-md bg-slate-900/80 px-2 py-0.5 text-[11px] font-medium text-white">
              {scannerMode === "software" ? "Software QR fallback active" : "Scanning..."}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {videoDevices.length > 0 && (
              <select
                aria-label="Select camera"
                value={selectedDeviceId ?? ""}
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) void handleStartCamera(id);
                }}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              >
                {videoDevices.map((device, idx) => (
                  <option key={device.deviceId || idx} value={device.deviceId}>
                    {device.label || `Camera ${idx + 1}`}
                  </option>
                ))}
              </select>
            )}

            {torchSupported && (
              <button
                type="button"
                onClick={() => void handleToggleTorch()}
                aria-label={torchOn ? "Turn off flashlight" : "Turn on flashlight"}
                aria-pressed={torchOn}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition ${
                  torchOn
                    ? "border-amber-400 bg-amber-100 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                }`}
              >
                {torchOn ? "Torch On" : "Torch Off"}
              </button>
            )}

            {zoomCapability.supported && (
              <label className="flex flex-1 items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <span className="shrink-0 font-medium">Zoom</span>
                <input
                  type="range"
                  aria-label="Camera zoom"
                  min={zoomCapability.min}
                  max={zoomCapability.max}
                  step={zoomCapability.step}
                  value={zoomLevel}
                  onChange={(e) => void handleZoomChange(Number(e.target.value))}
                  className="w-full accent-blue-600"
                />
                <span className="w-9 text-right font-mono text-[11px]">
                  {zoomLevel.toFixed(1)}x
                </span>
              </label>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          type="text"
          aria-label="QR payload URL"
          placeholder="Paste QR URL (/v/G.../batch/serial#s=... or /01/gtin/21/serial)"
          value={pasteInput}
          onChange={(e) => setPasteInput(e.target.value)}
          className="min-w-0 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
        />
        <button
          type="button"
          onClick={() => routeFromQrPayload(pasteInput)}
          aria-label="Parse pasted QR URL"
          className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
        >
          Parse QR
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400">
        <span>Or inspect an exported Veritag SVG label:</span>
        <label className="cursor-pointer font-semibold text-blue-700 hover:underline dark:text-blue-400">
          Upload QR SVG
          <input
            type="file"
            accept=".svg,image/svg+xml"
            aria-label="Upload QR SVG label file"
            onChange={handleSvgUpload}
            className="sr-only"
          />
        </label>
      </div>

      <div role="status" aria-live="polite" className="sr-only">
        {scanAnnouncement}
      </div>

      {scanError && (
        <p role="alert" aria-live="polite" className="text-xs font-medium text-red-700 dark:text-red-400">
          {scanError}
        </p>
      )}
    </div>
  );
}
