/*!
 * facturear-legacy 0.1.0, el SDK de https://www.facture.ar para Node.js 6 o más nuevo.
 * Un solo archivo, sin dependencias: https://github.com/facturear/facturear-node-legacy
 * Copyright (c) 2026 facture.ar. Licencia MIT.
 */
'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const VERSION = '0.1.0';
const MAX_WAIT_MS = 60000;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/** Códigos de ARCA para `invoiceType`. */
const InvoiceType = {
  FACTURA_A: 1,
  NOTA_DEBITO_A: 2,
  NOTA_CREDITO_A: 3,
  FACTURA_B: 6,
  NOTA_DEBITO_B: 7,
  NOTA_CREDITO_B: 8,
  FACTURA_C: 11,
  NOTA_DEBITO_C: 12,
  NOTA_CREDITO_C: 13,
  FACTURA_E: 19,
  NOTA_DEBITO_E: 20,
  NOTA_CREDITO_E: 21
};

/** Códigos de ARCA para `docTipo`. */
const DocType = { CUIT: 80, CUIL: 86, DNI: 96, CONSUMIDOR_FINAL: 99 };

/** Códigos de ARCA para `iva[].id`. */
const IvaRate = { IVA_0: 3, IVA_10_5: 4, IVA_21: 5, IVA_27: 6, IVA_5: 8, IVA_2_5: 9 };

// Errores

class FacturearError extends Error {
  constructor(message, idempotencyKey, options) {
    super(message);
    // La clave del pedido, si llevaba una. Reintentá con la misma: con otra saldría una segunda factura
    if (idempotencyKey !== undefined) this.idempotencyKey = idempotencyKey;
    if (options && 'cause' in options) Object.defineProperty(this, 'cause', { value: options.cause, configurable: true, writable: true });
  }
}

/** La API respondió con un error. `code` es estable: usalo para decidir qué hacer. */
class ApiError extends FacturearError {
  constructor(status, code, message, resolution, body, idempotencyKey) {
    super(message, idempotencyKey);
    this.status = status;
    this.code = code;
    this.resolution = resolution;
    this.body = body;
  }

  /** Errores de validación, si los hay. */
  get details() {
    return this.body.details;
  }
}

/** No hubo respuesta: se cortó la conexión o se acabó el tiempo. */
class ConnectionError extends FacturearError {}

/** ARCA rechazó la factura, o no pasó la validación. Corregila y mandala con una clave nueva. */
class InvoiceRejectedError extends FacturearError {
  constructor(messages, batchId, item) {
    super(messages.join('; ') || 'La factura fue rechazada');
    this.messages = messages;
    this.batchId = batchId;
    this.item = item;
  }
}

/**
 * El lote no terminó en el tiempo pedido. La factura todavía puede salir autorizada: seguí el lote
 * con `batches.wait(batchId)` y no la emitas de nuevo con otra clave.
 */
class BatchTimeoutError extends FacturearError {
  constructor(batchId) {
    super(`El lote ${batchId} no terminó a tiempo. Seguilo con batches.wait() y no emitas la factura de nuevo: todavía puede salir autorizada.`);
    this.batchId = batchId;
  }
}

class WebhookSignatureError extends FacturearError {}

// En el prototipo, para que el stack también empiece con el nombre del error
const errors = { FacturearError, ApiError, ConnectionError, InvoiceRejectedError, BatchTimeoutError, WebhookSignatureError };
for (const name of Object.keys(errors)) Object.defineProperty(errors[name].prototype, 'name', { value: name, configurable: true, writable: true });

// Cliente

/** La configuración de cada cliente. Está aparte para que la API key no salga al imprimirlo. */
const settings = new WeakMap();

