/** Tipos de facturear-legacy. Los campos de la API salen de https://www.facture.ar/openapi.json */
/// <reference types="node" />
import { Agent, IncomingHttpHeaders } from 'http';

export const VERSION: string;

export interface FacturearOptions {
  /** Por defecto, la variable de entorno FACTUREAR_API_KEY. */
  apiKey?: string;
  baseUrl?: string;
  /** Tiempo máximo de cada pedido, en milisegundos. Por defecto, 30.000. */
  timeoutMs?: number;
  /** Reintentos ante cortes, 5xx y 429. Por defecto, 3. */
  maxRetries?: number;
  /** Un `https.Agent` propio, por ejemplo para salir por un proxy. */
  agent?: Agent;
}

export interface IdempotencyOptions {
  /** Una clave por factura. Si no la mandás, el SDK genera un UUID. */
  idempotencyKey?: string;
}

export interface WaitOptions {
  /** Cuánto esperar a que termine el lote. Por defecto, 60.000. */
  waitMs?: number;
  /** Cada cuánto consultar. Por defecto, 1.000. */
  pollMs?: number;
}

export interface RequestOptions extends IdempotencyOptions {
  query?: Record<string, any>;
  body?: any;
  accept?: string;
}

export interface ApiResponse {
  status: number;
  /** Los nombres vienen en minúscula. */
  headers: IncomingHttpHeaders;
  data: Buffer;
}

/** Cliente de la API de facture.ar. La clave define el entorno: `test_sk_` prueba, `prod_sk_` emite de verdad. */
export class Facturear {
  readonly invoices: Invoices;
  readonly batches: Batches;
  readonly webhooks: Webhooks;
  constructor(options?: FacturearOptions);
  /** Un pedido a la API, con reintentos. Sirve para operaciones que el SDK todavía no cubre. */
  request(method: string, path: string, options?: RequestOptions): Promise<ApiResponse>;
  /** Igual que `request`, con la respuesta JSON ya leída. */
  json<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
  /** Un pedido que encola facturas: siempre lleva `Idempotency-Key`, la tuya o un UUID nuevo. */
  queue<T extends Queued>(method: string, path: string, body: any, options: IdempotencyOptions): Promise<T>;
}

export interface Invoices {
  /** Encola una factura. Responde enseguida, antes que ARCA: el resultado llega al lote o por webhook. */
  create(invoice: CreateInvoice, options?: IdempotencyOptions): Promise<Queued>;
  /** Encola de 1 a 500 facturas en un lote. La clave vale para el lote entero. */
  createBatch(invoices: CreateInvoice[], options?: IdempotencyOptions): Promise<Queued>;
  /**
   * Emite una factura y espera a ARCA. Devuelve la factura autorizada, o falla con
   * {@link InvoiceRejectedError} si la rechazó y con {@link BatchTimeoutError} si tarda más de `waitMs`.
   */
  createAndWait(invoice: CreateInvoice, options?: IdempotencyOptions & WaitOptions): Promise<Invoice>;
  list(params?: ListInvoicesParams): Promise<{ invoices: Invoice[]; pagination: Pagination }>;
  get(id: string): Promise<Invoice>;
  /** El PDF del comprobante. */
  pdf(id: string): Promise<Buffer>;
  /** La respuesta de ARCA en XML. */
  xml(id: string): Promise<string>;
  /** Manda el PDF por mail, a entre 1 y 5 direcciones. */
  email(id: string, to: string | string[], message?: string): Promise<{ sent: true; to: string[] }>;
  /** Anula la factura entera con una nota de crédito. En producción no se puede deshacer. */
  void(id: string, options?: IdempotencyOptions): Promise<QueuedCreditNote>;
  /** Anula la factura y espera la nota de crédito autorizada. */
  voidAndWait(id: string, options?: IdempotencyOptions & WaitOptions): Promise<Invoice>;
}

export interface Batches {
  get(id: string): Promise<Batch>;
  list(params?: { page?: number; limit?: number }): Promise<{ batches: Array<Record<string, unknown>>; pagination: Pagination }>;
  /** Agrega facturas a un lote que todavía no terminó. */
  add(id: string, invoices: CreateInvoice[], options?: IdempotencyOptions): Promise<Queued>;
  /** Vuelve a encolar un ítem en error, con los mismos datos. Hasta 5 veces por ítem. */
  retryItem(batchId: string, itemId: string): Promise<{ success: boolean; itemId: string; newStatus: 'pending'; manualRetryCount: number }>;
  /** Espera a que el lote termine, con o sin errores. */
  wait(id: string, options?: WaitOptions): Promise<Batch>;
}

export interface Webhooks {
  list(): Promise<Webhook[]>;
  /** Necesita una clave de producción. `secret` viene una sola vez: guardalo. */
  create(webhook: { url: string; events: WebhookEvent[]; headers?: Record<string, string> }): Promise<Webhook & { secret: string }>;
  update(id: string, changes: { url?: string; events?: WebhookEvent[]; headers?: Record<string, string> | null; isActive?: boolean }): Promise<Webhook>;
  delete(id: string): Promise<{ success: true }>;
}

