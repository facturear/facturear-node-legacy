// Corre contra test/mock_server.py (python3 test/mock_server.py) o la URL de FACTUREAR_TEST_BASE_URL.
// node:test, async/await y assert.rejects no existen en Node.js 6: acá hay un reemplazo mínimo de cada uno.
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const util = require('util');
const vm = require('vm');
const facturear = require('../facturear.js');
const { ApiError, BatchTimeoutError, caeOf, ConnectionError, errorMessagesOf, Facturear, FacturearError, InvoiceRejectedError, verifyWebhook, WebhookSignatureError } = facturear;

const equal = assert.strictEqual;
const deepEqual = assert.deepStrictEqual;
const matches = (value, pattern) => assert(pattern.test(value), `${pattern} no coincide con: ${value}`);

const tests = [];
const test = (name, body) => tests.push({ name, body });
let cleanups = [];

/** async/await con generadores: `yield` espera la promesa. */
const run = generator =>
  new Promise((resolve, reject) => {
    const steps = generator();
    const step = (method, value) => {
      let next;
      try {
        next = steps[method](value);
      } catch (error) {
        return reject(error);
      }
      if (next.done) return resolve(next.value);
      Promise.resolve(next.value).then(result => step('next', result), error => step('throw', error));
    };
    step('next');
  });

/** Espera que la promesa falle, compara las propiedades dadas y devuelve el error. */
const rejects = (promise, expected) =>
  promise.then(
    value => assert.fail(value, expected, 'tenía que fallar', '!=='),
    error => {
      for (const name of Object.keys(expected || {})) deepEqual(error[name], expected[name], `${name}: ${util.inspect(error)}`);
      return error;
    }
  );

const uniqueKey = () => `prueba-${process.pid}-${Date.now()}-${Math.random()}`;
const baseUrl = process.env.FACTUREAR_TEST_BASE_URL || 'http://127.0.0.1:8765';
const api = new Facturear({ apiKey: 'test_sk_mock', baseUrl });
const wait = { pollMs: 10 };

const listen = server => {
  const sockets = [];
  const keep = socket => {
    sockets.push(socket);
    socket.on('error', () => {});
  };
  server.on('connection', keep).on('secureConnection', keep);
  cleanups.push(() => {
    server.close();
    sockets.forEach(socket => socket.destroy());
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
};

/** Un servidor que contesta la lista en orden y guarda los pedidos, y un cliente que le habla. */
const scripted = (answers, options) => {
  const calls = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      calls.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
      const next = answers.shift() || { status: 500, body: '{"code":"SIN_GUION"}' };
      if (typeof next === 'function') return next(request.socket, response);
      response.writeHead(next.status || 200, next.headers || {});
      response.end(next.body || '');
    });
  });
  server.keepAliveTimeout = 60000;
  return listen(server).then(port => {
    const url = `http://127.0.0.1:${port}`;
    return { calls, url, api: new Facturear(Object.assign({ apiKey: 'test_sk_mock', maxRetries: 0, baseUrl: url }, options)) };
  });
};
const queued = { body: '{"status":"processing","batchId":"bat_1"}' };
const cut = socket => socket.destroy();
const raw = text => socket => socket.end(text);

test('emite y espera el CAE', function* () {
  const invoice = yield api.invoices.createAndWait({ impTotal: 15000, description: 'Clase de guitarra' }, wait);
  equal(invoice.status, 'success');
  deepEqual(caeOf(invoice), { cae: '75123456789012', expiresAt: '20270110' });
  deepEqual(yield api.invoices.get(invoice.id), invoice);
  equal(caeOf({ feCabResp: null }), null);
});

test('la misma clave no duplica la factura', function* () {
  const idempotencyKey = uniqueKey();
  const first = yield api.invoices.create({ impTotal: 100 }, { idempotencyKey });
  const second = yield api.invoices.create({ impTotal: 100 }, { idempotencyKey });
  equal(second.batchId, first.batchId);
  deepEqual([first.replayed, second.replayed, second.idempotencyKey], [false, true, idempotencyKey]);
  yield rejects(api.invoices.create({ impTotal: 200 }, { idempotencyKey }), { status: 422, code: 'IDEMPOTENCY_KEY_REUSED', idempotencyKey });
});

