import type { StaffRecord } from "../../domain.ts";
import type { createTemplateAdminService } from "../../services/whatsapp/template-admin.service.ts";

type TemplateAdminService = ReturnType<typeof createTemplateAdminService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminTemplatesController(templates: TemplateAdminService, actor: ActorFn) {
  return {
    list: async (
      header: string | undefined,
      query: { scope: "shared" | "clinic"; clinicId?: string },
    ) => templates.listForAdmin(await actor(header), query.scope, query.clinicId),

    submitOne: async (
      header: string | undefined,
      body: {
        scope: "shared" | "clinic";
        clinicId?: string | null;
        name: string;
        version?: "live" | "next";
      },
    ) => templates.submitOneForAdmin(await actor(header), body),

    activate: async (
      header: string | undefined,
      body: {
        scope: "shared" | "clinic";
        clinicId?: string | null;
        name: string;
        version: "live" | "next";
      },
    ) => templates.activateForAdmin(await actor(header), body),

    createCustom: async (
      header: string | undefined,
      body: {
        scope: "shared" | "clinic";
        clinicId?: string | null;
        name: string;
        category: "UTILITY" | "MARKETING";
        body: string;
        examples: string[];
      },
    ) => templates.createCustomForAdmin(await actor(header), body),

    submitMissing: async (
      header: string | undefined,
      body: {
        scope: "shared" | "clinic";
        clinicId?: string | null;
        names?: string[];
        mustHaveOnly?: boolean;
      },
    ) => templates.submitMissingForAdmin(await actor(header), body),

    deleteOne: async (
      header: string | undefined,
      body: { scope: "shared" | "clinic"; clinicId?: string | null; name: string },
    ) => templates.deleteForAdmin(await actor(header), body),
  };
}
