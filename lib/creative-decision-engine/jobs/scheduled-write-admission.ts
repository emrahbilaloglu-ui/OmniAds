import { assertSyncGrowthBoundary } from "@/lib/sync/db-growth-fence";
import { ingestionRecoveryActive } from "@/lib/sync/ingestion-recovery";

export const SCHEDULED_DECISION_CAPACITY_DEFERRED = "capacity_deferred" as const;

// The post-restart workload consumed about 670 MiB of headroom in 15 minutes.
// Keep 1 GiB ahead of scheduled derived writes for ongoing provider ingestion.
const PROVIDER_INGESTION_RESERVE_BYTES = 1024 ** 3;

function knownBytes(value: number | null | undefined): value is number {
  return value != null && Number.isSafeInteger(value) && value >= 0;
}

export async function admitScheduledDecisionWrite(operation: string): Promise<boolean> {
  if (ingestionRecoveryActive()) return false;
  const proof = await assertSyncGrowthBoundary(operation, { fresh: true }).catch(() => null);
  if (!proof?.allowed || proof.overridden || !proof.physical?.admitted) return false;

  const databaseBytes = proof.databaseAccounting?.accountedDatabaseBytes ?? proof.databaseBytes;
  const databaseBudgetBytes = proof.databaseBudgetBytes;
  const { availableBytes, minimumFreeBytes } = proof.physical;
  if (
    !knownBytes(databaseBytes) ||
    !knownBytes(databaseBudgetBytes) ||
    !knownBytes(availableBytes) ||
    !knownBytes(minimumFreeBytes)
  ) return false;

  const databaseRoom = databaseBudgetBytes - databaseBytes;
  const volumeRoom = availableBytes - minimumFreeBytes;
  if (Math.min(databaseRoom, volumeRoom) >= PROVIDER_INGESTION_RESERVE_BYTES) return true;

  console.info("[scheduled-decision-write] provider reserve", { operation, databaseRoom, volumeRoom });
  return false;
}
