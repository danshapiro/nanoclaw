/**
 * Shared ask_question payload schema + normalization.
 *
 * Producers (host-side approvals, container-side ask_user_question MCP tool)
 * emit an `ask_question` payload. Options may be bare strings for ergonomics,
 * but are normalized here into a consistent shape before delivery, persistence,
 * and rendering.
 */

export interface OptionInput {
  label: string;
  selectedLabel?: string;
  value?: string;
}

export type RawOption = string | OptionInput;

export interface NormalizedOption {
  label: string;
  selectedLabel: string;
  value: string;
}

export function normalizeOption(raw: RawOption): NormalizedOption {
  if (typeof raw === 'string') {
    return { label: raw, selectedLabel: raw, value: raw };
  }
  const label = raw.label;
  return {
    label,
    selectedLabel: raw.selectedLabel ?? label,
    value: raw.value ?? label,
  };
}

export function normalizeOptions(raws: RawOption[]): NormalizedOption[] {
  return raws.map(normalizeOption);
}

export interface AskQuestionPayload {
  type: 'ask_question';
  questionId: string;
  title: string;
  question: string;
  options: NormalizedOption[];
}

export interface QuestionRender {
  title: string;
  options: NormalizedOption[];
  /** The host module updates the message without replacing its rich preview. */
  preserveEmbed?: boolean;
}

const hostQuestionRenders = new Map<string, QuestionRender>();

/** Host-only transient cards do not become generic agent questions or approvals. */
export function setHostQuestionRender(id: string, render: QuestionRender): void {
  hostQuestionRenders.set(id, render);
}
export function getHostQuestionRender(id: string): QuestionRender | undefined {
  return hostQuestionRenders.get(id);
}
export function deleteHostQuestionRender(id: string): void {
  hostQuestionRenders.delete(id);
}
