/**
 * What the approval card may claim, derived from the tool part alone.
 *
 * "applied" is only ever returned when the server says the store confirmed the
 * change. Anything unrecognised is "unknown", never success.
 */
export type WriteState =
  | 'preparing'
  | 'waiting'
  | 'running'
  | 'applied'
  | 'refused'
  | 'failed'
  | 'declined'
  | 'preview-only'
  | 'unknown';

export interface ToolPartLike {
  state?: string;
  input?: unknown;
  output?: unknown;
  approval?: { approved?: boolean };
}

export function getWriteState(part: ToolPartLike): WriteState {
  switch (part.state) {
    case 'input-streaming':
    case 'input-available':
      return 'preparing';
    case 'approval-requested':
      return 'waiting';
    case 'approval-responded':
      // The click is recorded here before the server answers.
      return part.approval?.approved === false ? 'declined' : 'running';
    case 'output-denied':
      return 'declined';
    case 'output-available':
      return fromOutput(part);
    default:
      return 'unknown';
  }
}

function fromOutput({ input, output }: ToolPartLike): WriteState {
  const status = (output as { status?: unknown } | null)?.status;
  if (status === 'applied' || status === 'refused' || status === 'failed') return status;
  // Chats saved before the server held writes: the model passed `confirmed`,
  // and the tool returned a preview or the raw store response.
  const confirmed = (input as { confirmed?: unknown } | null)?.confirmed;
  if (status === 'preview') return 'preview-only';
  if (confirmed === true) return 'applied';
  return 'unknown';
}