test('reintenta un 503, un 429 y un corte sin duplicar', function* () {
  equal((yield api.invoices.create({ impTotal: 1, description: 'flaky' })).replayed, false);
  equal((yield api.invoices.create({ impTotal: 1, description: 'rate' })).replayed, false);
  // La primera vez se encoló y se cortó la conexión: el reintento recibe esa misma respuesta
  equal((yield api.invoices.create({ impTotal: 1, description: 'drop' })).replayed, true);
});

test('sin reintentos, un corte avisa con la clave usada', function* () {
  const once = new Facturear({ apiKey: 'test_sk_mock', baseUrl, maxRetries: 0 });
  const idempotencyKey = uniqueKey();
  const error = yield rejects(once.invoices.create({ impTotal: 1, description: 'drop' }, { idempotencyKey }), { name: 'ConnectionError', idempotencyKey });
  assert(error instanceof ConnectionError && error.cause instanceof Error);
  matches(error.message, /^No hubo respuesta de .+ \(ECONNRESET\)$/);
});

test('un rechazo de ARCA trae el motivo', function* () {
  const error = yield rejects(api.invoices.createAndWait({ impTotal: 1, description: 'reject' }, wait));
  assert(error instanceof InvoiceRejectedError);
  matches(error.messages[0], /^10016/);
  equal(error.message, error.messages[0]);
  equal(error.item.status, 'error');
  matches(error.batchId, /^bat_/);
});

test('si el lote no termina, avisa cuál es', function* () {
  const error = yield rejects(api.invoices.createAndWait({ impTotal: 1, description: 'stuck' }, { waitMs: 30, pollMs: 10 }));
  assert(error instanceof BatchTimeoutError);
  matches(error.batchId, /^bat_/);
  matches(error.message, /no emitas la factura de nuevo/);
});

test('los errores de la API traen código y qué hacer', function* () {
  const error = yield rejects(api.invoices.create({ impTotal: 1, description: 'plan' }), { status: 403, code: 'PLAN_REQUIRED', message: 'Tu plan no incluye la API en producción' });
  assert(error instanceof ApiError && error.resolution);
  equal(error.body.upgradeUrl, 'https://www.facture.ar/app/planes');
  equal((yield rejects(api.invoices.create({ impTotal: 0 }), { status: 400 })).details.length, 1);
  yield rejects(new Facturear({ apiKey: 'mala', baseUrl }).invoices.list(), { status: 401, code: 'unauthorized' });
});

test('lotes: crear, agregar, esperar y reintentar', function* () {
  const lote = yield api.invoices.createBatch([{ impTotal: 10 }, { impTotal: 20, description: 'reject' }]);
  equal((yield api.batches.add(lote.batchId, [{ impTotal: 30 }])).replayed, false);
  const batch = yield api.batches.wait(lote.batchId, wait);
  deepEqual([batch.status, batch.successfulItems, batch.failedItems], ['completed_with_errors', 2, 1]);
  const failed = batch.items.find(item => item.status === 'error');
  equal((yield api.batches.retryItem(batch.id, failed.id)).newStatus, 'pending');
  equal((yield api.batches.wait(batch.id, wait)).status, 'completed');
  equal((yield api.batches.list({ limit: 1 })).batches.length, 1);
});