/** Cliente de la API de facture.ar. La clave define el entorno: `test_sk_` prueba, `prod_sk_` emite de verdad. */
class Facturear {
  /** Opciones: `apiKey` (por defecto, FACTUREAR_API_KEY), `baseUrl`, `timeoutMs` (30000), `maxRetries` (3) y `agent`. */
  constructor(options = {}) {
    const apiKey = String(first(options.apiKey, process.env.FACTUREAR_API_KEY, '')).trim();
    if (!apiKey) throw new FacturearError('Falta la API key. Creala en https://www.facture.ar/app/api-keys y pasala en apiKey o en FACTUREAR_API_KEY.');
    if (!PRINTABLE_ASCII.test(apiKey)) throw new FacturearError('La API key tiene caracteres inválidos. Copiala de nuevo desde https://www.facture.ar/app/api-keys');
    // Sin `URL`, que en Node.js 6.0 no existe, ni `url.parse`, que en los nuevos avisa que es obsoleto
    const base = /^(https?:)\/\/([^\s/:?#@]+)(?::(\d+))?(\/[^\s?#]*)?$/i.exec(String(first(options.baseUrl, 'https://www.facture.ar')).replace(/\/+$/, ''));
    if (!base) throw new FacturearError('baseUrl tiene que ser una dirección como https://www.facture.ar');
    settings.set(this, {
      apiKey,
      protocol: base[1].toLowerCase(),
      hostname: base[2],
      port: base[3],
      prefix: base[4] || '',
      agent: options.agent,
      timeoutMs: first(options.timeoutMs, 30000),
      maxRetries: first(options.maxRetries, 3)
    });
    this.invoices = new Invoices(this);
    this.batches = new Batches(this);
    this.webhooks = new Webhooks(this);
  }

  /**
   * Un pedido a la API, con reintentos. Sirve para operaciones que el SDK todavía no cubre.
   * Devuelve `status`, `headers` (con los nombres en minúscula) y `data`, un Buffer.
   */
  request(method, path, options = {}) {
    // Dentro de la promesa, para que un argumento inválido también llegue al `.catch`
    return Promise.resolve().then(() => {
      const config = settings.get(this);
      const idempotencyKey = first(options.idempotencyKey);
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 255 || !PRINTABLE_ASCII.test(idempotencyKey)))
        throw new FacturearError('idempotencyKey tiene que ser un texto de entre 1 y 255 caracteres ASCII imprimibles');
      const headers = {
        'x-api-key': config.apiKey,
        accept: options.accept || 'application/json',
        'user-agent': `facturear-node-legacy/${VERSION}`
      };
      const body = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
      if (body) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = body.length;
      }
      if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
      const target = {
        method: method.toUpperCase(),
        protocol: config.protocol,
        hostname: config.hostname,
        port: config.port,
        path: config.prefix + withQuery(path, options.query || {}),
        headers,
        agent: config.agent
      };
      const host = config.hostname + (config.port ? `:${config.port}` : '');
      // Un POST sin clave podría repetir la operación: ese no se reintenta ante un corte o un 5xx
      const repeatable = target.method !== 'POST' || idempotencyKey !== undefined;

      const attempt = count => {
        const last = count >= config.maxRetries;
        const retryIn = ms => sleep(ms).then(() => attempt(count + 1));
        return send(target, body, config.timeoutMs).then(
          response => {
            if (response.status >= 200 && response.status < 300) return response;

            const problem = parseObject(response.data) || {};
            const code = String(first(problem.code, `http_${response.status}`));
            const retryAfter = Number(first(response.headers['retry-after'], NaN));
            const retry =
              (response.status === 429 && !Number.isNaN(retryAfter)) || (response.status === 409 && code === 'IDEMPOTENCY_KEY_IN_PROGRESS') || (response.status >= 500 && repeatable);
            if (last || !retry) {
              const message = String(first(problem.detail, problem.message, problem.error, `HTTP ${response.status}`));
              throw new ApiError(response.status, code, message, problem.resolution, problem, idempotencyKey);
            }
            return retryIn(Number.isNaN(retryAfter) ? backoff(count) : Math.min(retryAfter * 1000, MAX_WAIT_MS));
          },
          cause => {
            if (last || !repeatable) throw new ConnectionError(explain(cause, host), idempotencyKey, { cause });
            return retryIn(backoff(count));
          }
        );
      };
      return attempt(0);
    });
  }

  /** Igual que `request`, con la respuesta JSON ya leída. */
  json(method, path, options) {
    return this.request(method, path, options).then(response => decode(response));
  }

  /** Un pedido que encola facturas: siempre lleva `Idempotency-Key`, la tuya o un UUID nuevo. */
  queue(method, path, body, options) {
    const idempotencyKey = first(options.idempotencyKey, uuid());
    return this.request(method, path, { body, idempotencyKey }).then(response =>
      Object.assign({}, decode(response, idempotencyKey), { idempotencyKey, replayed: response.headers['idempotent-replayed'] === 'true' })
    );
  }
}

