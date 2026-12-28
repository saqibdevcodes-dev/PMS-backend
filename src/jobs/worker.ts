import { deliverInvitation } from '../modules/portal/invitations.js';
import { deliverCredentials } from '../modules/portal/credentials.js';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { z } from 'zod';
import pino from 'pino';
import { env } from '../config/env.js';
import { db } from '../database/client.js';
import { businessEvent, scheduleReminders } from './events.js';
import { decrypt } from '../common/security.js';
import { generateArtifact } from './artifacts.js';
import { deliverNotification, sendEmail } from '../integrations/notifications.js';
import { deleteObject, ensureStorage, storage } from '../integrations/storage.js';
import { redis } from '../integrations/redis.js';
import { webLink } from '../common/notifications.js';
const logger = pino();
const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
export const queue = new Queue(env.NODE_ENV === 'test' ? 'pms-events-test' : 'pms-events', {
  connection,
});
const worker = new Worker(
  env.NODE_ENV === 'test' ? 'pms-events-test' : 'pms-events',
  async (job) => {
    if (job.name === 'maintenance') {
      await scheduleReminders();
      return;
    }
    const event = await db.outbox.findUnique({ where: { id: job.id! } });
    if (!event || event.processedAt) return;
    if (event.kind === 'export' || event.kind === 'document')
      await generateArtifact(z.object({ jobId: z.uuid() }).parse(event.payload).jobId);
    else if (event.kind === 'project-storage-delete') {
      const { projectId, keys } = z
        .object({ projectId: z.uuid(), keys: z.array(z.string()).max(200) })
        .parse(event.payload);
      if (await db.project.findUnique({ where: { id: projectId } }))
        throw new Error('Project still exists');
      const referenced = new Set([
        ...(
          await db.imageAsset.findMany({ where: { key: { in: keys } }, select: { key: true } })
        ).map((item) => item.key),
        ...(
          await db.document.findMany({ where: { key: { in: keys } }, select: { key: true } })
        ).map((item) => item.key),
        ...(
          await db.backgroundJob.findMany({
            where: { resultKey: { in: keys } },
            select: { resultKey: true },
          })
        ).map((item) => item.resultKey),
      ]);
      for (const key of keys) {
        if (
          !(
            key.startsWith(`projects/${projectId}/`) ||
            /^images\/[a-f0-9-]{36}\.[a-z0-9]+$/i.test(key)
          ) ||
          key.includes('\\') ||
          key.split('/').includes('..')
        )
          throw new Error('Invalid project storage key');
        if (!referenced.has(key)) await deleteObject(key);
      }
    } else if (event.kind === 'storage-delete') {
      const { key } = z
        .object({
          key: z.string().regex(/^projects\/[a-f0-9-]{36}\/documents\/[a-f0-9-]{36}\.[a-z0-9]+$/i),
        })
        .parse(event.payload);
      await deleteObject(key);
    } else if (event.kind === 'password-reset') {
      const input = z.object({ userId: z.uuid(), encryptedToken: z.string() }).parse(event.payload);
      const user = await db.user.findUniqueOrThrow({ where: { id: input.userId } });
      if (
        user.accountType !== 'CUSTOMER' ||
        (await db.customer.count({ where: { portalUserId: user.id, portalAccessEnabled: true } }))
      )
        await sendEmail(
          user.email,
          'Reset your Etihad Real Estate password',
          `Open the password reset screen: ${webLink('/reset-password')}\n\nYour one-time reset token is ${decrypt(input.encryptedToken)}. Paste it into the Recovery token field and choose a new password. It expires in 30 minutes.\n\nIf you did not request this, you can ignore this email. Your password has not changed.`,
          event.id,
        );
    } else if (event.kind === 'customer-credentials') {
      const input = z
        .object({ customerId: z.uuid(), encryptedPassword: z.string(), issuedAt: z.string() })
        .parse(event.payload);
      await deliverCredentials(input.customerId, input.encryptedPassword, input.issuedAt, event.id);
    } else if (event.kind === 'customer-invitation') {
      const input = z
        .object({ invitationId: z.uuid(), encryptedToken: z.string() })
        .parse(event.payload);
      await deliverInvitation(input.invitationId, input.encryptedToken, event.id);
    } else if (event.kind === 'notification' || event.kind === 'customer-welcome') {
      await deliverNotification(
        z.object({ notificationId: z.uuid() }).parse(event.payload).notificationId,
        event.kind === 'customer-welcome',
      );
    } else if (event.kind === 'business-event') {
      await businessEvent(event);
    } else throw new Error('Unrecognized outbox event');
    await db.outbox.updateMany({
      where: { id: event.id },
      data: {
        processedAt: new Date(),
        ...(event.kind === 'customer-credentials' ? { payload: { completed: true } } : {}),
      },
    });
  },
  { connection, concurrency: 4 },
);
worker.on('failed', (job, error) =>
  logger.error({ jobId: job?.id, error: error.message }, 'Background delivery failed'),
);
async function dispatch() {
  const events = await db.outbox.findMany({
    where: { dispatchedAt: null },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  for (const event of events) {
    await queue.add(
      event.kind,
      {},
      {
        jobId: event.id,
        attempts: 8,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: false,
        removeOnFail: false,
      },
    );
    await db.outbox.updateMany({ where: { id: event.id }, data: { dispatchedAt: new Date() } });
  }
}
await ensureStorage();
await queue.upsertJobScheduler(
  'pms-maintenance',
  { every: 60000 },
  {
    name: 'maintenance',
    data: {},
    opts: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
  },
);
let dispatching = false;
const timer = setInterval(() => {
  if (dispatching) return;
  dispatching = true;
  dispatch()
    .catch((error) => logger.error({ error: String(error) }, 'Outbox dispatch failed'))
    .finally(() => {
      dispatching = false;
    });
}, 1000);
async function shutdown() {
  clearInterval(timer);
  await worker.close();
  await queue.close();
  await connection.quit();
  await redis.quit();
  await db.$disconnect();
  storage.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
logger.info('PMS worker ready');
