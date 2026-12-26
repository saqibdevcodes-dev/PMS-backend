import { sum } from '../../common/money.js';
import { DateTime } from 'luxon';
import type { Tx } from '../../database/client.js';
import { found, requireState } from '../../common/errors.js';
import { financialPosition, projectDay } from '../portal/service.js';
import type { ReportQuery, ReportRow } from './service.js';
import {
  type AccountStatement,
  paymentColumns,
  statementStatus,
  statementMoney,
} from './statement-format.js';

export async function customerStatementReport(
  tx: Tx,
  projectId: string,
  q: ReportQuery,
  limit: number,
) {
  requireState(
    q.customerId,
    'CUSTOMER_REQUIRED',
    'Choose a customer to view their statement.',
    422,
  );
  const projectRecord = found(
    await tx.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        name: true,
        logoId: true,
        currency: true,
        timezone: true,
      },
    }),
  );
  const project = {
    id: projectRecord.id,
    name: projectRecord.name,
    logoId: projectRecord.logoId,
    currency: projectRecord.currency,
    timezone: projectRecord.timezone,
  };
  const customer = found(
    await tx.customer.findFirst({
      where: { id: q.customerId, projectId },
      select: { id: true, name: true, reference: true, email: true, phone: true },
    }),
  );
  const unit = { projectId, phase: q.phase };
  const bookings = await tx.booking.findMany({
    where: { unit, id: q.bookingId, owners: { some: { customerId: q.customerId } } },
    select: {
      id: true,
      reference: true,
      total: true,
      status: true,
      createdAt: true,
      unit: { select: { number: true } },
      owners: { where: { customerId: q.customerId, validTo: null }, select: { id: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: limit + 1,
  });
  const payments = await tx.payment.findMany({
    where: {
      booking: { unit, id: q.bookingId },
      payerId: q.customerId,
      status: { in: ['CLEARED', 'REVERSED'] },
      paidAt: {
        gte: q.from
          ? DateTime.fromISO(q.from, { zone: project.timezone }).startOf('day').toJSDate()
          : undefined,
        lt: q.to
          ? DateTime.fromISO(q.to, { zone: project.timezone })
              .plus({ days: 1 })
              .startOf('day')
              .toJSDate()
          : undefined,
      },
    },
    select: {
      amount: true,
      status: true,
      method: true,
      paidAt: true,
      receipt: { select: { reference: true } },
      booking: { select: { reference: true, unit: { select: { number: true } } } },
    },
    orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
    take: limit + 1,
  });
  const outgoing = await tx.expense.findMany({
    where: {
      projectId,
      payeeType: 'CUSTOMER',
      payeeId: q.customerId,
      kind: { in: ['CUSTOMER_REFUND', 'BUYBACK'] },
      status: { in: ['POSTED', 'REVERSED'] },
      bookingId: q.bookingId,
      unit: q.phase ? { phase: q.phase } : undefined,
    },
    select: {
      reference: true,
      incurredAt: true,
      kind: true,
      status: true,
      amount: true,
      paidAmount: true,
      allocations: {
        where: {
          voucher: {
            paidAt: {
              gte: q.from
                ? DateTime.fromISO(q.from, { zone: project.timezone }).startOf('day').toJSDate()
                : undefined,
              lt: q.to
                ? DateTime.fromISO(q.to, { zone: project.timezone })
                    .plus({ days: 1 })
                    .startOf('day')
                    .toJSDate()
                : undefined,
            },
          },
        },
        select: {
          amount: true,
          voucher: { select: { reference: true, paidAt: true, method: true, status: true } },
        },
        take: limit + 1,
      },
    },
    orderBy: [{ incurredAt: 'asc' }, { reference: 'asc' }],
    take: limit + 1,
  });
  const outgoingPayments = outgoing
    .flatMap((item) =>
      item.allocations.map(({ voucher, amount }) => ({
        date: voucher.paidAt.toISOString(),
        reference: voucher.reference + '\n' + item.reference,
        method: statementStatus(voucher.method),
        status: voucher.status,
        amount: amount.toFixed(2),
      })),
    )
    .sort((a, b) => a.date.localeCompare(b.date));
  requireState(
    bookings.length + payments.length + outgoing.length + outgoingPayments.length <= limit,
    'REPORT_TOO_LARGE',
    'Use a background export or narrow the payment date range.',
    422,
  );
  const position = await financialPosition(
    {
      unit,
      id: q.bookingId,
      status: 'CONFIRMED',
      owners: { some: { customerId: q.customerId, validTo: null } },
    },
    projectDay(project.timezone),
    tx,
  );
  const statement: AccountStatement = {
    project,
    customer,
    generatedAt: new Date().toISOString(),
    from: q.from,
    to: q.to,
    metrics: [
      { label: 'Contract value', amount: position.total },
      { label: 'Payments Received', amount: position.paid },
      { label: 'Outstanding Balance', amount: position.outstanding, emphasis: true },
      ...(outgoing.length
        ? [
            {
              label: 'Owed to customer',
              amount: sum(
                outgoing
                  .filter((item) => item.status === 'POSTED')
                  .map((item) => item.amount.minus(item.paidAmount)),
              ).toFixed(2),
            },
          ]
        : []),
    ],
    notes: [
      'Balances are current and cover complete confirmed bookings under current ownership, including joint ownership.',
      "Date filters apply to payment history only. Payment history lists this customer's verified and reversed payments; reversed payments do not reduce balances.",
      `Overdue installments: ${project.currency} ${statementMoney(position.overdue)}. Unadjusted advance credit: ${project.currency} ${statementMoney(position.advanceCredit)}.`,
    ],
    sections: [
      {
        title: 'Booking overview',
        description:
          'Current and historical property bookings. Cancelled bookings and previous ownership are excluded from the balance summary.',
        columns: [
          { key: 'date', label: 'Booked on', type: 'date', width: 65 },
          { key: 'reference', label: 'Booking / property', width: 125 },
          { key: 'ownership', label: 'Ownership', width: 64 },
          { key: 'status', label: 'Status', type: 'status', width: 82 },
          { key: 'amount', label: 'Contract value', type: 'money', width: 110 },
        ],
        rows: bookings.map((b) => ({
          date: b.createdAt.toISOString(),
          reference: `Property ${b.unit.number}\n${b.reference}`,
          ownership: b.owners.length ? 'Current' : 'Previous',
          status: b.status,
          amount: b.total.toFixed(2),
        })),
      },
      {
        title: 'Payment history',
        description: 'Payments recorded for this customer in the selected period.',
        columns: paymentColumns,
        rows: payments.map((p) => ({
          date: p.paidAt.toISOString(),
          reference: `${p.receipt?.reference ?? 'Receipt not issued'}\nProperty ${p.booking.unit.number} / ${p.booking.reference}`,
          method: statementStatus(p.method),
          status: p.status,
          amount: p.amount.toFixed(2),
        })),
      },
      ...(outgoing.length
        ? [
            {
              title: 'Refunds and buybacks',
              description: 'Amounts due or returned to this customer.',
              columns: [
                { key: 'date', label: 'Date', type: 'date' as const, width: 68 },
                { key: 'reference', label: 'Reference', width: 88 },
                { key: 'status', label: 'Status', type: 'status' as const, width: 72 },
                { key: 'amount', label: 'Payable', type: 'money' as const, width: 80 },
                { key: 'paid', label: 'Paid', type: 'money' as const, width: 80 },
                { key: 'outstanding', label: 'Outstanding', type: 'money' as const, width: 82 },
              ],
              rows: outgoing.map((item) => ({
                date: item.incurredAt.toISOString(),
                reference: item.reference + '\n' + statementStatus(item.kind),
                status: item.status,
                amount: item.amount.toFixed(2),
                paid: item.paidAmount.toFixed(2),
                outstanding:
                  item.status === 'POSTED' ? item.amount.minus(item.paidAmount).toFixed(2) : '0.00',
              })),
            },
            {
              title: 'Outgoing payment history',
              description: 'Vouchers issued to the customer in the selected date range.',
              columns: paymentColumns,
              rows: outgoingPayments,
            },
          ]
        : []),
    ],
  };
  const rows: ReportRow[] = statement.sections.flatMap((section, index) =>
    section.rows.map((r) => ({
      kind: ['BOOKING', 'PAYMENT', 'OUTGOING_PAYABLE', 'OUTGOING_PAYMENT'][index] ?? 'PAYMENT',
      ...r,
    })),
  );
  return {
    kind: q.kind,
    rows,
    count: rows.length,
    summary: {},
    currency: project.currency,
    statement,
  };
}