class Invoices {
  constructor(client) {
    this.client = client;
  }

  /** Encola una factura. Responde enseguida, antes que ARCA: el resultado llega al lote o por webhook. */
  create(invoice, options = {}) {
    return this.client.queue('POST', '/api/invoices', invoice, options);
  }

  /** Encola de 1 a 500 facturas en un lote. La clave vale para el lote entero. */
  createBatch(invoices, options = {}) {
    return this.client.queue('POST', '/api/invoices', invoices, options);
  }

  /**
   * Emite una factura y espera a ARCA. Devuelve la factura autorizada, o falla con
   * InvoiceRejectedError si la rechazó y con BatchTimeoutError si tarda más de `waitMs`.
   */
  createAndWait(invoice, options = {}) {
    return this.create(invoice, options).then(queued => firstInvoice(this.client, queued, options));
  }

  list(params = {}) {
    return this.client.json('GET', '/api/invoices', { query: params });
  }

  get(id) {
    return this.client.json('GET', `/api/invoices/${encodeURIComponent(id)}`);
  }

  /** El PDF del comprobante, en un Buffer. */
  pdf(id) {
    return this.client.request('GET', `/api/invoices/${encodeURIComponent(id)}/pdf`, { query: { download: true }, accept: 'application/pdf' }).then(response => response.data);
  }

  /** La respuesta de ARCA en XML. */
  xml(id) {
    return this.client.request('GET', `/api/invoices/${encodeURIComponent(id)}/xml`, { accept: 'application/xml' }).then(response => text(response.data));
  }

  /** Manda el PDF por mail, a entre 1 y 5 direcciones. */
  email(id, to, message) {
    return this.client.json('POST', `/api/invoices/${encodeURIComponent(id)}/email`, { body: { to, message } });
  }

  /** Anula la factura entera con una nota de crédito. En producción no se puede deshacer. */
  void(id, options = {}) {
    return this.client.queue('POST', `/api/invoices/${encodeURIComponent(id)}/credit-note`, undefined, options);
  }

  /** Anula la factura y espera la nota de crédito autorizada. */
  voidAndWait(id, options = {}) {
    return this.void(id, options).then(queued => firstInvoice(this.client, queued, options));
  }
}

class Batches {
  constructor(client) {
    this.client = client;
  }

  get(id) {
    return this.client.json('GET', `/api/invoices/batches/${encodeURIComponent(id)}`);
  }

  list(params = {}) {
    return this.client.json('GET', '/api/invoices/batches', { query: params });
  }

  /** Agrega facturas a un lote que todavía no terminó. */
  add(id, invoices, options = {}) {
    return this.client.queue('PATCH', `/api/invoices/batches/${encodeURIComponent(id)}`, invoices, options);
  }

  /** Vuelve a encolar un ítem en error, con los mismos datos. Hasta 5 veces por ítem. */
  retryItem(batchId, itemId) {
    return this.client.json('POST', `/api/invoices/batches/${encodeURIComponent(batchId)}/items/${encodeURIComponent(itemId)}/retry`);
  }

  /** Espera a que el lote termine, con o sin errores. Opciones: `waitMs` (60000) y `pollMs` (1000). */
  wait(id, options = {}) {
    const deadline = Date.now() + first(options.waitMs, 60000);
    const poll = () =>
      this.get(id).then(batch => {
        if (batch.status !== 'pending' && batch.status !== 'processing') return batch;
        const left = deadline - Date.now();
        if (left <= 0) throw new BatchTimeoutError(id);
        return sleep(Math.min(first(options.pollMs, 1000), left)).then(poll);
      });
    return poll();
  }
}

