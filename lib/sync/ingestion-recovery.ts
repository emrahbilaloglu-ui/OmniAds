export const INGESTION_RECOVERY_FLAG = "ADSECUTE_INGESTION_RECOVERY";
export const INGESTION_RECOVERY_BLOCK = {
  code: "ingestion_recovery_active",
  message: "Advertising changes are paused during data recovery.",
} as const;

export function ingestionRecoveryActive(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env[INGESTION_RECOVERY_FLAG] === "true";
}
