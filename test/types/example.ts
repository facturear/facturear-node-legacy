// No se ejecuta: comprueba que facturear.d.ts acepte el uso normal del SDK.
import { Agent } from 'https';
import {
  ApiError, Batch, BatchTimeoutError, caeOf, ConnectionError, CreateInvoice, DocType, errorMessagesOf, Facturear, FacturearError, Invoice,
  InvoiceRejectedError, InvoiceType, IvaRate, Queued, verifyWebhook, VERSION, WebhookSignatureError
} from 'facturear-legacy';

const api = new Facturear({ apiKey: 'test_sk_x', baseUrl: 'https://www.facture.ar', timeoutMs: 10000, maxRetries: 2, agent: new Agent({ keepAlive: true }) });
new Facturear();

const data: CreateInvoice = {
  invoiceType: InvoiceType.FACTURA_B,
  docTipo: DocType.CUIT,
  docNro: 20111111112,
  impTotal: 12100,
  iva: [{ id: IvaRate.IVA_21, baseImp: 10000, importe: 2100 }],
  emailTo: ['cliente@example.com']
};

api.invoices.createAndWait(data, { idempotencyKey: 'pedido-1', waitMs: 90000, pollMs: 500 }).then((invoice: Invoice) => {
  const cae = caeOf(invoice);
  const line: string = `${invoice.voucherNumber} ${cae && cae.cae} ${VERSION}`;
  return line;
}).catch(error => {
  if (error instanceof ApiError) return `${error.status} ${error.code} ${error.resolution} ${error.body['upgradeUrl']} ${error.details}`;
  if (error instanceof InvoiceRejectedError) return error.messages.join() + errorMessagesOf(error.item).join() + error.batchId;
  if (error instanceof BatchTimeoutError) return error.batchId;
  if (error instanceof ConnectionError) return `${error.cause && error.cause.code} ${error.idempotencyKey}`;
  if (error instanceof WebhookSignatureError || error instanceof FacturearError) return error.name + error.stack;
  throw error;
});

api.invoices.create(data).then((queued: Queued) => api.batches.wait(queued.batchId, { waitMs: 1000 })).then((batch: Batch) => batch.items[0].status);
api.invoices.createBatch([data, { impTotal: 1 }]).then(queued => api.batches.add(queued.batchId, [data], { idempotencyKey: 'k' })).then(queued => queued.replayed);
api.invoices.list({ receptor: 'Ñandú', limit: 5, status: 'success' }).then(page => page.invoices.length + page.pagination.totalCount);
api.invoices.pdf('inv_1').then(pdf => pdf.toString('base64'));
api.invoices.xml('inv_1').then(xml => xml.length);
api.invoices.email('inv_1', ['ana@example.com'], 'Hola').then(sent => sent.to);
api.invoices.void('inv_1').then(note => note.voids);
api.invoices.voidAndWait('inv_1', { pollMs: 1 }).then(note => note.invoiceType);
api.batches.retryItem('bat_1', 'job_1').then(item => item.newStatus);
api.webhooks.create({ url: 'https://example.com', events: ['invoice.completed'] }).then(hook => api.webhooks.update(hook.id, { isActive: hook.secret === '' }));
api.webhooks.delete('wh_1').then(answer => answer.success);
api.request('GET', '/api/invoices', { query: { limit: 1 }, accept: 'application/json' }).then(answer => [answer.headers['x-request-id'], answer.data.length]);
api.json<{ ok: boolean }>('GET', '/x').then(answer => answer.ok);

const event = verifyWebhook(Buffer.from('{}'), undefined, process.env.FACTUREAR_WEBHOOK_SECRET as string, { toleranceSeconds: 60 });
if (event.event === 'invoice.completed') console.log(event.invoice);