test('listar, PDF, XML, mail y anular', function* () {
  const invoice = yield api.invoices.createAndWait({ impTotal: 500, clientName: 'Ana Ñandú', docTipo: 80, docNro: 20111111112 }, wait);
  deepEqual([invoice.feCAEReq.clientName, invoice.feCAEReq.docNro], ['Ana Ñandú', 20111111112]);
  const page = yield api.invoices.list({ receptor: 'Ñandú', limit: 5, status: 'success', cuit: undefined });
  equal(page.invoices[0].id, invoice.id);
  equal(page.pagination.limit, 5);
  const pdf = yield api.invoices.pdf(invoice.id);
  assert(Buffer.isBuffer(pdf));
  equal(pdf.toString(), '%PDF-1.4\n% factura de prueba\n%%EOF\n');
  equal(yield api.invoices.xml(invoice.id), '<FECAESolicitarResponse/>');
  deepEqual((yield api.invoices.email(invoice.id, ['ana@example.com'])).to, ['ana@example.com']);
  equal((yield api.invoices.voidAndWait(invoice.id, wait)).invoiceType, 13);
  assert((yield rejects(api.invoices.void(invoice.id), { status: 409 })).body.creditNoteId);
});

test('webhooks: administrar', function* () {
  const hook = { url: 'https://example.com/facturear', events: ['invoice.completed'] };
  yield rejects(api.webhooks.create(hook), { code: 'TEST_KEY_READ_ONLY' });
  const production = new Facturear({ apiKey: 'prod_sk_mock', baseUrl });
  const created = yield production.webhooks.create(hook);
  equal(created.secret, 'whsec_mock');
  equal((yield production.webhooks.update(created.id, { isActive: false })).isActive, false);
  assert((yield production.webhooks.list()).some(item => item.id === created.id));
  deepEqual(yield production.webhooks.delete(created.id), { success: true });
});

test('webhooks: verificar la firma', function* () {
  const body = '{"id":"evt_1","event":"invoice.completed","nota":"ñ"}';
  const good = '2f31fa4796029b784fe9935a545ef51042e48ecc01c8635cd97ccb195532bbfa';
  const signature = `t=1700000000,v1=${good}`;
  const at = { now: 1700000100 };
  const refuses = (rawBody, header, secret, options) => assert.throws(() => verifyWebhook(rawBody, header, secret, options), WebhookSignatureError);
  equal(verifyWebhook(body, signature, 'whsec_test', at).nota, 'ñ');
  equal(verifyWebhook(Buffer.from(body), signature, 'whsec_test', at).id, 'evt_1');
  equal(verifyWebhook(new Uint8Array(Buffer.from(body)), signature, 'whsec_test', at).nota, 'ñ');
  equal(verifyWebhook(body, `t=1700000000, v1=${good.replace('2', '3')}, v1=${good}`, 'whsec_test', at).id, 'evt_1');
  equal(verifyWebhook(body, signature, 'whsec_test', { toleranceSeconds: 0 }).id, 'evt_1');
  refuses(body + ' ', signature, 'whsec_test', at);
  refuses(body, signature, 'whsec_otro', at);
  refuses(body, signature, '', at);
  refuses(body, signature, undefined, at);
  refuses(JSON.parse(body), signature, 'whsec_test', at);
  refuses(body, signature, 'whsec_test');
  for (const now of [1700000301, 1699999699]) refuses(body, signature, 'whsec_test', { now });
  // 'v1=abc' y la firma recortada tienen hexadecimales incompletos: en Node.js 6 no puede salir un TypeError
  for (const bad of [null, undefined, '', 't=1700000000', 'v1=00', 't=x,v1=zz', 't=1700000000,v1=abc', signature.slice(0, -1), signature + '0']) refuses(body, bad, 'whsec_test', at);
  // Con la firma mal, el cuerpo ni se lee
  refuses('no es JSON', signature, 'whsec_test', at);
});

