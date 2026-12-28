import type { Context } from '../../common/context.js';
import { audit, outbox } from '../../common/operations.js';
import { found, requireState } from '../../common/errors.js';
import { lock, transaction } from '../../database/client.js';

function galleryIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item: unknown) => {
        const id =
          item && typeof item === 'object' ? (item as { imageId?: unknown }).imageId : undefined;
        return typeof id === 'string' ? [id] : [];
      })
    : [];
}

export async function deleteProject(ctx: Context, expectedPropertyCount: number) {
  requireState(
    ctx.actor.permissions.has('users.manage'),
    'FORBIDDEN',
    'Administrator access required.',
    403,
  );
  return transaction(
    async (tx) => {
      await lock(tx, 'Project', ctx.projectId);
      const projectId = ctx.projectId;
      const project = found(await tx.project.findUnique({ where: { id: projectId } }));
      const properties = await tx.unit.count({ where: { projectId } });
      requireState(
        properties === expectedPropertyCount,
        'PROJECT_CHANGED',
        'The property count has changed. Review the project again before deleting it.',
        409,
      );
      // Scoped to this connection and transaction; the route has verified the password.
      await tx.$queryRaw`SELECT set_config('pms.deleting_project', ${projectId}, true)`;
      const bookingWhere = { unit: { projectId } };
      const portalUsers = await tx.customer.findMany({
        where: { projectId, portalUserId: { not: null } },
        select: { portalUserId: true },
      });
      const documents = await tx.document.findMany({ where: { projectId }, select: { key: true } });
      const jobs = await tx.backgroundJob.findMany({
        where: { projectId },
        select: { id: true, resultKey: true },
      });
      const storageKeys = new Set(documents.map((document) => document.key));
      for (const job of jobs) {
        if (job.resultKey) storageKeys.add(job.resultKey);
        storageKeys.add(`projects/${projectId}/exports/${job.id}.pdf`);
        storageKeys.add(`projects/${projectId}/exports/${job.id}.xlsx`);
      }
      await tx.$executeRaw`DELETE FROM "Outbox" WHERE payload->>'projectId' = ${projectId}
      OR payload->>'jobId' IN (SELECT id::text FROM "BackgroundJob" WHERE "projectId" = ${projectId}::uuid)
      OR payload->>'customerId' IN (SELECT id::text FROM "Customer" WHERE "projectId" = ${projectId}::uuid)
      OR payload->>'invitationId' IN (SELECT i.id::text FROM "CustomerInvitation" i JOIN "Customer" c ON c.id = i."customerId" WHERE c."projectId" = ${projectId}::uuid)
      OR payload->>'notificationId' IN (SELECT n.id::text FROM "Notification" n WHERE n."customerId" IN (SELECT id FROM "Customer" WHERE "projectId" = ${projectId}::uuid)
        OR EXISTS (SELECT 1 FROM "BackgroundJob" j WHERE j."projectId" = ${projectId}::uuid AND n.body LIKE '%' || j.id::text || '%'))`;
      const notificationWhere = {
        OR: [{ customer: { projectId } }, ...jobs.map((job) => ({ body: { contains: job.id } }))],
      };
      await tx.notificationDelivery.deleteMany({ where: { notification: notificationWhere } });
      await tx.notification.deleteMany({ where: notificationWhere });
      await tx.expensePaymentAllocation.deleteMany({ where: { expense: { projectId } } });
      await tx.expenseAttachment.deleteMany({ where: { expense: { projectId } } });
      await tx.dealerCommission.deleteMany({ where: { booking: bookingWhere } });
      await tx.paymentVoucher.deleteMany({ where: { projectId } });
      await tx.expense.deleteMany({ where: { projectId } });
      await tx.supplierPayment.deleteMany({ where: { projectId } });
      await tx.capitalTransaction.deleteMany({ where: { projectId } });
      await tx.bankReconciliation.deleteMany({ where: { bankAccount: { projectId } } });
      await tx.employeeLedgerEntry.deleteMany({ where: { projectId } });
      await tx.document.deleteMany({ where: { projectId } });
      await tx.letterRecord.deleteMany({ where: { projectId } });
      await tx.receipt.deleteMany({ where: { payment: { booking: bookingWhere } } });
      await tx.paymentVerification.deleteMany({ where: { payment: { booking: bookingWhere } } });
      await tx.paymentAllocation.deleteMany({ where: { payment: { booking: bookingWhere } } });
      await tx.payment.deleteMany({ where: { booking: bookingWhere } });
      await tx.refund.deleteMany({ where: { cancellation: { booking: bookingWhere } } });
      await tx.cancellation.deleteMany({ where: { booking: bookingWhere } });
      await tx.snag.deleteMany({ where: { possession: { booking: bookingWhere } } });
      await tx.possession.deleteMany({ where: { booking: bookingWhere } });
      await tx.transfer.deleteMany({ where: { booking: bookingWhere } });
      await tx.ndc.deleteMany({ where: { booking: bookingWhere } });
      await tx.recoveryActivity.deleteMany({ where: { recoveryCase: { booking: bookingWhere } } });
      await tx.recoveryCase.deleteMany({ where: { booking: bookingWhere } });
      await tx.scheduleRevision.deleteMany({ where: { booking: bookingWhere } });
      await tx.installment.deleteMany({ where: { booking: bookingWhere } });
      await tx.bookingOwner.deleteMany({ where: { booking: bookingWhere } });
      await tx.booking.deleteMany({ where: bookingWhere });
      await tx.propertyPurchase.deleteMany({ where: { projectId } });
      await tx.unitHistory.deleteMany({ where: { unit: { projectId } } });
      await tx.reservation.deleteMany({ where: { unit: { projectId } } });
      await tx.dealerAllocation.deleteMany({ where: { unit: { projectId } } });
      await tx.unit.deleteMany({ where: { projectId } });
      await tx.leadActivity.deleteMany({ where: { lead: { projectId } } });
      await tx.lead.deleteMany({ where: { projectId } });
      await tx.customerInvitation.deleteMany({ where: { customer: { projectId } } });
      await tx.customerContact.deleteMany({ where: { customer: { projectId } } });
      await tx.customerNominee.deleteMany({ where: { customer: { projectId } } });
      await tx.customer.deleteMany({ where: { projectId } });
      await tx.dealer.deleteMany({ where: { projectId } });
      await tx.approvalAction.deleteMany({ where: { approval: { projectId } } });
      await tx.approval.deleteMany({ where: { projectId } });
      await tx.approvalPolicy.deleteMany({ where: { projectId } });
      await tx.paymentPlanVersion.deleteMany({ where: { plan: { projectId } } });
      await tx.paymentPlan.deleteMany({ where: { projectId } });
      await tx.project.update({ where: { id: projectId }, data: { defaultSellerId: null } });
      await tx.journalLine.deleteMany({ where: { journal: { projectId } } });
      await tx.journal.deleteMany({ where: { projectId, reversalOfId: { not: null } } });
      await tx.journal.deleteMany({ where: { projectId } });
      await tx.vendor.deleteMany({ where: { projectId } });
      await tx.partner.deleteMany({ where: { projectId } });
      await tx.bankAccount.deleteMany({ where: { projectId } });
      await tx.account.updateMany({ where: { projectId }, data: { parentId: null } });
      await tx.account.deleteMany({ where: { projectId } });
      await tx.accountingPeriod.deleteMany({ where: { projectId } });
      await tx.projectSetting.deleteMany({ where: { projectId } });
      await tx.documentTemplate.deleteMany({ where: { projectId } });
      await tx.backgroundJob.deleteMany({ where: { projectId } });
      await tx.idempotencyRecord.deleteMany({
        where: { operation: { startsWith: projectId + ':' } },
      });
      await tx.userProjectAccess.deleteMany({ where: { projectId } });
      await tx.auditLog.deleteMany({ where: { projectId } });
      await tx.project.delete({ where: { id: projectId } });
      const imageIds = new Set(
        [
          project.photoId,
          project.logoId,
          ...project.photoIds,
          ...galleryIds(project.featureImages),
        ].filter((id): id is string => Boolean(id)),
      );
      // Preserve shared customer logins and every staff account.
      const orphanUsers = await tx.user.findMany({
        where: {
          id: {
            in: portalUsers.flatMap((customer) =>
              customer.portalUserId ? [customer.portalUserId] : [],
            ),
          },
          accountType: 'CUSTOMER',
          portalCustomers: { none: {} },
          projects: { none: {} },
          documents: { none: {} },
          ledgerEntries: { none: {} },
        },
        select: { id: true, photoId: true },
      });
      const orphanIds = orphanUsers.map((user) => user.id);
      if (orphanIds.length) {
        await tx.outbox.deleteMany({
          where: {
            OR: orphanIds.map((userId) => ({ payload: { path: ['userId'], equals: userId } })),
          },
        });
        await tx.notificationDelivery.deleteMany({
          where: { notification: { userId: { in: orphanIds } } },
        });
        await tx.notification.deleteMany({ where: { userId: { in: orphanIds } } });
        await tx.refreshToken.deleteMany({ where: { session: { userId: { in: orphanIds } } } });
        await tx.session.deleteMany({ where: { userId: { in: orphanIds } } });
        await tx.passwordReset.deleteMany({ where: { userId: { in: orphanIds } } });
        await tx.device.deleteMany({ where: { userId: { in: orphanIds } } });
        await tx.userRole.deleteMany({ where: { userId: { in: orphanIds } } });
        await tx.user.deleteMany({ where: { id: { in: orphanIds } } });
        for (const user of orphanUsers) if (user.photoId) imageIds.add(user.photoId);
      }
      const images = await tx.imageAsset.findMany({
        where: {
          OR: [{ projectId }, { id: { in: [...imageIds] } }],
          users: { none: {} },
          projects: { none: {} },
          projectLogos: { none: {} },
          units: { none: {} },
          dealers: { none: {} },
          customers: { none: {} },
          payments: { none: {} },
        },
        select: { id: true, key: true },
      });
      for (let start = 0; start < images.length; start += 100) {
        const batch = images.slice(start, start + 100);
        const ids = batch.map((image) => image.id);
        const referenced = new Set<string>();
        const where = {
          OR: [
            { photoIds: { hasSome: ids } },
            ...ids.map((imageId) => ({ featureImages: { array_contains: [{ imageId }] } })),
          ],
        };
        for (const record of [
          ...(await tx.project.findMany({
            where,
            select: { photoIds: true, featureImages: true },
          })),
          ...(await tx.unit.findMany({ where, select: { photoIds: true, featureImages: true } })),
        ])
          for (const id of [...record.photoIds, ...galleryIds(record.featureImages)])
            referenced.add(id);
        const unused = batch.filter((image) => !referenced.has(image.id));
        await tx.imageAsset.deleteMany({ where: { id: { in: unused.map((image) => image.id) } } });
        for (const image of unused) storageKeys.add(image.key);
      }
      const safeKeys = [...storageKeys].filter(
        (key) =>
          (key.startsWith(`projects/${projectId}/`) ||
            /^images\/[a-f0-9-]{36}\.[a-z0-9]+$/i.test(key)) &&
          !key.includes('\\') &&
          !key.split('/').includes('..'),
      );
      for (let start = 0; start < safeKeys.length; start += 200)
        await outbox(tx, 'project-storage-delete', {
          projectId,
          keys: safeKeys.slice(start, start + 200),
        });
      await audit(tx, { ...ctx, projectId: '' }, 'project.deleted', projectId, {
        name: project.name,
        code: project.code,
        deletedProperties: properties,
        queuedFiles: safeKeys.length,
      });
      return { deleted: true, projectId, deletedProperties: properties };
    },
    { timeout: 120000 },
  );
}
