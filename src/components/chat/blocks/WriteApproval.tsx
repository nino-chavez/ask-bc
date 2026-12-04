'use client';

import { useEffect, useRef, useState } from 'react';
import type { WriteState } from '@/lib/write-state';

export interface PreviewRow {
  label: string;
  before?: string;
  after?: string;
}

export interface WritePreview {
  title: string;
  rows: PreviewRow[];
  undo: string;
  irreversible: boolean;
}

export interface WriteApprovalProps {
  toolCallId: string;
  toolName: string;
  state: WriteState;
  /** Plain-language reason from the server, for refused and failed changes. */
  message?: string;
  /** Reads the values the server stored for this change. */
  loadPreview: (toolCallId: string) => Promise<WritePreview | null>;
  onApprove: () => void;
  onDecline: () => void;
}

const FALLBACK_TITLES: Record<string, string> = {
  createCoupon: 'Create a coupon',
  deleteCoupon: 'Delete a coupon',
  updateProductInventory: 'Change stock',
  setProductVisibility: 'Show or hide a product',
  updateProductPrice: 'Change a price',
  createProduct: 'Create a product',
  updateOrderStatus: 'Change an order status',
};

const TONES = {
  neutral: { bar: '#8b8fa3', text: '#525566' },
  attention: { bar: '#d18400', text: '#8a5700' },
  success: { bar: '#0c8a5a', text: '#0a6f49' },
  error: { bar: '#c42a2a', text: '#a82020' },
} as const;

const STATES: Record<WriteState, { label: string; tone: keyof typeof TONES; note?: string }> = {
  preparing: { label: 'Preparing', tone: 'neutral', note: 'Nothing has changed.' },
  waiting: { label: 'Needs your approval', tone: 'attention', note: 'Nothing has changed yet.' },
  running: { label: 'Making the change', tone: 'neutral', note: 'Waiting for BigCommerce to confirm.' },
  applied: { label: 'Done', tone: 'success', note: 'BigCommerce confirmed this change.' },
  refused: { label: 'Not changed', tone: 'error', note: 'Nothing was changed.' },
  failed: { label: 'Not confirmed', tone: 'error', note: 'Check this in your store before trying again.' },
  declined: { label: 'Declined', tone: 'neutral', note: 'Nothing was changed.' },
  'preview-only': { label: 'Preview only', tone: 'neutral', note: 'This card did not change anything.' },
  unknown: { label: 'Result unknown', tone: 'error', note: 'Check this in your store before trying again.' },
};

