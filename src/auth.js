import axios from 'axios';

let cachedTokens = null;

export async function authenticate({ loginUrl, clientId, clientSecret }) {
  if (cachedTokens && cachedTokens.expiresAt > Date.now() + 60_000) {
    return cachedTokens;
  }

  const coreBody = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });

  const coreRes = await axios.post(
    `${loginUrl.replace(/\/$/, '')}/services/oauth2/token`,
    coreBody.toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
  );

  const core = coreRes.data;
  if (!core.access_token) {
    throw new Error(`Core token missing access_token: ${JSON.stringify(core)}`);
  }

  const dcBody = new URLSearchParams({
    grant_type: 'urn:salesforce:grant-type:external:cdp',
    subject_token: core.access_token,
    subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  });

  const dcRes = await axios.post(
    `${core.instance_url}/services/a360/token`,
    dcBody.toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
  );

  const dc = dcRes.data;
  if (!dc.access_token || !dc.instance_url) {
    throw new Error(`a360 swap failed: ${JSON.stringify(dc)}`);
  }

  cachedTokens = {
    coreAccessToken: core.access_token,
    coreInstanceUrl: core.instance_url,
    dcAccessToken: dc.access_token,
    dcInstanceUrl: dc.instance_url.startsWith('http') ? dc.instance_url : `https://${dc.instance_url}`,
    expiresAt: Date.now() + ((dc.expires_in ?? 7191) - 60) * 1000,
  };

  return cachedTokens;
}

export function clearTokenCache() {
  cachedTokens = null;
}
