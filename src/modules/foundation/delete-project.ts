import type { Context } from '../../common/context.js';
import { audit } from '../../common/operations.js';
import { found, requireState } from '../../common/errors.js';
import { lock, transaction } from '../../database/client.js';
import { deleteBookingInTransaction } from '../sales/service.js';
import { requireSavedExpenses } from '../finance/saved-expenses.js';

export async function deleteProject(ctx: Context, expectedPropertyCount: number) {
  return transaction(async (tx) => {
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
    requireState(
      !(await tx.letterRecord.count({ where: { projectId } })),
      'PROJECT_HAS_LETTERS',
      'Keep this project for its saved letter history.',
      409,
    );
    const bookingWhere = { unit: { projectId } };
    const [journals, committedBookings, postedPurchases, employeeEntries, activeJobs] =
      await Promise.all([
        tx.journal.count({ where: { projectId } }),
        tx.booking.count({ where: { ...bookingWhere, status: { notIn: ['DRAFT', 'CANCELLED'] } } }),
        tx.propertyPurchase.count({ where: { projectId, status: { not: 'DRAFT' } } }),
        tx.employeeLedgerEntry.count({ where: { projectId } }),
        tx.backgroundJob.count({ where: { projectId, status: 'PROCESSING' } }),
      ]);
    requireState(
      !(journals || committedBookings || postedPurchases || employeeEntries),
      'PROJECT_HAS_HISTORY',
      'This project has financial or confirmed ownership history and cannot be permanently deleted. Keep it for reference.',
      409,
    );
    requireState(
      !activeJobs,
      'PROJECT_JOB_RUNNING',
      'Wait for the project’s current background job to finish before deleting it.',
      409,
    );

    await tx.expenseAttachment.deleteMany({ where: { expense: { projectId, status: 'DRAFT' } } });
    await tx.expense.deleteMany({ where: { projectId, status: 'DRAFT' } });

    // Existing booking safeguards also reject payments and workflow history.
    for (const booking of await tx.booking.findMany({ where: bookingWhere, select: { id: true } }))
      await deleteBookingInTransaction(tx, ctx, booking.id);
    for (const purchase of await tx.propertyPurchase.findMany({ where: { projectId } }))
      requireSavedExpenses(purchase, {
        expenseItems: [],
        taxes: '0',
        legalFees: '0',
        brokerage: '0',
        otherCosts: '0',
      });
    await tx.propertyPurchase.deleteMany({ where: { projectId } });
    await tx.unitHistory.deleteMany({ where: { unit: { projectId } } });
    await tx.reservation.deleteMany({ where: { unit: { projectId } } });
    await tx.dealerAllocation.deleteMany({ where: { unit: { projectId } } });
    await tx.unit.deleteMany({ where: { projectId } });
    await tx.leadActivity.deleteMany({ where: { lead: { projectId } } });
    await tx.lead.deleteMany({ where: { projectId } });
    await tx.document.deleteMany({ where: { projectId } });
    await tx.customerInvitation.deleteMany({ where: { customer: { projectId } } });
    await tx.customerContact.deleteMany({ where: { customer: { projectId } } });
    await tx.customerNominee.deleteMany({ where: { customer: { projectId } } });
    await tx.notification.updateMany({
      where: { customer: { projectId } },
      data: { customerId: null },
    });
    await tx.customer.deleteMany({ where: { projectId } });
    await tx.dealer.deleteMany({ where: { projectId } });
    await tx.approvalAction.deleteMany({ where: { approval: { projectId } } });
    await tx.approval.deleteMany({ where: { projectId } });
    await tx.approvalPolicy.deleteMany({ where: { projectId } });
    await tx.paymentPlanVersion.deleteMany({ where: { plan: { projectId } } });
    await tx.paymentPlan.deleteMany({ where: { projectId } });
    await tx.project.update({ where: { id: projectId }, data: { defaultSellerId: null } });
    await tx.vendor.deleteMany({ where: { projectId } });
    await tx.partner.deleteMany({ where: { projectId } });
    await tx.bankAccount.deleteMany({ where: { projectId } });
    await tx.account.updateMany({ where: { projectId }, data: { parentId: null } });
    await tx.account.deleteMany({ where: { projectId } });
    await tx.accountingPeriod.deleteMany({ where: { projectId } });
    await tx.projectSetting.deleteMany({ where: { projectId } });
    await tx.documentTemplate.deleteMany({ where: { projectId } });
    await tx.backgroundJob.deleteMany({ where: { projectId } });
    await tx.userProjectAccess.deleteMany({ where: { projectId } });
    await tx.project.delete({ where: { id: projectId } });
    await audit(tx, ctx, 'project.deleted', projectId, {
      name: project.name,
      code: project.code,
      deletedProperties: properties,
    });
    return { deleted: true, projectId, deletedProperties: properties };
  });
}
