import {describe,expect,it} from "vitest";
import {decisionComponentObjectShapeSql,experimentalDecisionBlockersSql,
  experimentalDecisionPairSql,NATIVE_DECISION_COMPONENT_ENCODING} from "./native-decision-components-codec";
describe("experimental component reader contract",()=>{
  it("keeps a tenant, digest and explicit codec binding",()=>{
    const sql=experimentalDecisionPairSql("e","objects");
    expect(sql).toContain("object.tenant=e.tenant");
    expect(sql).toContain("object.digest=e.component_ref");
    expect(sql).toContain(NATIVE_DECISION_COMPONENT_ENCODING);
    expect(sql).toContain("e.decision_output IS NULL");
    expect(sql).toContain("e.prior_hysteresis IS NULL");
    expect(sql).toContain("ELSE NULL");
    expect(sql).not.toContain("COALESCE");
  });
  it("requires exactly two object-valued keys, with unknown SQL values refused",()=>{
    expect(decisionComponentObjectShapeSql("pair")).toContain("IS TRUE");
    expect(decisionComponentObjectShapeSql("pair")).toContain("(pair-'decision_output'-'prior_hysteresis')='{}'::jsonb");
  });
  it("distinguishes unavailable blockers from an actual empty array and rejects unsafe aliases",()=>{
    expect(experimentalDecisionBlockersSql("resolved")).toContain("='array'");
    expect(experimentalDecisionBlockersSql("resolved")).toContain("ELSE NULL");
    expect(experimentalDecisionBlockersSql("resolved")).not.toContain("COALESCE");
    expect(()=>experimentalDecisionPairSql("x;drop","o")).toThrow();
    expect(()=>experimentalDecisionPairSql("e","x;drop")).toThrow();
    expect(()=>experimentalDecisionBlockersSql("x;drop")).toThrow();
  });
});
