import { reference } from '../common/operations.js';
import { letterSearchTokens } from '../modules/documents/letter-records.js';
import { z } from 'zod';
import { db, transaction, lock } from '../database/client.js';
import { financialReports, report, reportQuery } from '../modules/reports/service.js';
import { putObject, deleteObject } from '../integrations/storage.js';
import { found, requireState } from '../common/errors.js';
import { emailUser, webLink } from '../common/notifications.js';
import { statementPdf } from './statement-pdf.js';
import { projectBranding } from './project-branding.js';
import { pdfBuffer } from './report-pdf.js';
import { reportWorkbook } from './report-xlsx.js';
import { exportReportTitle } from './export-format.js';
export { pdfBuffer } from './report-pdf.js';
export async function generateArtifact(jobId: string) {
  const job = await db.backgroundJob.findUnique({ where: { id: jobId } });
  if (!job || job.status === 'COMPLETED') return;
  const started = await db.backgroundJob.updateMany({
    where: { id: job.id },
    data: { status: 'PROCESSING', error: null },
  });
  if (!started.count) return;
  let storedKey: string | undefined;
  try {
    // Recheck the requesting user's current project assignment before exposing any data.
    found(
      await db.userProjectAccess.findUnique({
        where: { userId_projectId: { userId: job.createdBy, projectId: job.projectId } },
      }),
    );
    const user = found(
      await db.user.findUnique({
        where: { id: job.createdBy },
        include: { roles: { include: { role: { include: { permissions: true } } } } },
      }),
    );
    const grants = new Set(
      user.roles.flatMap((r) => r.role.permissions.map((p) => p.permissionKey)),
    );
    requireState(
      user.active &&
        grants.has('reports.export') &&
        (job.kind !== 'DOCUMENT' || grants.has('documents.manage')),
      'EXPORT_ACCESS_REVOKED',
      'The requesting user no longer has export access.',
      403,
    );
    if (job.kind === 'REPORT') {
      const q = z.object({ report: reportQuery }).parse(job.payload).report;
      if (financialReports.has(q.kind))
        requireState(
          grants.has('finance.read'),
          'EXPORT_ACCESS_REVOKED',
          'Financial reporting permission has been revoked.',
          403,
        );
    }
    let body: Buffer;
    let extension: string;
    let mime: string;
    let letter: { bookingId: string; title: string; body: string } | undefined;
    const branding = await projectBranding(job.projectId, job.kind === 'DOCUMENT');
    if (job.kind === 'REPORT') {
      const input = z
        .object({
          report: reportQuery,
          format: z.enum(['xlsx', 'pdf']),
          projectScope: z.array(z.uuid()).optional(),
        })
        .parse(job.payload);
      if (input.projectScope) {
        const permitted = await db.userProjectAccess.count({
          where: { userId: job.createdBy, projectId: { in: input.projectScope } },
        });
        requireState(
          permitted === input.projectScope.length,
          'EXPORT_ACCESS_REVOKED',
          'Project access changed. Request a new report export.',
          403,
        );
      }
      const result = await report(job.projectId, input.report, 50000, input.projectScope);
      const title = exportReportTitle(input.report.kind);
      extension = input.format;
      if (input.format === 'xlsx') {
        const workbook = reportWorkbook({
          title,
          projectName: branding.name,
          currency: result.currency,
          timezone: branding.timezone,
          generatedAt: new Date().toISOString(),
          rows: result.rows,
          summary: result.summary,
          filters: input.report,
          ...('statement' in result && result.statement ? { statement: result.statement } : {}),
        });
        body = Buffer.from(await workbook.xlsx.writeBuffer());
        mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      } else {
        body =
          'statement' in result && result.statement
            ? await statementPdf(result.statement, branding)
            : await pdfBuffer(title, result.rows, branding, {
                currency: result.currency,
                timezone: branding.timezone,
                filters: input.report,
                ...(['inventory', 'inventory-report', 'inventory-valuation-fifo'].includes(
                  input.report.kind,
                ) && Object.keys(result.summary).length
                  ? { landSummary: result.summary }
                  : {}),
              });
        mime = 'application/pdf';
      }
    } else {
      const input = z.object({ templateId: z.uuid(), bookingId: z.uuid() }).parse(job.payload);
      const template = found(
        await db.documentTemplate.findFirst({
          where: { id: input.templateId, projectId: job.projectId },
        }),
      );
      const booking = found(
        await db.booking.findFirst({
          where: { id: input.bookingId, unit: { projectId: job.projectId } },
          include: { unit: true, customer: { select: { name: true } } },
        }),
      );
      const variables: Record<string, string> = {
        customerName: booking.customer.name,
        bookingReference: booking.reference,
        unitNumber: booking.unit.number,
        total: booking.total.toFixed(2),
        status: booking.status,
        date: new Date().toISOString().slice(0, 10),
      };
      const content = template.body.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
        requireState(
          key in variables,
          'UNKNOWN_TEMPLATE_VARIABLE',
          'Unsupported template variable.',
          422,
        );
        return variables[key]!;
      });
      letter = { bookingId: booking.id, title: template.name, body: content };
      body = await pdfBuffer(template.name, content, branding);
      extension = 'pdf';
      mime = 'application/pdf';
    }
    const key = `projects/${job.projectId}/exports/${job.id}.${extension}`;
    storedKey = key;
    await putObject(key, body, mime);
    const completed = await transaction(async (tx) => {
      const project = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "Project" WHERE id=${job.projectId}::uuid FOR KEY SHARE`;
      if (!project.length) return false;
      await lock(tx, 'BackgroundJob', job.id);
      const current = await tx.backgroundJob.findUnique({ where: { id: job.id } });
      if (!current) return false;
      if (current.status === 'COMPLETED') return true;
      if (letter) {
        const ref = await reference(tx, 'LTR');
        await tx.letterRecord.create({
          data: {
            kind: 'Template',
            projectId: job.projectId,
            bookingId: letter.bookingId,
            createdBy: job.createdBy,
            reference: ref,
            content: { ...letter, jobId: job.id },
            searchTokens: letterSearchTokens(ref, 'Template', letter),
          },
        });
      }
      await tx.backgroundJob.update({
        where: { id: job.id },
        data: { status: 'COMPLETED', resultKey: key },
      });
      await emailUser(
        tx,
        job.createdBy,
        job.kind === 'REPORT' ? 'Your report is ready' : 'Your document is ready',
        `Sign in to download your ${job.kind === 'REPORT' ? 'report' : 'document'}: ${webLink()}\n\nDownload reference: ${job.id}`,
      );
      return true;
    });
    if (!completed) await deleteObject(key);
  } catch (error) {
    if (!(await db.backgroundJob.findUnique({ where: { id: job.id } }))) {
      if (storedKey) await deleteObject(storedKey);
      return;
    }
    await db.backgroundJob.updateMany({
      where: { id: job.id },
      data: {
        status: 'FAILED',
        error: 'Generation failed; review worker logs using the job identifier.',
      },
    });
    throw error;
  }
}
