import type { AiVaultSession } from '../../../shared/ai-vault/contracts/ai-vault-types'
import type { SessionFileCandidate } from '../session-scanner-types'

// Publish reads so new consumers do not require reader or cache changes.

export type TranscriptMessageRole = 'user' | 'assistant' | 'tool'

export type TranscriptMessage = {
  role: TranscriptMessageRole
  /** Decoded text, subject to the reader's safety limits. */
  text: string
  /** A size limit omitted some decoded text. */
  textTruncated?: true
  /**
   * Decoded length before that limit, so a consumer can say what it stands in for.
   *
   * Why here and not derived: `boundedJoinedText` computes it and used to discard it, and the
   * fold's digest has to name the bound that replaced the content rather than imply it read it all.
   */
  textOriginalLength?: number
  /**
   * A tool message is a call (`Read: src/foo.ts`) or its result (the body).
   *
   * Why: the two carry completely different information — what was asked and what came back — and
   * the fold digests them differently. Without it the digest has to guess from the shape of the
   * text, and a tool result that happens to start with `name: ` reads as a call.
   */
  toolKind?: 'call' | 'result'
  /**
   * The harness wrote this turn, not the reader — a command output, a skill body, a continuation.
   *
   * Why carried and not re-derived: a consumer sees the decoded text only, and the record's own
   * `isMeta` is the one signal the text cannot reproduce — a meta turn whose text has no tag reads
   * as an ordinary prompt. The session scanner already refuses to seed a title from these turns.
   */
  isMeta?: true
  timestamp: string | null
}

export type TranscriptMessageSink = {
  /** False when nobody is listening: parsers skip the extraction entirely. */
  readonly active: boolean
  push(message: TranscriptMessage): void
  /** A later duplicate JSON array replaces every message emitted from the earlier array. */
  drain?: () => Promise<void>
  reset?: () => void
  /** Discard the read for consumers while allowing a bounded preview to be returned. */
  markIncomplete?: () => void
}

export const NO_TRANSCRIPT_MESSAGES: TranscriptMessageSink = {
  active: false,
  push: () => undefined
}

/** Provisional mid-read identity; later records can change titles, paths, and timestamps. */
export type TranscriptSessionIdentity = {
  sessionId: string
  cwd: string | null
  title: string | null
  createdAt: string | null
  updatedAt: string | null
}

export type TranscriptReadStart = {
  candidate: SessionFileCandidate
  indexing?: boolean
  signal?: AbortSignal
  /** `replace`: the whole file is being re-read; `append`: a resumed read. */
  mode: 'replace' | 'append'
  /** Byte offset the messages of this read continue from. */
  previousByteOffset: number
  /** Query during the read after decoding begins; absent for parsers without resumable state. */
  identity?: () => TranscriptSessionIdentity | null
  /**
   * Caller-minted tag for this read, when the caller needs to tell its own read from another one of
   * the same file. A consumer that started a read must compare this, not the path: two folds of one
   * session carry the same path, so a path match enlists the wrong consumer.
   */
  readToken?: string
  /** Offsets where this replacement read reports the digest of the bytes before them. */
  prefixOffsets?: ReadonlySet<number>
}

export type TranscriptReadOutcome = {
  /** Null when the parser rejected the file, such as an excluded Codex worker transcript. */
  session: AiVaultSession | null
  /** Byte offset just past the last complete line this read consumed. */
  byteOffset: number
  /** Incomplete streams must not advance consumer cursors. */
  incomplete: boolean
  /** Cancellation leaves the file pending without recording a failure. */
  cancelled?: boolean
  /** SHA-256 of bytes [0, byteOffset); absent when the read could not hash its whole prefix. */
  prefixHash?: string
}

export type TranscriptReadConsumer = {
  message(message: TranscriptMessage): void
  drain?(): Promise<void>
  finish(outcome: TranscriptReadOutcome): void
  /** The read has consumed exactly [0, offset), whose bytes hash to digest. */
  prefixReached?(offset: number, digest: string): void
}

export type TranscriptResumableCursor = {
  byteOffset: number
  prefixHash: string
}

export type TranscriptConsumer = {
  /** Decline reads whose previousByteOffset exceeds your cursor, then request a whole read separately. */
  beginRead(start: TranscriptReadStart): TranscriptReadConsumer | null
  /** Cursor this consumer could resume at once a read proves the prefix before it hashes to prefixHash. */
  resumableCursor?(candidate: SessionFileCandidate): TranscriptResumableCursor | null
}

const consumers = new Set<TranscriptConsumer>()

export function registerTranscriptConsumer(consumer: TranscriptConsumer): () => void {
  consumers.add(consumer)
  return () => {
    consumers.delete(consumer)
  }
}

export function transcriptConsumers(): readonly TranscriptConsumer[] {
  return [...consumers]
}

export function transcriptResumableOffsets(candidate: SessionFileCandidate): Set<number> {
  const offsets = new Set<number>()
  for (const consumer of consumers) {
    try {
      const offset = consumer.resumableCursor?.(candidate)?.byteOffset
      if (typeof offset === 'number' && offset > 0) {
        offsets.add(offset)
      }
    } catch {
      // A consumer failure only costs that consumer its resume.
    }
  }
  return offsets
}

/** A reader that verifies a prefix itself can append only for a sole consumer; others need their own proof. */
export function transcriptResumableCursor(
  candidate: SessionFileCandidate
): TranscriptResumableCursor | null {
  if (consumers.size !== 1) {
    return null
  }
  const [consumer] = consumers
  try {
    return consumer.resumableCursor?.(candidate) ?? null
  } catch {
    return null
  }
}

export function hasTranscriptConsumers(): boolean {
  return consumers.size > 0
}

export function resetTranscriptConsumersForTests(): void {
  consumers.clear()
}
