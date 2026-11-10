import type { StaffRecord } from "../../domain.ts";
import type { createTemplateAdminService } from "../../services/whatsapp/template-admin.service.ts";

type TemplateAdminService = ReturnType<typeof createTemplateAdminService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createClinicTemplatesController(templates: TemplateAdminService, actor: ActorFn) {
  return {
    list: async (header: string | undefined) => templates.listForClinic(await actor(header)),
    submitOne: async (header: string | undefined, body: { name: string }) =>
      templates.submitOneForClinic(await actor(header), body),
    submitMissing: async (
      header: string | undefined,
      body: { names?: string[]; mustHaveOnly?: boolean },
    ) => templates.submitMissingForClinic(await actor(header), body),
  };
}