class Webhooks {
  constructor(client) {
    this.client = client;
  }

  list() {
    return this.client.json('GET', '/api/webhooks');
  }

  /** Necesita una clave de producción. `secret` viene una sola vez: guardalo. */
  create(webhook) {
    return this.client.json('POST', '/api/webhooks', { body: webhook });
  }

  update(id, changes) {
    return this.client.json('PUT', `/api/webhooks/${encodeURIComponent(id)}`, { body: changes });
  }

  delete(id) {
    return this.client.json('DELETE', `/api/webhooks/${encodeURIComponent(id)}`);
  }
}

function firstInvoice(client, queued, options) {
  return client.batches
    .wait(queued.batchId, options)
    .then(batch => {
      const item = (batch.items || [])[0];
      if (!item) throw new FacturearError(`El lote ${queued.batchId} no tiene facturas`);
      const invoiceId = (item.responseBody || {}).invoiceId;
      if (item.status !== 'completed' || typeof invoiceId !== 'string') throw new InvoiceRejectedError(errorMessagesOf(item), queued.batchId, item);
      return client.invoices.get(invoiceId);
    })
    .catch(error => {
      // La factura ya está encolada: quien reintente tiene que hacerlo con esta misma clave
      if (error instanceof FacturearError) error.idempotencyKey = queued.idempotencyKey;
      throw error;
    });
}

/** El CAE y su vencimiento (AAAAMMDD), o null si ARCA no la autorizó. */
function caeOf(invoice) {
  const detail = ((invoice.feCabResp || {}).FeDetResp || {}).FECAEDetResponse;
  const result = (Array.isArray(detail) ? detail[0] : detail) || {};
  return result.CAE ? { cae: String(result.CAE), expiresAt: String(first(result.CAEFchVto, '')) } : null;
}

/** Por qué falló un ítem de un lote. */
function errorMessagesOf(item) {
  const answer = item.responseBody || {};
  const messages = answer.errorMessages;
  const reason = (Array.isArray(messages) ? messages.length > 0 : messages) ? messages : answer.error;
  if (Array.isArray(reason)) return reason.map(entry => (typeof entry === 'string' ? entry : JSON.stringify(entry)));
  return reason ? [String(reason)] : [];
}

/**
 * Verifica el header `Facturear-Signature` y devuelve el aviso.
 * `rawBody` es el cuerpo tal como llegó (texto o Buffer), antes de cualquier `JSON.parse`.
 * Opciones: `toleranceSeconds` (300; 0 no mira la antigüedad) y `now`, la hora en segundos, para pruebas.
 */
function verifyWebhook(rawBody, signature, secret, options = {}) {
  if (!secret) throw new WebhookSignatureError('Falta el secreto de firma (whsec_...)');
  if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) throw new WebhookSignatureError('rawBody tiene que ser el cuerpo tal como llegó, antes de convertirlo de JSON');
  let timestamp;
  const received = [];
  for (const part of String(signature || '').split(',')) {
    const pair = part.trim().split('=', 2);
    if (pair[0] === 't' && /^\d+$/.test(pair[1])) timestamp = pair[1];
    if (pair[0] === 'v1' && pair[1]) received.push(pair[1]);
  }
  if (!timestamp || received.length === 0) throw new WebhookSignatureError('El header Facturear-Signature falta o está mal formado');

  const body = Buffer.from(rawBody);
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
  // El largo se mira antes: Node.js 6 lanza TypeError ante un hexadecimal incompleto
  if (!received.some(value => /^[\da-f]{64}$/i.test(value) && sameBytes(Buffer.from(value, 'hex'), expected))) throw new WebhookSignatureError('La firma no coincide');

  const tolerance = first(options.toleranceSeconds, 300);
  const now = first(options.now, Math.floor(Date.now() / 1000));
  if (tolerance > 0 && Math.abs(now - Number(timestamp)) > tolerance) throw new WebhookSignatureError('El aviso es demasiado viejo');
  return JSON.parse(body.toString());
}

