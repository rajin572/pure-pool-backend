/*
 * "Condiciones del servicio": the page added to every quote PDF and the text the customer accepts on
 * the quote screen. The clauses are the client's own text (quote example PRE-2026-0002, received
 * 21 December 2026); do not reword them. When the client changes them, raise SERVICE_TERMS_VERSION and
 * keep the old text: a quote stores the version it was sent with.
 */
export const SERVICE_TERMS_VERSION = '2026-12';

export const SERVICE_TERMS = [
  {
    title: '1. Objeto y alcance',
    paragraphs: [
      'Suministro, instalación, mantenimiento y reparación de sistemas de tratamiento de agua, según los servicios y precios expresamente incluidos en el presupuesto aceptado.',
    ],
  },
  {
    title: '2. Instalación y plazos',
    paragraphs: [
      'Instalación conforme a criterios técnicos y de seguridad. Los plazos son estimativos y podrán variar por meteorología, falta de acceso, retrasos de proveedores o causas ajenas a PUREPOOL.',
    ],
  },
  {
    title: '3. Obligaciones del cliente',
    paragraphs: [
      'Facilitar acceso y condiciones seguras de trabajo; comunicar incidencias relevantes, no manipular los equipos sin autorización y cumplir los pagos acordados.',
    ],
  },
  {
    title: '4. Garantía y exclusiones',
    paragraphs: [
      'Garantía comercial de 1 año para defectos de fabricación o reparación atribuidos a PUREPOOL, sin perjuicio de la garantía legal aplicable.',
      'No cubre daños causados por uso indebido, manipulación o reparación no autorizada, sobretensiones, vandalismo, inundaciones, incendios o fenómenos meteorológicos, sin limitar derechos legales.',
    ],
  },
  {
    title: '5. Cancelaciones',
    paragraphs: [
      'Se comunicarán por escrito. Si la instalación ha comenzado, podrán facturarse materiales adquiridos, trabajos realizados, desplazamientos y costes administrativos efectivamente incurridos, justificados y legalmente procedentes. Se respetará el derecho de desistimiento cuando corresponda.',
    ],
  },
  {
    title: '6. Responsabilidad y fuerza mayor',
    paragraphs: [
      'PUREPOOL responderá por los daños imputables a su actuación conforme a la ley. Los límites de responsabilidad solo se aplicarán cuando sean legalmente válidos.',
      'Los retrasos por causas fuera de su control razonable, como catástrofes, huelgas, restricciones o cortes de suministro, se comunicarán al cliente.',
    ],
  },
  {
    title: '7. Datos y confidencialidad',
    paragraphs: [
      'Datos personales tratados para gestionar la relación contractual conforme al RGPD y normativa aplicable. Ambas partes mantendrán la confidencialidad de la información técnica, económica y comercial.',
    ],
  },
  {
    title: '8. Documentación y cambios',
    paragraphs: [
      'La documentación propia de PUREPOOL no podrá reproducirse sin autorización. Los cambios contractuales se comunicarán y acordarán cuando sea necesario; no limitarán derechos adquiridos. La nulidad de una cláusula no afectará a las restantes.',
    ],
  },
  {
    title: '9. Legislación y aceptación',
    paragraphs: [
      'Legislación española y tribunales legalmente competentes. La firma confirma la aceptación del presupuesto y de estas condiciones entregadas al cliente, sin renuncia a derechos imperativos.',
    ],
  },
];

const column = (clauses) =>
  clauses.flatMap(({ title, paragraphs }) => [
    { type: 'heading', text: title },
    ...paragraphs.map((text) => ({ text })),
  ]);

// The visit calendar and the price per visit on the client's example belong to one plan ("Balance")
// that is not in the catalog, so only the plan's own yearly visits are printed here.
export const serviceTermsPage = (plan) => [
  { type: 'page' },
  { type: 'title', text: 'Condiciones del servicio' },
  { type: 'subtitle', text: `PurePool${plan ? ` ${plan.name}` : ''} · Resumen contractual` },
  ...(plan?.visitsPerYear
    ? [
        { type: 'heading', text: 'Plan de control y mantenimiento' },
        { type: 'row', left: 'Total anual', right: `${plan.visitsPerYear} visitas` },
        {
          text: 'Distribución orientativa. Calendario y frecuencia definitiva pendientes de acordar por escrito.',
        },
        { type: 'spacer', height: 8 },
      ]
    : []),
  {
    type: 'columns',
    left: column(SERVICE_TERMS.slice(0, 4)),
    right: column(SERVICE_TERMS.slice(4)),
  },
  { type: 'spacer', height: 6 },
  { type: 'boxes', labels: ['Fecha', 'Firma PUREPOOL', 'Firma del cliente'] },
];
