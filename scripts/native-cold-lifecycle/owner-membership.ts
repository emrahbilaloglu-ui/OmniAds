import type { PoolClient } from "pg";
import { UUID } from "../native-storage-batch/common";

/** The actual authenticated HTTP proof requires the workspace's recorded
 * owner, with exactly one active admin membership, and a non-hidden workspace.
 * A service account, another admin, a former owner, or a pending member is
 * not an equivalent authority. This is a bounded SELECT only. */
export const READ_COLD_HTTP_OWNER_SQL = `SELECT b.owner_id::text owner FROM businesses b JOIN memberships m
    ON m.business_id=b.id AND m.user_id=b.owner_id AND m.role='admin' AND m.status='active'
    WHERE b.id=$1::uuid AND NOT EXISTS(SELECT 1 FROM business_deletion_jobs d WHERE d.business_ref_id=b.id AND d.hidden_at IS NOT NULL)`;

export async function readColdHttpOwnerId(db:Pick<PoolClient,"query">,businessId:string):Promise<string|null>{
  if(!UUID.test(businessId))return null;
  const owners=(await db.query<{owner:string}>(READ_COLD_HTTP_OWNER_SQL,[businessId])).rows;
  return owners.length===1&&UUID.test(owners[0]!.owner)?owners[0]!.owner:null;
}