test('si falla el seguimiento, el error conserva la clave con la que se encoló', function* () {
  for (const failure of [cut, { status: 500 }, { body: '<html>' }, { body: '{"status":"completed","items":[]}' }]) {
    const mine = yield scripted([queued, failure]);
    yield rejects(mine.api.invoices.createAndWait({ impTotal: 1 }, { idempotencyKey: 'pedido-7' }), { idempotencyKey: 'pedido-7' });
    const generated = yield scripted([queued, failure]);
    const error = yield rejects(generated.api.invoices.voidAndWait('inv_1'));
    assert(error instanceof FacturearError && error.idempotencyKey);
    equal(error.idempotencyKey, generated.calls[0].headers['idempotency-key']);
  }
  const done = { body: '{"id":"bat_1","status":"completed","items":[{"status":"completed","responseBody":{"invoiceId":"inv_1"}}]}' };
  const late = yield scripted([queued, done, { status: 404 }]);
  yield rejects(late.api.invoices.createAndWait({ impTotal: 1 }, { idempotencyKey: 'pedido-7' }), { code: 'http_404', idempotencyKey: 'pedido-7' });
  for (const description of ['reject', 'stuck']) {
    const idempotencyKey = uniqueKey();
    yield rejects(api.invoices.createAndWait({ impTotal: 1, description }, { waitMs: 60, pollMs: 10, idempotencyKey }), { idempotencyKey });
  }
});

test('una clave de idempotencia inválida no llega a mandarse', function* () {
  const { api: client, calls } = yield scripted([]);
  for (const idempotencyKey of ['', 'ñ', 'a\nb', 'x'.repeat(256), 123, {}]) matches((yield rejects(client.invoices.create({ impTotal: 1 }, { idempotencyKey }))).message, /^idempotencyKey/);
  equal(calls.length, 0);
});

test('la API key no aparece en los errores ni al imprimir el cliente', function* () {
  for (const apiKey of ['test_sk_se\ncreta', 'test_sk_secretañ']) {
    try {
      new Facturear({ apiKey });
      assert(false, 'tenía que fallar');
    } catch (error) {
      assert(error instanceof FacturearError && !/creta/.test(error.stack));
    }
  }
  const everything = value => util.inspect(value, { showHidden: true, depth: null });
  const { api: client, calls } = yield scripted([{ body: '[]' }, cut, { status: 401 }], { apiKey: ' test_sk_secreta\n' });
  assert(!/secreta/.test(everything(client)));
  deepEqual(yield client.webhooks.list(), []);
  equal(calls[0].headers['x-api-key'], 'test_sk_secreta');
  assert(!/secreta/.test(everything(yield rejects(client.webhooks.list(), { name: 'ConnectionError' }))));
  assert(!/secreta/.test(everything(yield rejects(client.webhooks.list(), { name: 'ApiError' }))));
});

test('la clave sale de FACTUREAR_API_KEY, y sin clave avisa dónde crearla', function* () {
  const saved = process.env.FACTUREAR_API_KEY;
  process.env.FACTUREAR_API_KEY = 'test_sk_entorno';
  const { api: client, calls } = yield scripted([{ body: '[]' }], { apiKey: undefined });
  yield client.webhooks.list();
  equal(calls[0].headers['x-api-key'], 'test_sk_entorno');
  delete process.env.FACTUREAR_API_KEY;
  for (const options of [undefined, {}, { apiKey: ' ' }]) assert.throws(() => new Facturear(options), /Falta la API key.*https:\/\/www\.facture\.ar\/app\/api-keys/);
  if (saved !== undefined) process.env.FACTUREAR_API_KEY = saved;
  for (const bad of ['www.facture.ar', 'ftp://facture.ar', 'https://a:b@facture.ar', '']) assert.throws(() => new Facturear({ apiKey: 'x', baseUrl: bad }), /baseUrl/);
});

test('respuestas raras: 2xx sin JSON, redirecciones y 5xx sin cuerpo', function* () {
  for (const body of ['<html>', '', 'null', '7'])
    yield rejects((yield scripted([{ body }])).api.invoices.create({ impTotal: 1 }, { idempotencyKey: 'k' }), { name: 'ApiError', code: 'http_200', idempotencyKey: 'k' });
  const redirect = yield scripted([{ status: 302, headers: { location: 'https://example.com' } }], { maxRetries: 3 });
  yield rejects(redirect.api.invoices.list(), { name: 'ApiError', code: 'http_302' });
  equal(redirect.calls.length, 1);
  yield rejects((yield scripted([{ status: 502 }])).api.invoices.list(), { code: 'http_502', message: 'HTTP 502' });
  // TextDecoder saltea la marca inicial de UTF-8; Buffer no
  deepEqual(yield (yield scripted([{ body: '\ufeff{"id":"ñ"}' }])).api.invoices.get('a'), { id: 'ñ' });
});

