// Salesforce Metadata API SOAP client — used for operations that Data Cloud
// has no REST endpoint for (schema upload, data stream create, etc.).
//
// Everything goes through POST /services/Soap/m/<apiVersion>/ with the core
// access token in <sessionId>. Deploy is async: submit → get id → poll
// checkDeployStatus until done=true.
//
// This module builds a deploy zip in-memory (no fs), base64-encodes, and
// wraps in a SOAP envelope. No external deps beyond Node's built-in zlib.

import axios from 'axios';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Build a minimal ZIP file (STORE, no compression) containing the given files.
 * Avoids pulling in jszip/adm-zip as dependencies.
 *
 * files: [{ path: 'package.xml', content: '<?xml...' }, ...]
 */
function buildZip(files) {
  const encoder = new TextEncoder();
  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  for (const { path, content } of files) {
    const data = typeof content === 'string' ? encoder.encode(content) : content;
    const nameBytes = encoder.encode(path);
    const crc = crc32(data);
    const size = data.length;

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);          // version needed
    localHeader.writeUInt16LE(0, 6);           // flags
    localHeader.writeUInt16LE(0, 8);           // method: STORE
    localHeader.writeUInt16LE(0, 10);          // mod time
    localHeader.writeUInt16LE(0, 12);          // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);       // compressed size (= uncompressed for STORE)
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);          // extra length
    Buffer.from(nameBytes).copy(localHeader, 30);

    localHeaders.push(localHeader, Buffer.from(data));

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);         // version made by
    centralHeader.writeUInt16LE(20, 6);         // version needed
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);         // external attrs
    centralHeader.writeUInt32LE(offset, 42);
    Buffer.from(nameBytes).copy(centralHeader, 46);

    centralHeaders.push(centralHeader);
    offset += localHeader.length + size;
  }

  const centralBuf = Buffer.concat(centralHeaders);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localHeaders, centralBuf, eocd]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const soapEnvelope = (sessionId, body) => `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:mt="http://soap.sforce.com/2006/04/metadata">
 <soap:Header><mt:SessionHeader><mt:sessionId>${sessionId}</mt:sessionId></mt:SessionHeader></soap:Header>
 <soap:Body>${body}</soap:Body>
</soap:Envelope>`;

function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`));
  return m ? m[1] : null;
}

function extractAllTags(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

/**
 * Deploy a zip (files: array of {path, content}) via Metadata API.
 * Polls until done. Returns { success, id, status, errors? }.
 */
export async function deployMetadata({ coreInstanceUrl, coreAccessToken, apiVersion = '64.0', files, timeoutMs = 5 * 60_000 }) {
  const version = apiVersion.replace(/^v/i, '');
  const zip = buildZip(files);
  const zipB64 = zip.toString('base64');

  const deployBody = `<mt:deploy><mt:ZipFile>${zipB64}</mt:ZipFile><mt:DeployOptions><mt:singlePackage>true</mt:singlePackage><mt:rollbackOnError>true</mt:rollbackOnError></mt:DeployOptions></mt:deploy>`;

  const submitRes = await axios.post(
    `${coreInstanceUrl}/services/Soap/m/${version}`,
    soapEnvelope(coreAccessToken, deployBody),
    {
      headers: { 'Content-Type': 'text/xml', SOAPAction: 'deploy' },
      validateStatus: () => true,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    },
  );

  if (submitRes.status >= 400) {
    throw new Error(`Metadata deploy submit HTTP ${submitRes.status}: ${String(submitRes.data).slice(0, 500)}`);
  }

  const asyncId = extractTag(submitRes.data, 'id');
  if (!asyncId) {
    throw new Error(`No deploy id in response: ${String(submitRes.data).slice(0, 500)}`);
  }

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await sleep(3000);
    const checkBody = `<mt:checkDeployStatus><mt:asyncProcessId>${asyncId}</mt:asyncProcessId><mt:includeDetails>true</mt:includeDetails></mt:checkDeployStatus>`;
    const checkRes = await axios.post(
      `${coreInstanceUrl}/services/Soap/m/${version}`,
      soapEnvelope(coreAccessToken, checkBody),
      {
        headers: { 'Content-Type': 'text/xml', SOAPAction: 'checkDeployStatus' },
        validateStatus: () => true,
      },
    );

    const done = extractTag(checkRes.data, 'done');
    const status = extractTag(checkRes.data, 'status');

    if (done === 'true') {
      if (status === 'Succeeded') {
        return { success: true, id: asyncId, status };
      }
      return {
        success: false,
        id: asyncId,
        status,
        errors: extractAllTags(checkRes.data, 'problem'),
        raw: String(checkRes.data).slice(0, 2000),
      };
    }
  }

  throw new Error(`Deploy ${asyncId} timed out after ${timeoutMs}ms`);
}