export default function WriteApproval({
  toolCallId,
  toolName,
  state,
  message,
  loadPreview,
  onApprove,
  onDecline,
}: WriteApprovalProps) {
  const [preview, setPreview] = useState<WritePreview | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState(false);
  const cardRef = useRef<HTMLElement>(null);

  // The server stores the preview before it asks for approval.
  const ready = state !== 'preparing' && state !== 'preview-only';
  useEffect(() => {
    if (!ready) return;
    let live = true;
    setLoadFailed(false);
    loadPreview(toolCallId)
      .then((p) => {
        if (!live) return;
        setPreview(p);
        setLoadFailed(p === null);
      })
      .catch(() => live && setLoadFailed(true));
    return () => {
      live = false;
    };
    // loadPreview changes identity on every render of the chat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolCallId, ready, attempt]);

  // The details load after the chat has scrolled, which can push the buttons
  // out of view on a phone.
  useEffect(() => {
    if (preview && state === 'waiting') cardRef.current?.scrollIntoView({ block: 'nearest' });
  }, [preview, state]);

  const { label, tone, note } = STATES[state];
  const colors = TONES[tone];
  const waiting = state === 'waiting';
  const title = preview?.title ?? FALLBACK_TITLES[toolName] ?? 'Store change';
  const hasBefore = preview?.rows.some((r) => r.before !== undefined) ?? false;
  const hasAfter = preview?.rows.some((r) => r.after !== undefined) ?? false;

  return (
    <section
      ref={cardRef}
      aria-label={title}
      className="tw-my-4 tw-max-w-lg tw-rounded-lg tw-border tw-border-[#d9dce9] tw-bg-white"
      style={{ borderLeftWidth: 4, borderLeftColor: colors.bar }}
    >
      <div className="tw-px-4 tw-pt-3">
        <div role="status" className="tw-text-xs tw-font-semibold" style={{ color: colors.text }}>
          {label}
        </div>
        <h3 className="tw-m-0 tw-mt-0.5 tw-break-words tw-text-base tw-font-semibold tw-text-[#313440]">{title}</h3>
      </div>

      {preview && (
        <table className="tw-mx-4 tw-mt-3 tw-w-[calc(100%-2rem)] tw-border-collapse tw-text-left tw-text-sm">
          {hasBefore && hasAfter && (
            <thead>
              <tr className="tw-text-xs tw-text-[#525566]">
                <td />
                <th scope="col" className="tw-pb-1 tw-pr-3 tw-font-medium">Now</th>
                <th scope="col" className="tw-pb-1 tw-font-medium">New</th>
              </tr>
            </thead>
          )}
          <tbody>
            {preview.rows.map((row) => (
              <tr key={row.label} className="tw-border-t tw-border-[#e8e9ef] tw-align-top">
                <th scope="row" className="tw-w-1/3 tw-py-1.5 tw-pr-3 tw-font-normal tw-text-[#525566]">{row.label}</th>
                {hasBefore && <td className="tw-break-words tw-py-1.5 tw-pr-3 tw-text-[#525566]">{row.before}</td>}
                {hasAfter && <td className="tw-break-words tw-py-1.5 tw-font-semibold tw-text-[#313440]">{row.after}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="tw-px-4 tw-py-3 tw-text-sm tw-text-[#525566]">
        {waiting && !preview && !loadFailed && <p className="tw-m-0">Loading the details…</p>}
        {waiting && loadFailed && (
          <p className="tw-m-0">
            Couldn&apos;t load the details, so this can&apos;t be approved yet.{' '}
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="tw-border-0 tw-bg-transparent tw-p-0 tw-text-sm tw-text-[#2B4FD4] tw-underline">
              Try again
            </button>
          </p>
        )}
        {waiting && preview && (
          <p className="tw-m-0" style={preview.irreversible ? { color: TONES.error.text, fontWeight: 600 } : undefined}>
            {preview.undo}
          </p>
        )}
        <p className="tw-m-0" style={waiting ? { marginTop: 4 } : undefined}>{message ?? note}</p>
      </div>

      {waiting && (
        <div className="tw-flex tw-gap-2 tw-border-t tw-border-[#e8e9ef] tw-px-4 tw-py-3">
          <button
            type="button"
            disabled={!preview || answered}
            onClick={() => {
              setAnswered(true);
              onApprove();
            }}
            className="tw-min-h-[44px] tw-flex-1 tw-rounded tw-border-0 tw-px-3 tw-text-sm tw-font-semibold tw-text-white disabled:tw-cursor-not-allowed disabled:tw-bg-[#6b6e7d]"
            style={!preview || answered ? undefined : { background: preview.irreversible ? '#c42a2a' : '#0a6f49', cursor: 'pointer' }}
          >
            {toolName === 'deleteCoupon' ? 'Approve and delete' : 'Approve'}
          </button>
          <button
            type="button"
            disabled={answered}
            onClick={() => {
              setAnswered(true);
              onDecline();
            }}
            className="tw-min-h-[44px] tw-rounded tw-border tw-border-solid tw-border-[#8b8fa3] tw-bg-white tw-px-4 tw-text-sm tw-font-medium tw-text-[#313440] disabled:tw-cursor-not-allowed"
          >
            Decline
          </button>
        </div>
      )}
    </section>
  );
}
