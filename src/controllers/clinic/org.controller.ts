import type { StaffRecord } from "../../domain.ts";
import type { OrgService } from "../../services/clinic/org.service.ts";

type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createOrgController(org: OrgService, actor: ActorFn) {
  return {
    listBranches: async (header: string | undefined) => org.listBranches(await actor(header)),
    createBranch: async (
      header: string | undefined,
      body: { name: string; slug?: string; phone: string; address?: string | null },
    ) => org.createBranch(await actor(header), body),
    switchBranch: async (header: string | undefined, clinicId: string) =>
      org.switchBranch(await actor(header), clinicId),
    retireBranch: async (header: string | undefined, clinicId: string) =>
      org.retireBranch(await actor(header), clinicId),
    moneySummary: async (header: string | undefined, from: string, to: string) =>
      org.moneySummary(await actor(header), from, to),
  };
}
