export interface MediaWorkerEnv {
  MEDIA_WORKER_URL?: string;
  MEDIA_WORKER_TOKEN?: string;
}

const MAX_CONTROL_BODY_BYTES = 256 * 1024;
const SAFE_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'content-disposition',
] as const;

function errorResponse(status: 400 | 413 | 502 | 503, kind: string, error: string): Response {
  return new Response(JSON.stringify({ error, kind }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function mediaWorkerOrigin(raw: string | undefined): URL | null {
  if (!raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    const ipLiteral = hostname.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
    if (url.protocol !== 'https:' || !hostname || ipLiteral || url.username || url.password ||
        (url.port && url.port !== '443') || url.pathname !== '/' || url.search || url.hash ||
        hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') ||
        hostname.endsWith('.internal') || hostname.endsWith('.home.arpa') ||
        hostname.endsWith('.test') || hostname.endsWith('.invalid')) return null;
    return url;
  } catch { return null; }
}


const SAFE_DOWNLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/;

function supportsMediaRoute(pathname: string, method: string): boolean {
  if (pathname === '/api/downloads') {
    return ['GET', 'HEAD', 'POST', 'DELETE'].includes(method);
  }
  if (pathname === '/api/downloads/direct' || pathname === '/api/downloads/stream') {
    return method === 'GET' || method === 'HEAD';
  }
  const fileMatch = pathname.match(/^\/api\/downloads\/([^/]+)\/file$/);
  if (fileMatch && SAFE_DOWNLOAD_ID.test(fileMatch[1] ?? '')) {
    return method === 'GET' || method === 'HEAD';
  }
  const taskMatch = pathname.match(/^\/api\/downloads\/([^/]+)$/);
  if (taskMatch && SAFE_DOWNLOAD_ID.test(taskMatch[1] ?? '')) {
    return method === 'DELETE';
  }
  const actionMatch = pathname.match(/^\/api\/downloads\/([^/]+)\/(?:pause|resume|cancel)$/);
  if (actionMatch && SAFE_DOWNLOAD_ID.test(actionMatch[1] ?? '')) {
    return method === 'POST';
  }
  return false;
}

function isValidSingleByteRange(value: string): boolean {
  if (value.length > 128) return false;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return false;
  try {
    const start = match[1] ? BigInt(match[1]) : null;
    const end = match[2] ? BigInt(match[2]) : null;
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    if ((start !== null && start > max) || (end !== null && end > max)) return false;
    if (start === null) return end !== null && end > 0n;
    return end === null || start <= end;
  } catch {
    return false;
  }
}

async function readControlBody(request: Request): Promise<
  { ok: true; body: Uint8Array | null } |
  { ok: false; status: 400 | 413; message: string }
> {
  if (!request.body) return { ok: true, body: null };
  const contentType = request.headers.get('content-type') || '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    try { await request.body.cancel(); } catch { /* best-effort cleanup */ }
    return { ok: false, status: 400, message: 'Control requests must use application/json.' };
  }
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const size = Number(declared);
    if (!Number.isSafeInteger(size) || size < 0) {
      try { await request.body.cancel(); } catch { /* best-effort cleanup */ }
      return { ok: false, status: 400, message: 'Control request content length is invalid.' };
    }
    if (size > MAX_CONTROL_BODY_BYTES) {
      try { await request.body.cancel(); } catch { /* best-effort cleanup */ }
      return { ok: false, status: 413, message: 'Control request exceeds the 256 KiB limit.' };
    }
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_CONTROL_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* best-effort cleanup */ }
        return { ok: false, status: 413, message: 'Control request exceeds the 256 KiB limit.' };
      }
      chunks.push(part.value);
    }
  } catch {
    try { await reader.cancel(); } catch { /* best-effort cleanup */ }
    return { ok: false, status: 400, message: 'Control request body could not be read.' };
  }
  if (total === 0) return { ok: true, body: null };
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  try { JSON.parse(new TextDecoder().decode(body)) as unknown; }
  catch { return { ok: false, status: 400, message: 'Control request body must contain valid JSON.' }; }
  return { ok: true, body };
}

/**
 * Forward a NovaFlix download API request to the configured private media
 * service. Request and response bodies remain streaming; the Worker never
 * buffers media files or SSE progress events.
 */
export async function proxyMediaWorkerRequest(
  request: Request,
  env: MediaWorkerEnv,
  requestId: string,
): Promise<Response> {
  const origin = mediaWorkerOrigin(env.MEDIA_WORKER_URL);
  const token = env.MEDIA_WORKER_TOKEN?.trim();
  if (!origin || !token) {
    return errorResponse(503, 'media_worker_unavailable', 'The private media service is not configured.');
  }

  const incoming = new URL(request.url);
  if (!supportsMediaRoute(incoming.pathname, request.method)) {
    return errorResponse(400, 'bad_request', 'Unsupported media service route or method.');
  }

  const fileMatch = incoming.pathname.match(/^\/api\/downloads\/([^/]+)\/file$/);
  const isFileRoute = incoming.pathname === '/api/downloads/direct' ||
    Boolean(fileMatch && SAFE_DOWNLOAD_ID.test(fileMatch[1] ?? ''));
  const range = request.headers.get('range');
  if (range && (request.method !== 'GET' || !isFileRoute || !isValidSingleByteRange(range))) {
    return errorResponse(400, 'bad_request', 'Only a single valid byte range is supported for file downloads.');
  }

  let body: Uint8Array | null = null;
  if (request.method === 'POST') {
    const parsed = await readControlBody(request);
    if (!parsed.ok) return errorResponse(parsed.status, 'bad_request', parsed.message);
    body = parsed.body;
    if (incoming.pathname === '/api/downloads' && !body) {
      return errorResponse(400, 'bad_request', 'A download request body is required.');
    }
  }

  const target = new URL(incoming.pathname + incoming.search, origin.origin);
  const headers = new Headers({
    'x-novaflix-media-token': token,
    'x-request-id': requestId.slice(0, 128),
    'accept': incoming.pathname.endsWith('/stream') ? 'text/event-stream' :
      isFileRoute ? '*/*' : 'application/json',
  });
  if (body) headers.set('content-type', 'application/json');
  if (range) headers.set('range', range.trim());

  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      ...(body ? { body: body as BodyInit } : {}),
      redirect: 'manual',
      signal: request.signal,
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
      return errorResponse(502, 'media_worker_upstream', 'The private media service returned an unexpected redirect.');
    }

    const responseHeaders = new Headers();
    for (const name of SAFE_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    responseHeaders.set('cache-control', 'no-store');
    responseHeaders.set('x-content-type-options', 'nosniff');
    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch {
    return errorResponse(503, 'media_worker_unavailable', 'The private media service could not be reached.');
  }
}
