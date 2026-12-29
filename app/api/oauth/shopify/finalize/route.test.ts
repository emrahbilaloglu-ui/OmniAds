import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), viewer: vi.fn(), finalize: vi.fn(), active: vi.fn(),
}));
vi.mock("@/lib/access", () => ({requireBusinessAccess:mocks.access}));
vi.mock("@/lib/shopify/install-context-access", () => ({
  SHOPIFY_INSTALL_PROOF_COOKIE:"shopify_install_proof",readShopifyInstallContextForViewer:mocks.viewer,
}));
vi.mock("@/lib/shopify/install-context", () => ({finalizeShopifyInstall:mocks.finalize}));
vi.mock("@/lib/auth", () => ({setSessionActiveBusiness:mocks.active}));

const {POST}=await import("./route");
const request=()=>new NextRequest("https://fixture.invalid/api/oauth/shopify/finalize",{
  method:"POST",body:JSON.stringify({token:"fixture-context",businessId:"fixture-business"}),
  headers:{"content-type":"application/json",cookie:"shopify_install_proof=fixture-proof"},
});
beforeEach(()=>{
  vi.resetAllMocks();
  mocks.access.mockResolvedValue({session:{sessionId:"fixture-session",user:{id:"fixture-user",email:"fixture@example.invalid"}}});
});
describe("Shopify finalize authority",()=>{
  it("refuses direct POST without valid pending actor/browser proof, even with business membership",async()=>{
    mocks.viewer.mockResolvedValue({ok:false,reason:"not_visible"});
    expect((await POST(request())).status).toBe(404);
    expect(mocks.finalize).not.toHaveBeenCalled();
    expect(mocks.viewer).toHaveBeenCalledWith(expect.objectContaining({installProof:"fixture-proof",token:"fixture-context"}));
  });
  it("preserves a structured retryable rollback and does not remint or activate the workspace",async()=>{
    mocks.viewer.mockResolvedValue({ok:true});
    mocks.finalize.mockResolvedValue({ok:false,failure:{code:"integration_save_failed",httpStatus:503,retryable:true,
      grant:"restored",message:"Retry shortly.",detail:null}});
    const response=await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({error:"integration_save_failed",retryable:true});
    expect(mocks.active).not.toHaveBeenCalled();
  });
  it("reports uncertainty without disclosing an unexpected internal failure",async()=>{
    mocks.viewer.mockResolvedValue({ok:true});
    mocks.finalize.mockRejectedValue(new Error("internal fixture detail"));
    const response=await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({error:"integration_save_unverified",retryable:false});
  });
});
