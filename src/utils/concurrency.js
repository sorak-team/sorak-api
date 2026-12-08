import { Conflict } from './http-error.js';

/**
 * Verify optimistic concurrency using client-provided updatedAt/updated_at timestamp.
 * Throws 409 Conflict with structured details if the server record was modified more recently.
 */
export function assertOptimisticConcurrency({
  clientUpdatedAt,
  serverUpdatedAt,
  resourceLabel = 'Dữ liệu',
  updaterName = null,
  serverData = null,
}) {
  if (!clientUpdatedAt || !serverUpdatedAt) return;

  const clientTime = new Date(clientUpdatedAt).getTime();
  const serverTime = new Date(serverUpdatedAt).getTime();
  if (Number.isNaN(clientTime) || Number.isNaN(serverTime)) return;

  if (Math.abs(serverTime - clientTime) > 1000) {
    const who = updaterName ? ` bởi ${updaterName}` : '';
    throw new Conflict(
      `${resourceLabel} đã được cập nhật${who} ở phiên khác. Vui lòng tải lại dữ liệu trước khi lưu.`,
      {
        code: 'STALE_DATA',
        serverUpdatedAt: new Date(serverTime).toISOString(),
        updaterName: updaterName || null,
        serverData,
      },
    );
  }
}
