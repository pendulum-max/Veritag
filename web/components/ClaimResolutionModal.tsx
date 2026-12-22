"use client";

import { useEffect, useRef, useState } from "react";
import { useFocusTrap } from "@/lib/use-focus-trap";

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
]);

export function encodeBase64Bytes(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function encodeUtf8Base64(text: string): string {
  return encodeBase64Bytes(new TextEncoder().encode(text));
}

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface ClaimAttachment {
  fileName: string;
  mime: "application/pdf" | "image/png" | "image/jpeg";
  size: number;
  sha256: string;
  contentBase64: string;
}

export type ClaimOutcome =
  | "Approved"
  | "Rejected"
  | "PartiallyCovered"
  | "RepairCompleted"
  | "Replaced";

export const RESOLUTION_OUTCOMES: ReadonlyArray<{
  value: ClaimOutcome;
  label: string;
  description: string;
}> = [
  {
    value: "Approved",
    label: "Approved",
    description: "Full warranty coverage approved for service.",
  },
  {
    value: "Rejected",
    label: "Rejected",
    description: "Claim denied (out of warranty, tampering, or excluded damage).",
  },
  {
    value: "PartiallyCovered",
    label: "PartiallyCovered",
    description: "Partial warranty coverage approved; customer responsible for balance.",
  },
  {
    value: "RepairCompleted",
    label: "RepairCompleted",
    description: "Authorized repair completed and unit returned to service.",
  },
  {
    value: "Replaced",
    label: "Replaced",
    description: "Unit replaced under warranty (retires original unit on-chain).",
  },
];

export interface ServiceClaimItem {
  claimId: number;
  unitId: string;
  brandDomain: string;
  serialNumber?: string;
  customerEmail?: string;
  warrantyValid?: boolean;
  filedDate: string;
  outcome: "Pending" | ClaimOutcome | "Repaired";
  reportHash: string;
}

export interface ClaimResolutionPayload {
  claimId: number;
  unitId: string;
  outcome: ClaimOutcome;
  technicianNotes: string;
  replacementPartSerials: string[];
  attachment?: ClaimAttachment;
}

export function parseReplacementSerials(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function buildDiagnosticReportText(payload: ClaimResolutionPayload): string {
  const lines = [
    `Veritag Authorized Service Diagnostic Report`,
    `Claim ID: #${payload.claimId}`,
    `Unit ID: ${payload.unitId}`,
    `Outcome: ${payload.outcome}`,
    `Technician Notes: ${payload.technicianNotes.trim() || "No additional notes provided."}`,
  ];
  if (payload.replacementPartSerials.length > 0) {
    lines.push(`Replacement Part Serials: ${payload.replacementPartSerials.join(", ")}`);
  }
  if (payload.attachment) {
    lines.push(
      `Diagnostic Attachment: ${payload.attachment.fileName} (${payload.attachment.mime}, SHA-256: ${payload.attachment.sha256})`,
    );
  }
  return lines.join("\n");
}

export interface ClaimResolutionModalProps {
  claim: ServiceClaimItem;
  isSubmitting?: boolean;
  onClose: () => void;
  onResolve: (payload: ClaimResolutionPayload) => Promise<void> | void;
}

export function ClaimResolutionModal({
  claim,
  isSubmitting = false,
  onClose,
  onResolve,
}: ClaimResolutionModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [outcome, setOutcome] = useState<ClaimOutcome>("Approved");
  const [technicianNotes, setTechnicianNotes] = useState("");
  const [replacementSerialsInput, setReplacementSerialsInput] = useState("");
  const [attachment, setAttachment] = useState<ClaimAttachment | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  function clearAttachment() {
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
    }
    setPreviewUrl(null);
    setAttachment(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  async function processAttachmentFile(file: File) {
    if (!ALLOWED_ATTACHMENT_MIMES.has(file.type)) {
      setValidationError("Only PDF, PNG, and JPEG attachments are supported.");
      return;
    }
    if (file.size === 0 || file.size > MAX_ATTACHMENT_BYTES) {
      setValidationError("Attachment size must be between 1 byte and 10 MB.");
      return;
    }

    setValidationError(null);
    const buffer = await file.arrayBuffer();
    const sha256 = await computeSha256Hex(buffer);
    const contentBase64 = encodeBase64Bytes(new Uint8Array(buffer));

    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
    }
    const nextPreview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
    setPreviewUrl(nextPreview);
    setAttachment({
      fileName: file.name,
      mime: file.type as ClaimAttachment["mime"],
      size: file.size,
      sha256,
      contentBase64,
    });
  }

  useFocusTrap(true, dialogRef, onClose);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!technicianNotes.trim()) {
      setValidationError("Technician diagnosis notes are required before resolving a claim.");
      return;
    }
    setValidationError(null);
    await onResolve({
      claimId: claim.claimId,
      unitId: claim.unitId,
      outcome,
      technicianNotes: technicianNotes.trim(),
      replacementPartSerials: parseReplacementSerials(replacementSerialsInput),
      ...(attachment ? { attachment } : {}),
    });
  }

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="claim-resolution-title"
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:items-center"
    >
      <div className="my-auto w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-5 shadow-xl space-y-5 sm:p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <span className="text-xs font-semibold uppercase tracking-wide text-blue-600">
              Claim #{claim.claimId} · {claim.brandDomain}
            </span>
            <h2 id="claim-resolution-title" className="mt-1 text-lg font-bold text-slate-900">
              Inspect &amp; Resolve Warranty Claim
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          >
            ✕
          </button>
        </div>

        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-slate-600">On-Chain Warranty Status</span>
            <span
              className={`rounded-full px-2.5 py-0.5 font-semibold ${
                claim.warrantyValid === false
                  ? "bg-red-100 text-red-700"
                  : "bg-emerald-100 text-emerald-700"
              }`}
            >
              {claim.warrantyValid === false ? "Expired / Invalid" : "Verified Active"}
            </span>
          </div>
          <p className="break-all font-mono text-slate-600">Unit: {claim.unitId}</p>
          {claim.serialNumber && (
            <p className="text-slate-600">Serial: {claim.serialNumber}</p>
          )}
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div>
            <label
              htmlFor="claim-outcome-select"
              className="block text-xs font-semibold text-slate-700"
            >
              Resolution Outcome
            </label>
            <select
              id="claim-outcome-select"
              value={outcome}
              onChange={(e) => setOutcome(e.target.value as ClaimOutcome)}
              className="mt-1.5 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900"
            >
              {RESOLUTION_OUTCOMES.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-slate-500">
              {RESOLUTION_OUTCOMES.find((opt) => opt.value === outcome)?.description}
            </p>
          </div>

          <div>
            <label
              htmlFor="technician-notes"
              className="block text-xs font-semibold text-slate-700"
            >
              Technician Assessment &amp; Diagnosis Notes
            </label>
            <textarea
              id="technician-notes"
              rows={4}
              value={technicianNotes}
              onChange={(e) => setTechnicianNotes(e.target.value)}
              placeholder="Document inspection findings, root cause, and warranty verification details..."
              className="mt-1.5 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900"
            />
          </div>

          <div>
            <label
              htmlFor="replacement-part-serials"
              className="block text-xs font-semibold text-slate-700"
            >
              Replacement Part Serial Numbers (optional, comma or newline separated)
            </label>
            <textarea
              id="replacement-part-serials"
              rows={2}
              value={replacementSerialsInput}
              onChange={(e) => setReplacementSerialsInput(e.target.value)}
              placeholder="e.g. PART-MVT-9912, PART-SEAL-4401"
              className="mt-1.5 w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
            />
          </div>

          <div>
            <label
              htmlFor="diagnostic-attachment-input"
              className="block text-xs font-semibold text-slate-700"
            >
              Diagnostic Attachment (optional: PDF, PNG, JPEG up to 10 MB)
            </label>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) {
                  void processAttachmentFile(dropped);
                }
              }}
              className={`mt-1.5 rounded-xl border-2 border-dashed p-3.5 text-center transition ${
                isDragging
                  ? "border-blue-500 bg-blue-50"
                  : "border-slate-300 bg-slate-50 hover:border-slate-400"
              }`}
            >
              <input
                ref={fileInputRef}
                id="diagnostic-attachment-input"
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                onChange={(e) => {
                  const selected = e.target.files?.[0];
                  if (selected) {
                    void processAttachmentFile(selected);
                  }
                }}
                className="sr-only"
              />
              {!attachment ? (
                <div className="space-y-1">
                  <p className="text-xs text-slate-600">
                    Drag &amp; drop a diagnostic PDF or inspection photo, or{" "}
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="font-semibold text-blue-600 hover:underline"
                    >
                      browse files
                    </button>
                  </p>
                  <p className="text-[11px] text-slate-400">PDF, PNG, JPEG · Max 10 MB</p>
                </div>
              ) : (
                <div className="flex items-start gap-3 text-left">
                  {previewUrl ? (
                    <img
                      src={previewUrl}
                      alt={attachment.fileName}
                      className="h-14 w-14 shrink-0 rounded-lg border border-slate-200 object-cover"
                    />
                  ) : (
                    <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-xs font-bold text-rose-700">
                      PDF
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="truncate text-xs font-semibold text-slate-800">
                      {attachment.fileName}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {attachment.mime} · {(attachment.size / 1024).toFixed(1)} KB
                    </p>
                    <p className="break-all font-mono text-[10px] text-slate-600">
                      SHA-256: {attachment.sha256}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={clearAttachment}
                    className="rounded-lg px-2 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50"
                  >
                    Remove
                  </button>
                </div>
              )}
            </div>
          </div>

          {validationError && (
            <p role="alert" className="text-xs font-medium text-red-600">
              {validationError}
            </p>
          )}

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {isSubmitting ? "Signing resolve_claim..." : "Sign & Execute resolve_claim"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
