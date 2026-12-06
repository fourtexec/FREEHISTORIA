import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const PROVIDER_TIMEOUT = Math.max(1000, Number(process.env.PROVIDER_TIMEOUT_MS) || 120000);
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// Only for the test suite: lets the integration tests reach their loopback model server.
const TEST_PRIVATE = process.env.NODE_ENV === 'test' && process.env.FREEHISTORIA_TEST_PRIVATE_RELAY === '1';
const fail = (status, message) => Object.assign(Error(message), { status });

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32]
]) blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['2001::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]
]) blocked.addSubnet(network, prefix, 'ipv6');

const stripBrackets = host => host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
function mappedIpv4(address) {
  const value = String(address || '');
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (dotted) return dotted[1];
  if (!value.includes(':')) return null;
  const [head, tail = ''] = value.includes('::') ? value.split('::') : [value, ''];
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0) return null;
  const parts = [...headParts, ...Array(missing).fill('0'), ...tailParts];
  if (parts.length !== 8) return null;
  const groups = parts.map(part => parseInt(part, 16));
  if (groups.some(group => Number.isNaN(group) || group < 0 || group > 0xffff)) return null;
  if (groups.slice(0, 5).some(group => group !== 0) || groups[5] !== 0xffff) return null;
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
}
const normalizeIp = address => mappedIpv4(address) || String(address || '');
function isBlockedIp(address) {
  const value = normalizeIp(address);
  const family = isIP(value);
  return !family || blocked.check(value, family === 6 ? 'ipv6' : 'ipv4');
}
const localHostname = host => /(^|\.)(localhost|local|internal|home\.arpa)$/i.test(host.replace(/\.$/, ''));

function targetParts(value) {
  let url;
  try { url = new URL(value); } catch { throw fail(403, 'Нужен HTTP(S)-адрес провайдера.'); }
  if (url.username || url.password || url.hash) throw fail(403, 'Недопустимый адрес провайдера.');
  if (!['https:', 'http:'].includes(url.protocol)) throw fail(403, 'Нужен HTTP(S)-адрес провайдера.');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const host = stripBrackets(url.hostname).replace(/\.$/, '');
  return { url, port, host };
}

export function allowedEndpoint(value) {
  try {
    const { port, host } = targetParts(value);
    if (!['80', '443'].includes(port)) return false;
    if (localHostname(host)) return false;
    if (isIP(host) && isBlockedIp(host)) return false;
    return true;
  } catch { return false; }
}

async function resolveSafe(value) {
  const { url, port, host } = targetParts(value);
  if (!TEST_PRIVATE) {
    if (!['80', '443'].includes(port)) throw fail(403, 'Разрешены только порты 80 и 443.');
    if (localHostname(host)) throw fail(403, 'Внутренний адрес провайдера запрещён.');
  }
  const literal = isIP(host);
  if (literal) {
    if (!TEST_PRIVATE && isBlockedIp(host)) throw fail(403, 'Внутренний адрес провайдера запрещён.');
    return { url, port, host, address: normalizeIp(host), family: literal };
  }
  let records;
  try { records = await dnsLookup(host, { all: true }); }
  catch { throw fail(502, 'Не удалось найти адрес провайдера.'); }
  if (!records.length) throw fail(502, 'Не удалось найти адрес провайдера.');
  if (!TEST_PRIVATE) {
    for (const record of records) {
      if (isBlockedIp(record.address)) throw fail(403, 'Адрес провайдера ведёт во внутреннюю сеть.');
    }
  }
  const chosen = records.find(record => record.family === 4) || records[0];
  return { url, port, host, address: normalizeIp(chosen.address), family: chosen.family };
}

const networkMessage = error => 'Нет ответа от провайдера' +
  (typeof error?.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(error.code) ? ' (' + error.code + ')' : '') + '.';

function requestProvider({ url, port, host, address, family }, headers, payload) {
  return new Promise((resolve, reject) => {
    let settled = false, timedOut = false;
    const finish = (callback, value) => { if (settled) return; settled = true; callback(value); };
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request({
      method: 'POST',
      hostname: host,
      port,
      path: url.pathname + url.search,
      headers: Object.fromEntries(headers.entries()),
      // One connection per request: a pooled keep-alive socket can be closed by
      // the provider and then fail the next write with ECONNRESET.
      agent: false,
      // Pin the connection to the address that was validated above: no second DNS lookup.
      lookup: (_hostname, options, callback) => options?.all
        ? callback(null, [{ address, family }])
        : callback(null, address, family)
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          finish(reject, fail(502, 'Ответ провайдера слишком большой.'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const status = response.statusCode || 0;
        if (status < 200 || status >= 300) {
          finish(reject, fail(502, 'Провайдер вернул HTTP ' + status + '.'));
          return;
        }
        finish(resolve, Buffer.concat(chunks).toString('utf8'));
      });
      response.on('error', err => finish(reject, fail(502, networkMessage(err))));
    });
    request.on('error', err => finish(reject, fail(502, timedOut
      ? 'Провайдер не ответил за ' + Math.round(PROVIDER_TIMEOUT / 1000) + ' секунд.'
      : networkMessage(err))));
    request.setTimeout(PROVIDER_TIMEOUT, () => { timedOut = true; request.destroy(); });
    request.end(payload);
  });
}

export async function providerRelay({ url, headers, body }) {
  const target = await resolveSafe(url);
  const clean = new Headers({ 'Content-Type': 'application/json' });
  for (const [key, value] of Object.entries(headers || {})) {
    if (!/^[a-z0-9-]+$/i.test(key) || /^(host|connection|accept-encoding|cookie|proxy-.*|sec-.*|forwarded|x-forwarded-.*|transfer-encoding|content-length)$/i.test(key)) throw fail(400, 'Недопустимый заголовок.');
    if (typeof value !== 'string' || value.length > 4096) throw fail(400, 'Недопустимое значение заголовка.');
    clean.set(key, value);
  }
  const payload = JSON.stringify(body ?? {});
  clean.set('Content-Length', String(Buffer.byteLength(payload)));
  const text = await requestProvider(target, clean, payload);
  try { return JSON.parse(text); }
  catch { throw fail(502, 'Провайдер вернул не-JSON ответ.'); }
}
