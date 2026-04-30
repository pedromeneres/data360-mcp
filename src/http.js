import axios from 'axios';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function request({
  method,
  baseUrl,
  path,
  token,
  body,
  headers = {},
  maxRetries = 5,
  contentType = 'application/json',
}) {
  const url = `${baseUrl.replace(/\/$/, '')}${path}`;
  let attempt = 0;
  let lastErr;

  while (attempt <= maxRetries) {
    try {
      const res = await axios({
        method,
        url,
        data: body,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
          Accept: 'application/json',
          ...headers,
        },
        validateStatus: () => true,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
      });

      if (res.status < 400) {
        return { status: res.status, data: res.data, headers: res.headers };
      }

      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers['retry-after']) || Math.min(2 ** attempt, 30);
        await sleep(retryAfter * 1000);
        attempt += 1;
        continue;
      }

      const err = new Error(`HTTP ${res.status} ${method} ${path}: ${JSON.stringify(res.data)}`);
      err.status = res.status;
      err.body = res.data;
      throw err;
    } catch (e) {
      lastErr = e;
      if (e.status && e.status < 500 && e.status !== 429) throw e;
      if (attempt >= maxRetries) throw e;
      await sleep(Math.min(2 ** attempt, 30) * 1000);
      attempt += 1;
    }
  }
  throw lastErr;
}

export async function pollUntil({ fn, isDone, timeoutMs = 30 * 60_000, intervalMs = 5000 }) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await fn();
    if (isDone(result)) return result;
    await sleep(intervalMs);
  }
  throw new Error(`pollUntil timed out after ${timeoutMs}ms`);
}