/** El CAE y su vencimiento (AAAAMMDD), o null si ARCA no la autorizó. */
export function caeOf(invoice: Invoice): { cae: string; expiresAt: string } | null;

/** Por qué falló un ítem de un lote. */
export function errorMessagesOf(item: BatchItem): string[];

export interface VerifyOptions {
  /** Antigüedad máxima del aviso, en segundos. 0 la ignora. Por defecto, 300. */
  toleranceSeconds?: number;
  /** Hora actual en segundos, para pruebas. */
  now?: number;
}

/**
 * Verifica el header `Facturear-Signature` y devuelve el aviso.
 * `rawBody` es el cuerpo tal como llegó, antes de cualquier `JSON.parse`.
 */
export function verifyWebhook(rawBody: string | Uint8Array, signature: string | null | undefined, secret: string, options?: VerifyOptions): WebhookPayload;

export class FacturearError extends Error {
  /** La clave del pedido, si llevaba una. Reintentá con la misma: con otra saldría una segunda factura. */
  idempotencyKey?: string;
  constructor(message: string, idempotencyKey?: string, options?: { cause?: any });
}

/** La API respondió con un error. `code` es estable: usalo para decidir qué hacer. */
export class ApiError extends FacturearError {
  readonly status: number;
  readonly code: string;
  /** Qué conviene hacer, en palabras de la API. */
  readonly resolution: string | undefined;
  readonly body: Record<string, unknown>;
  /** Errores de validación, si los hay. */
  readonly details: unknown;
  constructor(status: number, code: string, message: string, resolution: string | undefined, body: Record<string, unknown>, idempotencyKey?: string);
}

/** No hubo respuesta: se cortó la conexión o se acabó el tiempo. El motivo está en `cause`. */
export class ConnectionError extends FacturearError {
  cause?: any;
}

/** ARCA rechazó la factura, o no pasó la validación. Corregila y mandala con una clave nueva. */
export class InvoiceRejectedError extends FacturearError {
  readonly messages: string[];
  readonly batchId: string;
  readonly item: BatchItem;
  constructor(messages: string[], batchId: string, item: BatchItem);
}

/**
 * El lote no terminó en el tiempo pedido. La factura todavía puede salir autorizada: seguí el lote
 * con `batches.wait(batchId)` y no la emitas de nuevo con otra clave.
 */
export class BatchTimeoutError extends FacturearError {
  readonly batchId: string;
  constructor(batchId: string);
}

export class WebhookSignatureError extends FacturearError {}

export type Environment = 'production' | 'homologation';

/** Códigos de ARCA para `invoiceType`. */
export const InvoiceType: {
  readonly FACTURA_A: 1;
  readonly NOTA_DEBITO_A: 2;
  readonly NOTA_CREDITO_A: 3;
  readonly FACTURA_B: 6;
  readonly NOTA_DEBITO_B: 7;
  readonly NOTA_CREDITO_B: 8;
  readonly FACTURA_C: 11;
  readonly NOTA_DEBITO_C: 12;
  readonly NOTA_CREDITO_C: 13;
  readonly FACTURA_E: 19;
  readonly NOTA_DEBITO_E: 20;
  readonly NOTA_CREDITO_E: 21;
};

/** Códigos de ARCA para `docTipo`. */
export const DocType: { readonly CUIT: 80; readonly CUIL: 86; readonly DNI: 96; readonly CONSUMIDOR_FINAL: 99; };

/** Códigos de ARCA para `iva[].id`. */
export const IvaRate: { readonly IVA_0: 3; readonly IVA_10_5: 4; readonly IVA_21: 5; readonly IVA_27: 6; readonly IVA_5: 8; readonly IVA_2_5: 9; };

export interface InvoiceLine {
  description: string;
  quantity: number;
  unitPrice: number;
  /** Porcentaje de descuento, de 0 a 100. */
  discount: number;
  /** Porcentaje de IVA. En comprobantes C va 0. */
  ivaRate: number;
  subtotal: number;
}

/** Datos del cliente del exterior, para la Factura E. */
export interface ExportData {
  /** 1 bienes, 2 servicios, 4 otros. */
  kind?: 1 | 2 | 4;
  /** Código de país de ARCA (212 es Estados Unidos). */
  country: number;
  /** CUIT país de ARCA. */
  countryCuit: number;
  taxId?: string;
  clientAddress: string;
  /** 1 español, 2 inglés, 3 portugués. */
  language?: 1 | 2 | 3;
  paymentDate?: string;
  paymentTerms?: string;
  incoterms?: string;
  incotermsDetail?: string;
  permit?: 'S' | 'N';
  paidInSameCurrency?: boolean;
  commercialNotes?: string;
}

