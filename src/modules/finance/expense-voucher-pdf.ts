import PDFDocument from 'pdfkit';
import type { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import { sum } from '../../common/money.js';
import { voucherAmountWords } from './voucher-amount-words.js';
import type { voucherDetails } from './expense-service.js';

export function voucherPdf(
  voucher: Prisma.PaymentVoucherGetPayload<{ include: typeof voucherDetails }>,
) {
  const company = voucher.company as {
    name: string;
    projectName?: string;
    address: string;
    phone: string;
    email: string;
    timezone: string;
    currency: string;
  };
  const money = (value: Prisma.Decimal) => company.currency + ' ' + value.toFixed(2);
  const date = DateTime.fromJSDate(voucher.paidAt)
    .setZone(company.timezone)
    .toFormat('dd LLL yyyy');
  const total = sum(voucher.allocations.map((item) => item.expense.amount));
  const paid = sum(voucher.allocations.map((item) => item.priorPaid));

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 42,
      info: { Title: voucher.reference + ' Payment voucher' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.font('Helvetica-Bold').fontSize(20).text(company.name);
    doc
      .font('Helvetica')
      .fontSize(10)
      .text([company.address, company.phone, company.email].filter(Boolean).join(' | '));
    doc
      .moveDown()
      .font('Helvetica-Bold')
      .fontSize(16)
      .text('Payment voucher ' + voucher.reference);
    doc
      .font('Helvetica')
      .fontSize(10)
      .text('Project: ' + (company.projectName ?? company.name) + '   |   ' + date);
    doc.text('Payee: ' + voucher.payeeName + ' (' + voucher.payeeType.toLowerCase() + ')');
    if (voucher.payeeDetails) doc.text(voucher.payeeDetails);
    doc.text(
      'Payment method: ' +
        voucher.method.replaceAll('_', ' ').toLowerCase() +
        '   |   ' +
        voucher.paymentAccount.name,
    );
    if (voucher.transactionReference)
      doc.text('Payment reference: ' + voucher.transactionReference);
    if (voucher.status === 'REVERSED') {
      doc
        .fillColor('#9f1239')
        .text(
          'REVERSED · ' +
            (voucher.reversal?.reference ?? '') +
            ' · ' +
            (voucher.reversal?.description ?? ''),
        );
      doc.fillColor('black');
    }
    doc.moveDown();
    for (const item of voucher.allocations) {
      if (doc.y > 731) doc.addPage();
      doc
        .font('Helvetica-Bold')
        .text(item.expense.reference + ' · ' + (item.expense.title ?? item.expense.category));
      doc
        .font('Helvetica')
        .text(
          'Payable ' +
            money(item.expense.amount) +
            '    Previously paid ' +
            money(item.priorPaid) +
            '    Paid now ' +
            money(item.amount) +
            '    Remaining ' +
            money(item.expense.amount.minus(item.priorPaid).minus(item.amount)),
        );
      doc.moveDown(0.6);
    }
    if (doc.y > 636) doc.addPage();
    doc
      .moveDown()
      .font('Helvetica-Bold')
      .text('Total payable: ' + money(total));
    doc.text('Previously paid: ' + money(paid));
    doc.text('Current payment: ' + money(voucher.amount));
    doc.text('Remaining outstanding: ' + money(total.minus(paid).minus(voucher.amount)));
    doc
      .font('Helvetica')
      .text('Amount in words: ' + voucherAmountWords(voucher.amount, company.currency));
    if (voucher.remarks) doc.moveDown().text('Remarks: ' + voucher.remarks);
    if (doc.y > 726) doc.addPage();
    doc
      .moveDown(2)
      .text('Prepared by: ' + voucher.preparedBy + '     Approved by: ' + voucher.approvedBy);
    doc
      .moveDown()
      .text(
        'Received by: ' +
          (voucher.receivedBy || '________________') +
          '     Authorized signature: ________________',
      );
    doc.end();
  });
}
