import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';

export interface WorkerRuntime {
  stop(): Promise<void>;
}

export function startWorkerRuntime(deps: {
  config: Pick<AppConfig, 'RUN_MODE' | 'OUTBOX_POLL_INTERVAL_MS' | 'RECOVERY_INTERVAL_MS'>;
  logger: Logger;
}): WorkerRuntime {
  const workerLogger = deps.logger.child({ component: 'worker' });
  workerLogger.info(
    {
      outboxPollIntervalMs: deps.config.OUTBOX_POLL_INTERVAL_MS,
      recoveryIntervalMs: deps.config.RECOVERY_INTERVAL_MS,
    },
    'Worker runtime initialized (Phase 1 skeleton)',
  );

  return {
    stop(): Promise<void> {
      workerLogger.info('Worker runtime stopped');
      return Promise.resolve();
    },
  };
}