test('un POST sin clave no se repite ante un 5xx ni ante un corte', function* () {
  const { api: client, calls } = yield scripted([{ status: 503 }, { status: 503 }, cut], { maxRetries: 3 });
  yield rejects(client.invoices.email('inv_1', 'ana@example.com'), { status: 503 });
  yield rejects(client.request('post', '/api/invoices/inv_1/email'), { status: 503 });
  yield rejects(client.invoices.email('inv_1', 'ana@example.com'), { name: 'ConnectionError', idempotencyKey: undefined });
  equal(calls.length, 3);
});

test('un 409 en curso se reintenta con la misma clave y los mismos bytes', function* () {
  const busy = { status: 409, body: '{"code":"IDEMPOTENCY_KEY_IN_PROGRESS"}', headers: { 'retry-after': '0' } };
  const { api: client, calls } = yield scripted([busy, queued], { maxRetries: 1 });
  equal((yield client.invoices.create({ impTotal: 1, clientName: 'Ana Ñandú' })).batchId, 'bat_1');
  matches(calls[0].headers['idempotency-key'], /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  equal(calls[0].headers['idempotency-key'], calls[1].headers['idempotency-key']);
  equal(calls[0].body, calls[1].body);
});

test('un 429 sin Retry-After no se reintenta', function* () {
  const { api: client, calls } = yield scripted([{ status: 429 }, { status: 429, headers: { 'retry-after': '0' } }, { body: '[]' }], { maxRetries: 3 });
  yield rejects(client.webhooks.list(), { status: 429 });
  yield client.webhooks.list();
  equal(calls.length, 3);
});

test('lo que viaja: headers, rutas, números y acentos', function* () {
  const { api: client, calls } = yield scripted([queued, { body: '{}' }, { body: '{}' }, { body: '{}' }, { body: '{}' }]);
  yield client.invoices.create({ impTotal: 1210.5, docNro: 20111111112, clientName: 'Ana Ñandú', cuit: undefined });
  yield client.invoices.get('a/b ñ?');
  yield client.invoices.list({ receptor: 'Ana & Ñandú', limit: 5, page: undefined, search: null });
  yield client.webhooks.delete('wh_1');
  yield client.json('GET', '/api/ñ?a=1', { query: { b: 2 } });
  equal(calls[0].body, '{"impTotal":1210.5,"docNro":20111111112,"clientName":"Ana Ñandú"}');
  equal(calls[0].headers['content-type'], 'application/json');
  equal(calls[0].headers['content-length'], String(Buffer.byteLength(calls[0].body)));
  equal(calls[0].headers['user-agent'], `facturear-node-legacy/${facturear.VERSION}`);
  equal(facturear.VERSION, require('../package.json').version);
  deepEqual(calls.slice(1).map(call => `${call.method} ${call.url}`), [
    'GET /api/invoices/a%2Fb%20%C3%B1%3F',
    'GET /api/invoices?receptor=Ana%20%26%20%C3%91and%C3%BA&limit=5',
    'DELETE /api/webhooks/wh_1',
    'GET /api/%C3%B1?a=1&b=2'
  ]);
  for (const call of calls.slice(1)) deepEqual([call.headers.accept, call.headers['content-type'], call.headers['idempotency-key']], ['application/json', undefined, undefined]);
});

test('request devuelve los headers en minúscula y los datos en un Buffer', function* () {
  const { api: client } = yield scripted([{ body: 'ñ', headers: { 'X-Request-Id': 'abc' } }]);
  const response = yield client.request('GET', '/x');
  deepEqual([response.status, response.headers['x-request-id'], response.data.toString()], [200, 'abc', 'ñ']);
});

test('el tiempo máximo cuenta también el cuerpo', function* () {
  // Un byte cada 20 ms: la conexión nunca queda quieta, pero la respuesta no termina
  const drip = (socket, response) => {
    response.writeHead(200, { 'content-length': '100000' });
    const timer = setInterval(() => response.write('x'), 20);
    socket.on('close', () => clearInterval(timer));
  };
  const silent = () => {};
  for (const slow of [drip, silent]) {
    const { api: client } = yield scripted([slow], { timeoutMs: 200 });
    const start = Date.now();
    const error = yield rejects(client.invoices.pdf('inv_1'), { name: 'ConnectionError' });
    equal(error.cause.code, 'ETIMEDOUT');
    matches(error.message, /\(ETIMEDOUT\)$/);
    const elapsed = Date.now() - start;
    assert(elapsed >= 190 && elapsed < 2000, `${elapsed} ms`);
  }
  // Un servidor que acepta la conexión y no contesta el saludo de TLS
  const mute = `https://127.0.0.1:${yield listen(net.createServer(() => {}))}`;
  const error = yield rejects(new Facturear({ apiKey: 'test_sk_mock', baseUrl: mute, timeoutMs: 200, maxRetries: 0 }).webhooks.list(), { name: 'ConnectionError' });
  equal(error.cause.code, 'ETIMEDOUT');
  const { api: client, calls } = yield scripted([drip, queued], { timeoutMs: 200, maxRetries: 1 });
  equal((yield client.invoices.create({ impTotal: 1 })).batchId, 'bat_1');
  equal(calls[0].headers['idempotency-key'], calls[1].headers['idempotency-key']);
});

test('una respuesta cortada es un ConnectionError, nunca un éxito', function* () {
  const partial = [
    'HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{"id":"inv_1"}',
    'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\ne\r\n{"id":"inv_1"}\r\n',
    'HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n',
    'HTTP/1.1 200 OK\r\ncontent-le'
  ];
  for (const text of partial) {
    yield rejects((yield scripted([raw(text)])).api.invoices.get('inv_1'), { name: 'ConnectionError' });
    yield rejects((yield scripted([raw(text)])).api.invoices.pdf('inv_1'), { name: 'ConnectionError' });
    const retried = yield scripted([raw(text), { body: '{"id":"inv_1"}' }], { maxRetries: 1 });
    deepEqual(yield retried.api.invoices.get('inv_1'), { id: 'inv_1' });
  }
  // Sin content-length ni chunked, el cierre de la conexión es el final normal
  const closed = yield scripted([raw('HTTP/1.1 200 OK\r\n\r\n{"id":"inv_1"}')]);
  deepEqual(yield closed.api.invoices.get('inv_1'), { id: 'inv_1' });
});

test('una conexión que queda abierta no frena la salida del proceso', function* () {
  const script = `
    const { Facturear } = require(${JSON.stringify(require.resolve('../facturear.js'))});
    const agent = process.argv[1] === 'propio' ? new (require('http').Agent)({ keepAlive: true }) : undefined;
    new Facturear({ apiKey: 'test_sk_mock', baseUrl: process.argv[2], agent }).webhooks.list().then(() => console.log('listo'));`;
  for (const agent of ['propio', 'comun']) {
    const { url, calls } = yield scripted([{ body: '[]' }]);
    const elapsed = yield new Promise((resolve, reject) => {
      const child = childProcess.spawn(process.execPath, process.execArgv.concat('-e', script, agent, url), { stdio: ['ignore', 'pipe', 'inherit'] });
      let finished;
      child.stdout.on('data', () => (finished = Date.now()));
      child.on('error', reject);
      child.on('exit', code => (code === 0 && finished ? resolve(Date.now() - finished) : reject(new Error(`salió con ${code}`))));
    });
    if (agent === 'propio') equal(calls[0].headers.connection.toLowerCase(), 'keep-alive');
    assert(elapsed < 2000, `${agent}: tardó ${elapsed} ms en salir`);
  }
});

/** Un certificado ECDSA de 127.0.0.1 y su clave, hechos en el momento con el comando openssl. */
const tls = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facturear-'));
  const file = name => path.join(dir, name);
  const config = '[req]\ndistinguished_name = dn\nx509_extensions = ext\nprompt = no\n[dn]\nCN = 127.0.0.1\n[ext]\nsubjectAltName = IP:127.0.0.1\nbasicConstraints = CA:TRUE\n';
  fs.writeFileSync(file('conf'), config);
  const openssl = args => childProcess.execFileSync('openssl', args, { stdio: 'pipe' });
  openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', file('key')]);
  openssl(['req', '-x509', '-new', '-sha256', '-days', '2', '-key', file('key'), '-config', file('conf'), '-out', file('cert')]);
  const pair = { key: fs.readFileSync(file('key')), cert: fs.readFileSync(file('cert')) };
  for (const name of ['conf', 'key', 'cert']) fs.unlinkSync(file(name));
  fs.rmdirSync(dir);
  return pair;
})();