// Transporte

/** Un intento. `timeoutMs` cuenta desde que sale el pedido hasta el último byte de la respuesta. */
function send(target, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = (target.protocol === 'http:' ? http : https).request(target);
    const timer = setTimeout(() => {
      reject(networkError('ETIMEDOUT', `La respuesta no terminó de llegar en ${timeoutMs} ms`));
      request.destroy();
    }, timeoutMs);
    const fail = error => {
      clearTimeout(timer);
      reject(error);
    };
    const cut = () => fail(networkError('ECONNRESET', 'La respuesta llegó cortada'));
    request.on('error', fail);
    request.on('response', response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', fail);
      response.on('close', cut);
      response.on('end', () => {
        // Hasta Node.js 12, una respuesta cortada también termina en `end`
        if (!response.complete) return cut();
        clearTimeout(timer);
        resolve({ status: response.statusCode, headers: response.headers, data: Buffer.concat(chunks) });
      });
    });
    request.end(body);
  });
}

function networkError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** El motivo va en el mensaje porque los Node.js viejos no muestran `cause`. */
function explain(cause, host) {
  const reason = cause.code || cause.message;
  if (/handshake failure|protocol version|unsupported protocol|no protocols|no ciphers/i.test(cause.message))
    return (
      `No se pudo abrir una conexión segura con ${host}. Hace falta TLS 1.2 o más nuevo con cifrados ECDHE-ECDSA, ` +
      `y este Node.js no los ofrece (${process.version}, OpenSSL ${process.versions.openssl}). ` +
      'Actualizá Node.js, o sacá las opciones que limitan TLS, como --tls-cipher-list.'
    );
  if (/CERT|SIGNATURE|altnames/.test(`${cause.code} ${cause.message}`))
    return `No se pudo verificar el certificado de ${host} (${reason}). Revisá la fecha de la máquina, y si un antivirus o un proxy abre las conexiones seguras.`;
  return `No hubo respuesta de ${host} (${reason})`;
}

function withQuery(path, query) {
  const pairs = Object.keys(query)
    .filter(name => first(query[name]) !== undefined)
    .map(name => `${encodeURIComponent(name)}=${encodeURIComponent(query[name])}`);
  const escaped = path.replace(/[^\x21-\x7e]+/g, encodeURIComponent);
  return pairs.length ? escaped + (escaped.indexOf('?') < 0 ? '?' : '&') + pairs.join('&') : escaped;
}

function parseObject(data) {
  try {
    const body = JSON.parse(text(data));
    return body !== null && typeof body === 'object' ? body : undefined;
  } catch (error) {
    return undefined;
  }
}

function decode(response, idempotencyKey) {
  const body = parseObject(response.data);
  if (!body) throw new ApiError(response.status, `http_${response.status}`, 'La respuesta no es JSON', undefined, {}, idempotencyKey);
  return body;
}

/** UTF-8 sin la marca inicial (BOM), que `JSON.parse` no acepta. */
const text = data => data.toString().replace(/^\uFEFF/, '');

/** El primer valor que no es null ni undefined. */
const first = (...values) => values.find(value => value !== undefined && value !== null);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const backoff = count => Math.min(500 * Math.pow(2, count), 8000) * (0.75 + Math.random() / 2);

/** UUID v4. `crypto.randomUUID` recién aparece en Node.js 14. */
function uuid() {
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** En tiempo constante. `crypto.timingSafeEqual` aparece en Node.js 6.6. */
const sameBytes = crypto.timingSafeEqual || ((a, b) => a.reduce((difference, byte, i) => difference | (byte ^ b[i]), 0) === 0);

module.exports = {
  Facturear,
  VERSION,
  caeOf,
  errorMessagesOf,
  verifyWebhook,
  InvoiceType,
  DocType,
  IvaRate,
  FacturearError,
  ApiError,
  ConnectionError,
  InvoiceRejectedError,
  BatchTimeoutError,
  WebhookSignatureError
};
