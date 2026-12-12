import { formatTimestamp } from '../processors/frame-extractor.js';
import type { ITranscriptEntry } from '../types.js';

/**
 * Optional transcript fallback for YouTube videos whose captions yt-dlp can't
 * hand us — the usual outcome on datacenter IPs ("Sign in to confirm you're not
 * a bot"), on machines where yt-dlp isn't installed at all, and on the minority
 * of videos whose caption tracks come back empty.
 *
 * Opt-in through `SERPBASE_API_KEY`: with the variable unset nothing here runs
 * and `YtDlpAdapter.getTranscript` behaves exactly as before. With it set, a
 * failed native fetch is retried once through SerpBase's
 * `POST /youtube/transcripts` (2 credits per transcript, credited back on
 * failure — a failed request is not charged).
 *
 * The two outcomes are kept apart on purpose: a transcript (possibly `[]` when
 * the endpoint positively reports the video has no captions) means SerpBase
 * answered the question, while `null` means it could not be asked — the caller
 * then rethrows the original yt-dlp error instead of hiding it.
 */

const ENDPOINT = 'https://api.serpbase.dev/youtube/transcripts';
const TIMEOUT_MS = 60_000;
const RETRY_DELAY_MS = 1_000;

/** Business statuses worth one bounded retry: rate limit and upstream hiccups. */
const RETRYABLE_STATUSES = new Set([1029, 1500, 1501, 1502, 1503, 1504]);

interface TranscriptSegment {
  text?: string;
  start_seconds?: number;
  duration_seconds?: number;
  language?: string;
}

/**
 * Only the fields the mapping below reads. The published contract carries
 * `status`, `credits_charged` and `request_id` on every response; a non-zero
 * `status` arrives with no result key at all, which is why the status is
 * checked before anything is read.
 */
interface TranscriptEnvelope {
  status?: number;
  error?: string;
  request_id?: string;
  credits_charged?: number | null;
  transcript?: TranscriptSegment[];
  /** Alias tolerated in case the result key is renamed for this product. */
  captions?: TranscriptSegment[];
}

export interface SerpBaseFallbackOptions {
  /** Subtitle language asked for by the caller, if any (`hl`). */
  language?: string;
  retryDelayMs?: number;
}

/**
 * Pull the video id out of the URL shapes yt-dlp accepts. Returns null for
 * anything else, in which case the fallback declines rather than guessing.
 */
export function extractYouTubeId(url: string): string | null {
  const patterns = [
    /youtu\.be\/([\w-]{11})/,
    /youtube\.com\/watch\?(?:.*&)?v=([\w-]{11})/,
    /youtube\.com\/(?:shorts|live|embed)\/([\w-]{11})/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(url);
    if (match) return match[1];
  }
  return null;
}

/**
 * A locale the API doesn't offer is not worth failing the whole fetch over —
 * callers that pass `WHISPER_LANGUAGE=auto` or a Whisper-only tag should still
 * get English captions, so only well-formed BCP 47-ish tags are forwarded.
 */
function normalizeLanguage(language: string | undefined): string | undefined {
  const trimmed = language?.trim();
  if (!trimmed) return undefined;
  return /^[a-z]{2,3}(?:[-_][A-Za-z]{2,4})?$/.test(trimmed) ? trimmed : undefined;
}

/** `null` when the payload has no transcript key at all (an error envelope). */
function pickSegments(envelope: TranscriptEnvelope): TranscriptSegment[] | null {
  const segments = envelope.transcript ?? envelope.captions;
  return Array.isArray(segments) ? segments : null;
}

/** Drop malformed segments instead of letting them poison the transcript. */
export function toTranscriptEntries(segments: TranscriptSegment[]): ITranscriptEntry[] {
  const entries: ITranscriptEntry[] = [];
  for (const segment of segments) {
    const text = typeof segment.text === 'string' ? segment.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) continue;
    const start = Number(segment.start_seconds);
    if (!Number.isFinite(start) || start < 0) continue;
    const duration = Number(segment.duration_seconds);
    entries.push({
      time: formatTimestamp(start),
      endTime:
        Number.isFinite(duration) && duration > 0 ? formatTimestamp(start + duration) : undefined,
      text,
    });
  }
  return entries;
}

interface CallResult {
  envelope: TranscriptEnvelope;
  httpStatus: number;
}

async function callEndpoint(
  videoId: string,
  apiKey: string,
  language: string | undefined,
): Promise<CallResult> {
  const body: Record<string, string> = { id: videoId };
  if (language) body.hl = language;

  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  let envelope: TranscriptEnvelope;
  try {
    envelope = (await response.json()) as TranscriptEnvelope;
  } catch {
    throw new Error(`SerpBase transcript fallback: HTTP ${response.status} with a non-JSON body`);
  }
  return { envelope, httpStatus: response.status };
}

function describeFailure(envelope: TranscriptEnvelope, httpStatus: number): string {
  const parts = [`status ${envelope.status ?? 'missing'}`];
  if (envelope.error) parts.push(envelope.error);
  if (httpStatus !== 200) parts.unshift(`HTTP ${httpStatus}`);
  if (envelope.request_id) parts.push(`request_id ${envelope.request_id}`);
  return parts.join(', ');
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry a failed native fetch through SerpBase.
 *
 * Returns the transcript when the endpoint answered the question (`[]` means
 * the video genuinely has no captions), or `null` when there was nothing to
 * ask — no key, a URL that isn't YouTube, or an endpoint that answered with an
 * error the caller should surface.
 */
export async function serpbaseTranscriptFallback(
  url: string,
  options: SerpBaseFallbackOptions = {},
): Promise<ITranscriptEntry[] | null> {
  const apiKey = process.env.SERPBASE_API_KEY?.trim();
  if (!apiKey) return null;

  const videoId = extractYouTubeId(url);
  if (!videoId) return null;

  const language = normalizeLanguage(options.language);
  let attempt = 0;
  let languageUsed = language;

  for (;;) {
    attempt += 1;
    let result: CallResult;
    try {
      result = await callEndpoint(videoId, apiKey, languageUsed);
    } catch (error: unknown) {
      throw new Error(`SerpBase transcript fallback failed: ${(error as Error).message}`, {
        cause: error,
      });
    }

    const { envelope } = result;
    if (envelope.status === 0) {
      const segments = pickSegments(envelope);
      if (segments === null) {
        throw new Error(
          `SerpBase transcript fallback returned status 0 without a transcript (request_id ${envelope.request_id ?? 'unknown'})`,
        );
      }
      return toTranscriptEntries(segments);
    }

    // A rejected locale is the one parameter error worth a second attempt: the
    // rest of the request is fine, so retry once without `hl`.
    if (envelope.status === 1000 && languageUsed && attempt === 1) {
      languageUsed = undefined;
      continue;
    }

    if (RETRYABLE_STATUSES.has(envelope.status ?? -1) && attempt === 1) {
      await delay(options.retryDelayMs ?? RETRY_DELAY_MS);
      continue;
    }

    throw new Error(
      `SerpBase transcript fallback failed: ${describeFailure(envelope, result.httpStatus)}`,
    );
  }
}