test('TLS: acepta un certificado ECDSA de confianza y rechaza uno desconocido', function* () {
  let requests = 0;
  const server = https.createServer(tls, (request, response) => {
    requests++;
    response.end('[]');
  });
  const url = `https://127.0.0.1:${yield listen(server)}`;
  const client = agent => new Facturear({ apiKey: 'test_sk_mock', baseUrl: url, maxRetries: 0, agent });
  deepEqual(yield client(new https.Agent({ ca: tls.cert })).webhooks.list(), []);
  const error = yield rejects(client().webhooks.list(), { name: 'ConnectionError' });
  matches(error.message, /^No se pudo verificar el certificado de 127\.0\.0\.1:\d+ \(DEPTH_ZERO_SELF_SIGNED_CERT\)/);
  equal(requests, 1);
});

test('TLS: si no se puede negociar, el error dice por qué', function* () {
  const explains = error => {
    matches(error.message, /Hace falta TLS 1\.2/);
    matches(error.message, /Actualizá Node\.js/);
    assert(error.message.indexOf(process.version) > 0);
  };
  // Un cliente sin cifrados ECDSA contra un certificado ECDSA, como el de facture.ar
  const server = https.createServer(tls);
  const agent = new https.Agent({ ca: tls.cert, ciphers: 'ECDHE-RSA-AES128-GCM-SHA256', secureProtocol: 'TLSv1_2_method' });
  const noEcdsa = new Facturear({ apiKey: 'test_sk_mock', baseUrl: `https://127.0.0.1:${yield listen(server)}`, maxRetries: 0, agent });
  explains(yield rejects(noEcdsa.webhooks.list(), { name: 'ConnectionError' }));
  // Las dos alertas con las que un servidor corta la negociación: protocol_version y handshake_failure
  for (const alert of [70, 40]) {
    const refuses = net.createServer(socket => socket.once('data', () => socket.end(Buffer.from([0x15, 3, 1, 0, 2, 2, alert]))));
    const old = new Facturear({ apiKey: 'test_sk_mock', baseUrl: `https://127.0.0.1:${yield listen(refuses)}`, maxRetries: 0 });
    explains(yield rejects(old.webhooks.list(), { name: 'ConnectionError' }));
  }
});

