import {
  createDecisionOriginAdActionIdempotencyKey,
  DECISION_ORIGIN_AD_EXECUTION_CONTRACT_VERSION,
  validateDecisionOriginAdExecutionRequest,
  type DecisionOriginAdExecutionRequest,
} from "@/lib/creative-decision-engine/execution-safety";
import {
  nativePublicationActionGateEnabled,
  type NativePublicationActionScope,
} from "@/lib/creative-decision-engine/jobs/native-publication-authority";
import type { MetaAutomationProposal } from "@/lib/meta/automation-proposals";

export function expectedNativePublicationForProposal(proposal: MetaAutomationProposal):
  Pick<NativePublicationActionScope, "providerAccountRefId" | "jobRunId" | "inputHash"> | null {
  const { providerAccountRefId, jobRunId, inputHash } = proposal.evidenceRef ?? {};
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
  return typeof providerAccountRefId === "string" && uuid.test(providerAccountRefId) &&
    typeof jobRunId === "string" && uuid.test(jobRunId) &&
    typeof inputHash === "string" && /^[a-f0-9]{64}$/.test(inputHash)
    ? { providerAccountRefId, jobRunId, inputHash }
    : null;
}

/** Rebuild the exact decision action that the proposal projected. */
export function decisionOriginRequestForProposal(
  proposal: MetaAutomationProposal,
  dryRun = false,
): DecisionOriginAdExecutionRequest | null {
  const action = proposal.proposedAction;
  if (action !== "pause" && action !== "resume") return null;
  const requireNativeProof = proposal.origin === "engine_decision" && nativePublicationActionGateEnabled();
  if (requireNativeProof && (action !== "pause" || proposal.recType !== "native_ad_cut" ||
    proposal.decisionLabel !== "cut" || !expectedNativePublicationForProposal(proposal))) return null;
  const evidence = proposal.evidenceRef ?? {};
  const read = (key: string): string => {
    const value = evidence[key];
    return typeof value === "string" ? value.trim() : "";
  };
  const base = {
    contractVersion: DECISION_ORIGIN_AD_EXECUTION_CONTRACT_VERSION,
    businessId: proposal.businessId,
    providerAccountId: proposal.providerAccountId,
    adId: proposal.scopeId,
    snapshotId: read("snapshotId"),
    evaluationId: read("evaluationId") || (requireNativeProof ? "" : proposal.recId?.trim() || ""),
    engineVersion: read("engineVersion"),
    decisionHash: read("decisionHash"),
    action,
    creativeId: read("creativeId"),
    ...(dryRun ? { dryRun: true } : {}),
  };
  const request: DecisionOriginAdExecutionRequest = {
    ...base,
    idempotencyKey: createDecisionOriginAdActionIdempotencyKey(base),
  };
  return validateDecisionOriginAdExecutionRequest(request).length === 0
    ? request
    : null;
}