/** Una factura para emitir. Solo `impTotal` es obligatorio: el resto sale de la configuración del CUIT. */
export interface CreateInvoice {
  /** Total, con IVA y tributos incluidos. */
  impTotal: number;
  /** CUIT emisor. Si no se manda, se usa el CUIT por defecto de la cuenta. */
  cuit?: string;
  cuitId?: string;
  description?: string;
  /** Código de ARCA, ver {@link DocType}. Por defecto 99, consumidor final. */
  docTipo?: number;
  docNro?: number;
  /** Condición frente al IVA del receptor: 1 responsable inscripto, 5 consumidor final, 6 monotributo. */
  condicionIVAReceptorId?: number;
  clientName?: string;
  clientAddress?: string;
  condicionVenta?: 'contado' | 'cuenta_corriente' | 'tarjeta_debito' | 'tarjeta_credito' | 'transferencia' | 'cheque' | 'otra';
  /** Manda el PDF a estos mails cuando ARCA autoriza (hasta 5). */
  emailTo?: string[];
  /** Código de ARCA, ver {@link InvoiceType}. */
  invoiceType?: number;
  ptoVta?: number;
  /** 1 productos, 2 servicios, 3 los dos. */
  concepto?: 1 | 2 | 3;
  /** Fecha del comprobante, AAAAMMDD. */
  cbteFch?: string;
  fchServDesde?: string;
  fchServHasta?: string;
  fchVtoPago?: string;
  /** Moneda, código de ARCA: PES, DOL, 060 (euro). */
  monId?: string;
  monCotiz?: number;
  export?: ExportData;
  impNeto?: number;
  impIVA?: number;
  impTrib?: number;
  impTotConc?: number;
  impOpEx?: number;
  /** Desglose por alícuota, ver {@link IvaRate}. */
  iva?: Array<{ id: number; baseImp: number; importe: number }>;
  tributos?: Array<{ id: number; desc: string; baseImp: number; alic: number; importe: number }>;
  opcionales?: Array<{ id: string; valor: string }>;
  compradores?: Array<{ docTipo: number; docNro: number; porcentaje: number }>;
  periodoAsoc?: { fchDesde: string; fchHasta: string };
  actividades?: Array<{ id: number }>;
  items?: InvoiceLine[];
  /** Comprobantes asociados: ARCA los exige en notas de crédito y débito. */
  cbtesAsoc?: Array<{ tipo: number; ptoVta: number; nro: number; cuit?: string; cbteFch?: string }>;
}

export interface Queued {
  status: 'processing';
  batchId: string;
  batch?: boolean;
  count?: number;
  message?: string;
  /** La clave con la que se mandó. Guardala: reenviar con la misma no duplica la factura. */
  idempotencyKey: string;
  /** true si es la respuesta guardada de un pedido anterior con la misma clave. */
  replayed: boolean;
}

export interface QueuedCreditNote extends Queued {
  /** La factura que se anula, por ejemplo "Factura C 0003-00000012". */
  voids: string;
}

export interface Invoice {
  id: string;
  environment: Environment;
  status: 'success' | 'error' | 'processing';
  amount: number;
  voucherNumber?: number;
  ptoVta?: number | null;
  invoiceType?: number | null;
  description?: string;
  errorMessage?: string;
  /** Lo que se mandó a ARCA. */
  feCAEReq?: Record<string, unknown>;
  /** Lo que respondió ARCA. Para el CAE, usá {@link caeOf}. */
  feCabResp?: Record<string, unknown> | null;
  cuit?: { number?: string } & Record<string, unknown>;
  /** Id de la nota de crédito que la anuló, si hay una (solo en `invoices.list`). */
  voidedBy?: string | null;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface Pagination {
  page: number;
  limit: number;
  totalCount: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export interface ListInvoicesParams {
  page?: number;
  /** De 1 a 100. */
  limit?: number;
  status?: 'success' | 'error' | 'processing';
  cuit?: string;
  cuitId?: string;
  /** Número de comprobante, sin el punto de venta. */
  comprobante?: string | number;
  tipo?: number;
  receptor?: string;
  search?: string;
}

export interface BatchItem {
  id: string;
  status: 'pending' | 'processing' | 'completed' | 'error';
  order: number;
  requestBody: Record<string, unknown>;
  responseBody: Record<string, unknown> | null;
  cuit?: { id: string; number: string } | null;
}

export interface Batch {
  id: string;
  status: 'pending' | 'processing' | 'completed' | 'completed_with_errors' | 'error';
  totalItems: number;
  processedItems: number;
  successfulItems: number;
  failedItems: number;
  environment: Environment;
  items: BatchItem[];
  createdAt?: string;
  updatedAt?: string;
}

export type WebhookEvent =
  | 'invoice.completed'
  | 'invoice.failed'
  | 'batch.completed'
  | 'draft.review_required'
  | 'dfe.message.received'
  | 'tax_account.updated';

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEvent[];
  headers?: Record<string, string> | null;
  isActive: boolean;
}

/** Lo que llega a tu servidor. Además trae los campos propios de cada evento. */
export interface WebhookPayload {
  /** El mismo en cada reintento: usalo para no procesar dos veces el mismo evento. */
  id: string;
  event: WebhookEvent;
  environment: Environment;
  timestamp: string;
  [key: string]: unknown;
}
