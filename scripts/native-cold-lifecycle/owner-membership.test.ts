import {expect,it,vi} from "vitest";
import {readColdHttpOwnerId,READ_COLD_HTTP_OWNER_SQL} from "./owner-membership";
const business="00000000-0000-4000-8000-000000000001",owner="00000000-0000-4000-8000-000000000002";
it("selects only the recorded active admin owner, bound workspace, non-hidden source",async()=>{
  const query=vi.fn(async()=>({rows:[{owner}]}));
  expect(await readColdHttpOwnerId({query} as never,business)).toBe(owner);
  expect(query).toHaveBeenCalledExactlyOnceWith(READ_COLD_HTTP_OWNER_SQL,[business]);
  expect(READ_COLD_HTTP_OWNER_SQL).toContain("m.user_id=b.owner_id AND m.role='admin' AND m.status='active'");
  expect(READ_COLD_HTTP_OWNER_SQL).toContain("d.hidden_at IS NOT NULL");
});
it.each([[],[{owner:"not-uuid"}],[{owner},{owner}]])("refuses missing, corrupt or ambiguous owner authority",async(...rows)=>{
  const query=vi.fn(async()=>({rows}));
  expect(await readColdHttpOwnerId({query} as never,business)).toBeNull();
});
it("refuses invalid workspace before SQL and independently re-reads after membership loss",async()=>{
  const query=vi.fn().mockResolvedValueOnce({rows:[{owner}]}).mockResolvedValueOnce({rows:[]});
  expect(await readColdHttpOwnerId({query} as never,"wrong")).toBeNull();
  expect(query).not.toHaveBeenCalled();
  expect(await readColdHttpOwnerId({query} as never,business)).toBe(owner);
  expect(await readColdHttpOwnerId({query} as never,business)).toBeNull();
  expect(query).toHaveBeenCalledTimes(2);
});
