/*
 * "Condiciones del servicio": the page added to every quote PDF and the text the customer accepts on
 * the quote screen. The clauses are the client's own text (quote example PRE-2026-0002, received
 * 21 December 2026, and the requirements document of 22 December 2026); do not reword them. When
 * the client changes them, raise SERVICE_TERMS_VERSION and keep the old text: a quote stores the
 * version it was sent with, and shows that version's clauses.
 */
import { printAmount } from '../../utils/pdf.js';

export const SERVICE_TERMS_VERSION = '2026-12-22';

const TERMS_2026_12 = [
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

const CLAUSE_8_2026_12_22 = {
  title: '8. Documentación y cambios',
  paragraphs: [
    'La documentación propia de PUREPOOL no podrá reproducirse sin autorización. La app y la plataforma web de PUREPOOL, incluidos sus contenidos y desarrollos propios, son propiedad de PUREPOOL. El cliente podrá utilizarlas para consultar y gestionar los servicios contratados. La reventa, sublicencia o comercialización de la app, de la plataforma web o del acceso a ellas requiere autorización previa y por escrito de PUREPOOL. Esta cláusula se entiende sin perjuicio de los derechos del cliente sobre sus propios datos.',
  ],
};

// Client document of 22 December 2026: clause 8 now covers the app and the web platform. The client
// sent it in English only; this Spanish wording is ours until the client confirms it (Q-64).
export const SERVICE_TERMS = TERMS_2026_12.map((clause) =>
  clause.title.startsWith('8.') ? CLAUSE_8_2026_12_22 : clause,
);

const TERMS_BY_VERSION = { '2026-12': TERMS_2026_12, [SERVICE_TERMS_VERSION]: SERVICE_TERMS };

/**
 * Clauses for a quote: those of the version it was sent with, plus the plan's own clauses
 * (e.g. the pH dosing pump of Infinity) after clause 4, as on the client's terms pages.
 */
export const termsFor = (version, plan) => {
  const base = TERMS_BY_VERSION[version] || SERVICE_TERMS;
  const extra = (plan?.extraClauses || [])
    .filter((c) => c?.title && c?.text)
    .map((c) => ({
      title: c.title,
      paragraphs: c.text
        .split(/\n\s*\n/)
        .map((t) => t.trim())
        .filter(Boolean),
    }));
  return [...base.slice(0, 4), ...extra, ...base.slice(4)];
};

const column = (clauses) =>
  clauses.flatMap(({ title, paragraphs }) => [
    { type: 'heading', text: title },
    ...paragraphs.map((text) => ({ text })),
  ]);

const euros = (n) => (Number.isInteger(Number(n)) ? `${Number(n)} €` : printAmount(n));

/** "Plan de control y mantenimiento": the plan's visit calendar (or only its yearly visits). */
const planColumn = (plan) => {
  const calendar = (plan.visitCalendar || []).filter((row) => row?.period);
  const total = calendar.length
    ? calendar.reduce((n, row) => n + Number(row.visits || 0), 0)
    : plan.visitsPerYear;
  if (!total && !calendar.length) return [];
  return [
    { type: 'heading', text: 'Plan de control y mantenimiento' },
    { text: 'Periodo | Visitas previstas', tight: true },
    ...calendar.map((row) => ({ text: `${row.period} | ${row.visits}`, tight: true })),
    { text: `Total anual | ${total} visitas` },
    {
      text: 'Distribución orientativa. Calendario y frecuencia definitiva pendientes de acordar por escrito.',
    },
  ];
};

const tariffsColumn = (tariffs) => [
  { type: 'heading', text: 'Tarifas por visita' },
  { text: `• Visita ordinaria: ${euros(tariffs.ordinaryVisitEUR)}.`, tight: true },
  { text: `• Urgencia en horario habitual: ${euros(tariffs.emergencyInHoursEUR)}.`, tight: true },
  {
    text: '• Urgencia fuera de horario, domingos o festivos: importe a acordar previamente con el técnico de mantenimiento.',
    tight: true,
  },
  { text: '• IVA de estas tarifas: no incluido.' },
];

/**
 * The terms page. With a plan it carries the plan's calendar and the visit tariffs (the
 * `visitTariffs` setting), as on the client's pages for Smart Check, Oasis Service, First In Line,
 * Balance and Infinity.
 */
export const serviceTermsPage = (plan, { version, tariffs } = {}) => {
  const clauses = termsFor(version, plan);
  const split = clauses.findIndex((c) => c.title.startsWith('5.'));
  const top = plan ? planColumn(plan) : [];
  return [
    { type: 'page' },
    { type: 'title', text: 'Condiciones del servicio' },
    {
      type: 'subtitle',
      text: plan
        ? plan.tagline
          ? `${plan.name} · «${plan.tagline}»`
          : `PurePool ${plan.name} · Resumen contractual`
        : 'PurePool · Resumen contractual',
    },
    ...(plan && (top.length || tariffs)
      ? [
          { type: 'columns', left: top, right: tariffs ? tariffsColumn(tariffs) : [] },
          { type: 'spacer', height: 8 },
        ]
      : []),
    {
      type: 'columns',
      left: column(clauses.slice(0, split < 0 ? 4 : split)),
      right: column(clauses.slice(split < 0 ? 4 : split)),
    },
    { type: 'spacer', height: 6 },
    { type: 'boxes', labels: ['Fecha', 'Firma PUREPOOL', 'Firma del cliente'] },
  ];
};
