/**
 * Broker Sync Scheduler
 * Handles automatic scheduled syncing of broker connections
 *
 * Runs every 15 minutes to check for connections due for sync
 */

const BrokerConnection = require('../../models/BrokerConnection');
const brokerSyncService = require('./index');
const BrokerReauthNotificationService = require('./brokerReauthNotificationService');

const SCHEDULER_INTERVAL = 15 * 60 * 1000; // 15 minutes
const MAX_CONCURRENT_SYNCS = 3;

class BrokerSyncScheduler {
  constructor() {
    this.interval = null;
    this.isRunning = false;
    this.currentSyncs = 0;
  }

  /**
   * Process all connections due for scheduled sync
   */
  async processDueSyncs() {
    if (this.isRunning) {
      console.log('[BROKER-SCHEDULER] Previous run still in progress, skipping...');
      return;
    }

    this.isRunning = true;
    const logPrefix = '[BROKER-SCHEDULER]';

    try {
      console.log(`[detail omitted] Checking for scheduled syncs...`);

      const reminderResults = await BrokerReauthNotificationService.sendDueReminders();
      if (reminderResults.claimed > 0) {
        console.log(`[detail omitted] Sent [detail omitted] Schwab reauthorization reminder(s)`);
      }

      // Find connections due for sync
      const confirmations = (await BrokerConnection.findDueForConfirmationSync()) || [];
      const activity_connections = await BrokerConnection.findDueForSync();
      // Confirmation work gets the first slot. Activity backfills retain their
      // own due times and retry cursor even while confirmation polling runs.
      const dueConnections = [
        ...confirmations.map(connection => ({ ...connection, ibkr_confirmation_due: true })),
        ...activity_connections
      ];

      if (dueConnections.length === 0) {
        console.log(`[detail omitted] No connections due for sync`);
        return;
      }

      console.log(`[detail omitted] Found [detail omitted] connections due for sync`);

      // Process syncs with concurrency limit
      const results = [];
      const queue = [...dueConnections];

      while (queue.length > 0) {
        // Process up to MAX_CONCURRENT_SYNCS at a time
        const batch = [];
        for (let index = 0; index < queue.length && batch.length < MAX_CONCURRENT_SYNCS;) {
          if (batch.some(connection => connection.id === queue[index].id)) { index++; continue; }
          batch.push(queue.splice(index, 1)[0]);
        }

        const batchResults = await Promise.allSettled(
          batch.map(connection => this.syncConnection(connection))
        );

        // Collect results
        batchResults.forEach((result, index) => {
          const connection = batch[index];
          if (result.status === 'fulfilled') {
            results.push({
              connectionId: connection.id,
              brokerType: connection.brokerType,
              userId: connection.userId,
              success: result.value.success,
              imported: result.value.imported || 0,
              duplicates: result.value.duplicates || 0,
              error: result.value.error
            });
          } else {
            results.push({
              connectionId: connection.id,
              brokerType: connection.brokerType,
              userId: connection.userId,
              success: false,
              error: result.reason?.message || 'Unknown error'
            });
          }
        });

        // Small delay between batches to avoid overwhelming APIs
        if (queue.length > 0) {
          await this.sleep(5000);
        }
      }

      // Log summary
      const successCount = results.filter(r => r.success).length;
      const failCount = results.filter(r => !r.success).length;
      const totalImported = results.reduce((sum, r) => sum + (r.imported || 0), 0);

      console.log(`[detail omitted] Scheduled sync batch complete:`);
      console.log(`[detail omitted]   Successful: [detail omitted]`);
      console.log(`[detail omitted]   Failed: [detail omitted]`);
      console.log(`[detail omitted]   Total trades imported: [detail omitted]`);

      // Log failures for debugging
      results.filter(r => !r.success).forEach(r => {
        console.error(`[detail omitted] Failed sync for [detail omitted] connection [detail omitted]: [detail omitted]`);
      });

    } catch (error) {
      console.error(`[detail omitted] [ERROR] Scheduler error:`);
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Sync a single connection
   */
  async syncConnection(connection) {
    console.log(`[BROKER-SCHEDULER] Syncing [detail omitted] connection [detail omitted]...`);

    try {
      const retry = connection.brokerType === 'ibkr'
        ? connection.ibkrBackfillRetry
        : null;
      const result = await brokerSyncService.syncConnection(connection.id, connection.ibkr_confirmation_due ? {
        syncType: 'ibkr_confirmation', report_type: 'trade_confirmation'
      } : retry ? {
        syncType: 'ibkr_timeout_retry',
        startDate: retry.floor,
        endDate: retry.window_end,
        referenceCode: retry.reference_code
      } : {
        syncType: 'scheduled'
      });

      return result;
    } catch (error) {
      console.error(`[BROKER-SCHEDULER] Sync failed for [detail omitted]:`);

      // Update connection failure status. Errors thrown before the sync log
      // exists (lock contention, pool timeouts) are usually transient and must
      // not lock the connection into 'error'.
      if (connection.ibkr_confirmation_due) {
        await BrokerConnection.updateConfirmationSync(connection.id, { error: Object.assign(error, { transient: brokerSyncService.isTransientSyncError(error) }) });
      } else {
        await BrokerConnection.updateAfterFailure(connection.id, error.message, {
          transient: brokerSyncService.isTransientSyncError(error)
        });
      }

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Start the scheduler
   */
  start() {
    console.log('[BROKER-SCHEDULER] Starting broker sync scheduler...');
    console.log(`[BROKER-SCHEDULER] Check interval: [detail omitted] minutes`);

    // Run immediately on start
    this.processDueSyncs().catch(error => {
      console.error('[BROKER-SCHEDULER] Initial run failed:');
    });

    // Schedule regular runs
    this.interval = setInterval(() => {
      this.processDueSyncs().catch(error => {
        console.error('[BROKER-SCHEDULER] Scheduled run failed:');
      });
    }, SCHEDULER_INTERVAL);

    console.log('[BROKER-SCHEDULER] Scheduler started');
  }

  /**
   * Stop the scheduler
   */
  stop() {
    console.log('[BROKER-SCHEDULER] Stopping broker sync scheduler...');

    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }

    console.log('[BROKER-SCHEDULER] Scheduler stopped');
  }

  /**
   * Get scheduler status
   */
  getStatus() {
    return {
      running: this.interval !== null,
      processing: this.isRunning,
      checkIntervalMinutes: SCHEDULER_INTERVAL / 60000,
      maxConcurrentSyncs: MAX_CONCURRENT_SYNCS
    };
  }

  /**
   * Sleep helper
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Export singleton instance
module.exports = new BrokerSyncScheduler();
