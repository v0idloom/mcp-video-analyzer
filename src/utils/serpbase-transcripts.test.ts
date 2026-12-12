import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractYouTubeId,
  serpbaseTranscriptFallback,
  toTranscriptEntries,
} from './serpbase-transcripts.js';

// Fixtures follow the shape of a live `/youtube/transcripts` reply: a
// `transcript` array of {text, start_seconds, duration_seconds, language}
// segments plus a `video` object, with `status`, `credits_charged` and
// `request_id` on the envelope. The failure envelopes below were reproduced
// against the live endpoint on 2026-12-12 (invalid key -> HTTP 200 with
// status 1001), and 1000 / 1020 / 1029 / 1502 are the statuses the endpoint
// documents for a bad parameter, an empty balance and retryable upstream
// failures.
const ZOO = {
  status: 0,
  request_id: 'r-0e2ae88924f97ba1f7952295',
  credits_charged: 2,
  transcript: [
    {
      text: 'All right, so here we are,\nin front of the elephants',
      start_seconds: 1.2,
      duration_seconds: 2.16,
      language: 'en',
    },
    { text: '   ', start_seconds: 5, duration_seconds: 1, language: 'en' },
    {
      text: 'really really long trunks',
      start_seconds: 7.974,
      duration_seconds: 4.642,
      language: 'en',
    },
  ],
  video: { title: 'Me at the zoo', views_count: '438602468' },
};

const INVALID_KEY = {
  status: 1001,
  error: 'invalid API key',
  request_id: 'r-1001',
  credits_charged: 0,
};

let fetchMock: ReturnType<typeof vi.fn>;
const realFetch = globalThis.fetch;
const realKey = process.env.SERPBASE_API_KEY;

function mockResponses(...bodies: unknown[]): void {
  let index = 0;
  fetchMock = vi.fn(() => {
    const body = bodies[Math.min(index, bodies.length - 1)];
    index += 1;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
}

const opts = { retryDelayMs: 0 };

beforeEach(() => {
  process.env.SERPBASE_API_KEY = 'test-key';
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.SERPBASE_API_KEY;
  else process.env.SERPBASE_API_KEY = realKey;
});

describe('extractYouTubeId', () => {
  it('reads every URL shape the adapter routes here', () => {
    expect(extractYouTubeId('https://www.youtube.com/watch?v=jNQXAC9IVRw')).toBe('jNQXAC9IVRw');
    expect(extractYouTubeId('https://www.youtube.com/watch?list=PL123&v=jNQXAC9IVRw')).toBe(
      'jNQXAC9IVRw',
    );
    expect(extractYouTubeId('https://youtu.be/jNQXAC9IVRw?t=10')).toBe('jNQXAC9IVRw');
    expect(extractYouTubeId('https://www.youtube.com/shorts/jNQXAC9IVRw')).toBe('jNQXAC9IVRw');
    expect(extractYouTubeId('https://www.youtube.com/live/jNQXAC9IVRw')).toBe('jNQXAC9IVRw');
    expect(extractYouTubeId('https://vimeo.com/123456789')).toBeNull();
  });
});

describe('toTranscriptEntries', () => {
  it('maps seconds to timestamps and drops blank or malformed segments', () => {
    expect(toTranscriptEntries(ZOO.transcript)).toEqual([
      {
        time: '0:01',
        endTime: '0:03',
        text: 'All right, so here we are, in front of the elephants',
      },
      { time: '0:07', endTime: '0:12', text: 'really really long trunks' },
    ]);
  });
});

describe('serpbaseTranscriptFallback', () => {
  it('does nothing at all when the key is not set', async () => {
    delete process.env.SERPBASE_API_KEY;
    mockResponses(ZOO);
    await expect(
      serpbaseTranscriptFallback('https://www.youtube.com/watch?v=jNQXAC9IVRw', opts),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('declines URLs it cannot turn into a video id', async () => {
    mockResponses(ZOO);
    await expect(
      serpbaseTranscriptFallback('https://vimeo.com/123456789', opts),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the id with the API key header and maps the transcript', async () => {
    mockResponses(ZOO);
    const entries = await serpbaseTranscriptFallback(
      'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      opts,
    );
    expect(entries).toHaveLength(2);
    expect(entries?.[0].text).toBe('All right, so here we are, in front of the elephants');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.serpbase.dev/youtube/transcripts');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('test-key');
    expect(JSON.parse(String(init.body))).toEqual({ id: 'jNQXAC9IVRw' });
  });

  it('forwards a language it can spell and drops one it cannot', async () => {
    mockResponses(ZOO);
    await serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', { ...opts, language: 'es' });
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      id: 'jNQXAC9IVRw',
      hl: 'es',
    });

    mockResponses(ZOO);
    await serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', { ...opts, language: 'auto' });
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      id: 'jNQXAC9IVRw',
    });
  });

  it('treats 200 + error status as a failure, not an empty transcript', async () => {
    mockResponses(INVALID_KEY);
    await expect(serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts)).rejects.toThrow(
      /status 1001, invalid API key, request_id r-1001/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports an empty balance without retrying', async () => {
    mockResponses({ status: 1020, error: 'no credits left', request_id: 'r-1020' });
    await expect(serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts)).rejects.toThrow(
      /status 1020/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a rejected locale once without the language', async () => {
    mockResponses(
      { status: 1000, error: 'the source locale is not supported', request_id: 'r-1000' },
      ZOO,
    );
    const entries = await serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', {
      ...opts,
      language: 'es',
    });
    expect(entries).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body))).toEqual({
      id: 'jNQXAC9IVRw',
    });
  });

  it('does not retry a parameter error it caused itself', async () => {
    mockResponses({ status: 1000, error: 'id is required', request_id: 'r-1000b' });
    await expect(serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts)).rejects.toThrow(
      /status 1000, id is required/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a rate-limited request once, then succeeds', async () => {
    mockResponses({ status: 1029, error: 'rate limited', request_id: 'r-1029' }, ZOO);
    const entries = await serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts);
    expect(entries).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after the single retry instead of looping', async () => {
    mockResponses({ status: 1502, error: 'source unavailable', request_id: 'r-1502' });
    await expect(serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts)).rejects.toThrow(
      /status 1502/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns an empty transcript when the endpoint says there are no captions', async () => {
    mockResponses({ status: 0, transcript: [], request_id: 'r-empty' });
    await expect(serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts)).resolves.toEqual(
      [],
    );
  });

  it('refuses to invent a transcript when status 0 carries no result key', async () => {
    mockResponses({ status: 0, request_id: 'r-shape' });
    await expect(serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts)).rejects.toThrow(
      /status 0 without a transcript/,
    );
  });

  it('surfaces a non-JSON body with its HTTP status', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 502,
        json: () => Promise.reject(new Error('Unexpected token < in JSON')),
      }),
    ) as unknown as typeof fetch;
    await expect(serpbaseTranscriptFallback('https://youtu.be/jNQXAC9IVRw', opts)).rejects.toThrow(
      /HTTP 502 with a non-JSON body/,
    );
  });
});