test('los errores conservan nombre, clase y stack', function* () {
  const samples = {
    FacturearError: new FacturearError('motivo', 'k'),
    ApiError: new ApiError(400, 'c', 'motivo', undefined, {}, 'k'),
    ConnectionError: new ConnectionError('motivo', 'k', { cause: new Error('x') }),
    InvoiceRejectedError: new InvoiceRejectedError(['motivo'], 'bat_1', {}),
    BatchTimeoutError: new BatchTimeoutError('bat_1'),
    WebhookSignatureError: new WebhookSignatureError('motivo')
  };
  for (const name of Object.keys(samples)) {
    const error = samples[name];
    assert(error instanceof Error && error instanceof FacturearError && error instanceof facturear[name]);
    equal(error.name, name);
    equal(Object.prototype.toString.call(error), '[object Error]');
    equal(error.stack.split('\n')[0], `${name}: ${error.message}`);
    matches(error.stack, /test\.js/);
    equal(Object.keys(error).indexOf('name'), -1);
  }
  assert(!(samples.ApiError instanceof ConnectionError));
  equal(new InvoiceRejectedError([], 'bat_1', {}).message, 'La factura fue rechazada');
});

test('motivos de un ítem con error', function* () {
  const of = responseBody => errorMessagesOf({ responseBody });
  deepEqual(of({ errorMessages: ['a', 'b'] }), ['a', 'b']);
  deepEqual(of({ errorMessages: 'a' }), ['a']);
  deepEqual(of({ errorMessages: [], error: 'b' }), ['b']);
  deepEqual(of({ errorMessages: [{ a: 1 }] }), ['{"a":1}']);
  deepEqual(of(null), []);
});

