# facturear-node-legacy

SDK de [facture.ar](https://www.facture.ar) para versiones viejas de Node.js, desde la 6. Emite facturas electrónicas de ARCA (ex AFIP) con CAE: A, B, C, E y M, con sus notas de crédito y débito.

- Sin certificados ni WSAA en tu código: el CUIT se configura una vez en facture.ar.
- No duplica facturas: cada pedido lleva una `Idempotency-Key` y los reintentos usan la misma.
- Un solo archivo y ninguna dependencia. Trae los tipos de TypeScript.
- Las pruebas en homologación son gratis y no tienen límite.

Si tu sistema corre en Node.js 20 o más nuevo, usá [facturear-node](https://github.com/facturear/facturear-node): los métodos y las opciones se llaman igual.

*In English: [below](#in-english).*

## Instalación

Necesita Node.js 6 o más nuevo. El mismo archivo anda en las versiones actuales.

1. Bajá [el zip de la versión 0.1.0](https://github.com/facturear/facturear-node-legacy/archive/refs/tags/v0.1.0.zip).
2. Copiá `facturear.js` a tu proyecto y cargalo con `require('./facturear')`. Si usás TypeScript, copiá también `facturear.d.ts`.

O con npm, y ahí se carga con `require('facturear-legacy')`:

```bash
npm install https://github.com/facturear/facturear-node-legacy/archive/refs/tags/v0.1.0.tar.gz
```

Creá una API key en [facture.ar/app/api-keys](https://www.facture.ar/app/api-keys) y guardala en `FACTUREAR_API_KEY`. La clave define el entorno: con `test_sk_` las facturas son de prueba, sin valor fiscal; con `prod_sk_` son comprobantes reales. Emitir en producción por API necesita un [plan pago](https://www.facture.ar/precios).

## Emitir una factura

```js
const { Facturear, caeOf } = require('facturear-legacy');

const api = new Facturear(); // lee FACTUREAR_API_KEY

api.invoices.createAndWait({
  impTotal: 15000,
  description: 'Clase de guitarra'
}).then(factura => {
  const cae = caeOf(factura);
  console.log(factura.voucherNumber, cae && cae.cae);
}).catch(error => {
  console.error(error.message);
});
```

Los ejemplos usan promesas con `.then`. Con Node.js 8 o más nuevo también podés usar `await`.

Solo `impTotal` es obligatorio: el tipo de comprobante, el punto de venta y el concepto salen de la configuración de tu CUIT. Los campos tienen los nombres de ARCA y están todos en la [referencia de la API](https://docs.facture.ar/es/api-reference/index).

Una Factura B a un DNI, con el IVA discriminado y envío por mail:

```js
const { DocType, InvoiceType, IvaRate } = require('facturear-legacy');

api.invoices.createAndWait({
  invoiceType: InvoiceType.FACTURA_B,
  docTipo: DocType.DNI,
  docNro: 30111222,
  condicionIVAReceptorId: 5,
  clientName: 'Juan Pérez',
  impNeto: 10000,
  impIVA: 2100,
  impTotal: 12100,
  iva: [{ id: IvaRate.IVA_21, baseImp: 10000, importe: 2100 }],
  emailTo: ['cliente@example.com']
}).catch(error => {
  console.error(error.message);
});
```

## Reintentar sin duplicar

El SDK reintenta solo los cortes, los `5xx` y los `429`, siempre con la misma clave. Si tu proceso se puede caer en el medio, usá una clave propia, por ejemplo el número de pedido, y repetí el mismo pedido con ella:

```js
api.invoices.createAndWait(factura, { idempotencyKey: `pedido-${pedido.id}` }).catch(error => {
  console.error(error.message);
});
```

## Errores

| Error | Qué pasó | Qué hacer |
| --- | --- | --- |
| `InvoiceRejectedError` | ARCA la rechazó. El motivo está en `messages` | Corregila y mandala con una clave nueva |
| `BatchTimeoutError` | ARCA todavía no respondió | Seguí el lote con `api.batches.wait(error.batchId)`. No la emitas de nuevo: puede salir autorizada |
| `ApiError` | La API no aceptó el pedido: `status`, `code`, `message`, `resolution` | Decidí según `code` |
| `ConnectionError` | No hubo respuesta | Reintentá con `error.idempotencyKey` |

Todos traen `idempotencyKey` si el pedido llevaba una. Si `createAndWait` falla después de encolar la factura, reintentá con esa clave: con otra saldría una segunda.

Poné siempre un `.catch`. Hasta Node.js 14, una promesa que falla sin `.catch` deja un aviso en la consola y el programa sigue como si nada.

## Todo lo que hace

| Método | Para qué |
| --- | --- |
| `invoices.create`, `createAndWait`, `createBatch` | Emitir una factura o hasta 500 juntas |
| `invoices.list`, `get`, `pdf`, `xml` | Buscar facturas y bajar el PDF o la respuesta de ARCA |
| `invoices.email` | Mandar el PDF por mail |
| `invoices.void`, `voidAndWait` | Anular con una nota de crédito por el total |
| `batches.get`, `list`, `add`, `wait`, `retryItem` | Seguir y completar lotes |
| `webhooks.list`, `create`, `update`, `delete` | Administrar avisos (con clave de producción) |
| `verifyWebhook` | Comprobar la firma de un aviso |

## Webhooks

`verifyWebhook` necesita el cuerpo tal como llegó, antes de convertirlo de JSON:

```js
const express = require('express');
const { verifyWebhook } = require('facturear-legacy');

const app = express();
app.post('/webhooks/facturear', express.raw({ type: 'application/json' }), (req, res) => {
  const aviso = verifyWebhook(req.body, req.header('Facturear-Signature'), process.env.FACTUREAR_WEBHOOK_SECRET);
  if (aviso.event === 'invoice.completed') console.log(aviso.invoice);
  res.sendStatus(200);
});
```

`express.raw` existe desde Express 4.17. En uno más viejo, usá `require('body-parser').raw`.

## In English

Node.js 6+ SDK for [facture.ar](https://www.facture.ar), for systems that cannot move to a current version yet: issue Argentine electronic invoices (ARCA, formerly AFIP) and get the CAE, without handling WSAA certificates. One file, no dependencies. Create a free test key at [facture.ar/app/api-keys](https://www.facture.ar/app/api-keys), set `FACTUREAR_API_KEY` and call `api.invoices.createAndWait({ impTotal: 15000 })`. Retries reuse the same `Idempotency-Key`, so a network failure never issues the same invoice twice. Test keys run in ARCA homologation, free and without limits; production keys issue real vouchers.

## Más

- [Otros lenguajes](https://github.com/facturear)
- [Facturar desde Claude, ChatGPT o Cursor (MCP)](https://github.com/facturear/facturear-mcp)
- [Documentación](https://docs.facture.ar) y [OpenAPI](https://www.facture.ar/openapi.json)
- Ayuda: [facture.ar/soporte](https://www.facture.ar/soporte)

## Desarrollo

```bash
python3 test/mock_server.py &   # imita la API; no emite nada
npm test                        # no hace falta npm install, solo el comando openssl
```

Las pruebas corrieron en Node.js 6.0.0, 6.17.1, 8.17.0, 10.24.1, 12.22.12, 14.21.3, 16.20.2, 18.20.8, 20.20.2, 22.22.0, 24.24.0 y 26.15.1. Desde Node.js 6.0.0 también se comprobó la conexión segura con www.facture.ar.

Licencia MIT.
