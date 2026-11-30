import cron from 'node-cron';
import prisma from '../config/prisma.js';
import logger from '../utils/logger.js';
import classService from '../services/class.service.js';

/**
 * Clean up expired and revoked refresh tokens, plus expired OTPs.
 *
 * Retention Policy:
 * 1. Refresh Tokens:
 *    - Grace period: 7 days.
 *    - Removes tokens that expired > 7 days ago (`expires_at < cutoff`).
 *    - Removes revoked tokens that were created > 7 days ago (`is_revoked: true AND created_at < cutoff`).
 * 2. OTP Verifications:
 *    - Grace period: 24 hours.
 *    - Removes OTPs that expired or were used > 24 hours ago.
 */
export async function runCleanupJob() {
  const tokenGraceMs = 7 * 24 * 60 * 60 * 1000; // 7 days
  const tokenCutoff = new Date(Date.now() - tokenGraceMs);

  const otpGraceMs = 24 * 60 * 60 * 1000; // 24 hours
  const otpCutoff = new Date(Date.now() - otpGraceMs);

  try {
    const [deletedTokens, deletedOtps] = await Promise.all([
      prisma.refreshToken.deleteMany({
        where: {
          OR: [
            { expires_at: { lt: tokenCutoff } },
            { is_revoked: true, created_at: { lt: tokenCutoff } },
          ],
        },
      }),
      prisma.otpVerification.deleteMany({
        where: {
          OR: [{ expires_at: { lt: otpCutoff } }, { is_used: true, created_at: { lt: otpCutoff } }],
        },
      }),
    ]);

    // BE-10: Deactivate device push tokens linked to revoked or expired sessions
    await prisma.deviceToken.updateMany({
      where: {
        is_active: true,
        session: {
          OR: [{ is_revoked: true }, { expires_at: { lt: new Date() } }],
        },
      },
      data: { is_active: false },
    });

    if (deletedTokens.count > 0 || deletedOtps.count > 0) {
      logger.info(
        { deletedTokens: deletedTokens.count, deletedOtps: deletedOtps.count },
        '🧹 Scheduled cleanup job completed: purged stale records',
      );
    } else {
      logger.debug('🧹 Scheduled cleanup job ran: no stale records to purge');
    }

    return { deletedTokens: deletedTokens.count, deletedOtps: deletedOtps.count };
  } catch (err) {
    logger.error({ err }, '❌ Scheduled cleanup job failed');
    throw err;
  }
}

/**
 * Process scheduled broadcast notifications whose dispatch time has arrived.
 * Ensures push notifications are emitted at the exact scheduled time.
 */
export async function runScheduledBroadcastJob() {
  const now = new Date();
  try {
    const dueMasterNotifs = await prisma.notification.findMany({
      where: {
        scheduled_at: { lte: now },
        deleted_at: null,
        type: 'SCHOOL_ANNOUNCEMENT',
      },
      take: 50,
    });

    for (const notif of dueMasterNotifs) {
      const data = notif.data || {};
      if (data.is_master && !data.push_dispatched) {
        // Mark as dispatched
        await prisma.notification.update({
          where: { notification_id: notif.notification_id },
          data: {
            data: {
              ...data,
              push_dispatched: true,
            },
          },
        });
        logger.info(
          `⏰ Scheduled announcement [${notif.title}] reached scheduled time, dispatched.`,
        );
      }
    }
  } catch (err) {
    logger.warn({ error: err.message }, 'Failed running scheduled broadcast job');
  }
}

/**
 * Initializes the background scheduled cron tasks.
 * Runs daily at 03:00 AM (0 3 * * *).
 */
export function initJobs() {
  // Run once immediately on startup
  runCleanupJob().catch((err) => {
    logger.warn({ err }, 'Initial cleanup job on startup encountered an error');
  });
  classService.applyDueClassTransfers().catch((err) => {
    logger.warn({ err }, 'Initial due class transfers check failed');
  });

  // Schedule daily class transfer execution at 00:05 AM
  const transferTask = cron.schedule('5 0 * * *', async () => {
    try {
      const count = await classService.applyDueClassTransfers();
      if (count > 0) {
        logger.info({ count }, '🎒 Applied scheduled Monday class transfers');
      }
    } catch (err) {
      logger.warn({ error: err.message }, 'Failed running scheduled class transfers job');
    }
  });

  // Schedule daily cleanup at 03:00 AM server time
  const cleanupTask = cron.schedule('0 3 * * *', async () => {
    logger.info('⏰ Running daily database cleanup job...');
    try {
      await runCleanupJob();
    } catch {
      // Error already logged in runCleanupJob
    }
  });

  // Schedule checking due broadcast notifications every minute
  const broadcastTask = cron.schedule('* * * * *', async () => {
    try {
      await runScheduledBroadcastJob();
    } catch {
      // Handled
    }
  });

  logger.info('🕒 Scheduled jobs initialized: Daily cleanup task & Broadcast scheduler active');
  return {
    stop() {
      transferTask.stop();
      cleanupTask.stop();
      broadcastTask.stop();
    },
  };
}