test('los ejemplos del README funcionan', function* () {
  const blocks = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8').match(/```js\n[^]*?```/g).map(block => block.slice(6, -3));
  equal(blocks.length, 4);
  let route;
  const express = Object.assign(() => ({ post: (url, parser, handler) => (route = { url, parser, handler }) }), { raw: options => options });
  const modules = { express, 'facturear-legacy': Object.assign({}, facturear, { Facturear: class extends Facturear {
    constructor(options) {
      super(Object.assign({ apiKey: 'test_sk_mock', baseUrl }, options));
    }
  } }) };
  const output = [];
  const log = console.log;
  const logError = console.error;
  const scope = { require: name => modules[name], pedido: { id: uniqueKey() }, factura: { impTotal: 100 } };
  Object.assign(global, scope);
  console.log = (...values) => output.push(values);
  console.error = (...values) => output.push(['ERROR'].concat(values));
  try {
    for (const block of blocks) yield vm.runInThisContext(block);
    equal(route.url, '/webhooks/facturear');
    deepEqual(route.parser, { type: 'application/json' });
    const body = Buffer.from('{"event":"invoice.completed","invoice":{"id":"inv_1"}}');
    const t = Math.floor(Date.now() / 1000);
    const v1 = require('crypto').createHmac('sha256', 'whsec_test').update(`${t}.${body}`).digest('hex');
    process.env.FACTUREAR_WEBHOOK_SECRET = 'whsec_test';
    route.handler({ body, header: name => ({ 'Facturear-Signature': `t=${t},v1=${v1}` })[name] }, { sendStatus: status => output.push([status]) });
  } finally {
    console.log = log;
    console.error = logError;
    delete process.env.FACTUREAR_WEBHOOK_SECRET;
    for (const name of Object.keys(scope)) delete global[name];
  }
  equal(output.length, 3, util.inspect(output));
  assert(output[0][0] > 0 && output[0][1] === '75123456789012', util.inspect(output));
  deepEqual(output.slice(1), [[{ id: 'inv_1' }], [200]]);
});

let failed = 0;
tests
  .reduce(
    (previous, item) =>
      previous
        .then(() => run(item.body))
        .then(
          () => console.log(`ok     ${item.name}`),
          error => {
            failed++;
            console.log(`FALLA  ${item.name}\n${error.stack}`);
          }
        )
        .then(() => {
          cleanups.forEach(cleanup => cleanup());
          cleanups = [];
        }),
    Promise.resolve()
  )
  .then(() => {
    console.log(`\nNode.js ${process.version}: ${tests.length - failed} bien, ${failed} mal`);
    // Sin process.exit: si algo quedara abierto, las pruebas no terminarían
    process.exitCode = failed ? 1 : 0;
  });
