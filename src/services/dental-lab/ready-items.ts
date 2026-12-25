import type { DentalLabRate } from "../../repositories/dental-lab.repository.ts";

/**
 * The common work of a dental lab, put in every new lab's own price list. Each lab then edits, prices or
 * hides them for itself. They come without a price: a made-up price could end up on a real bill.
 * `key` is part of the stored id, so never change one.
 */
export const READY_DENTAL_ITEMS: ({ key: string } & Pick<DentalLabRate, "name" | "material" | "unit">)[] = [
  { key: "zirconia-crown", name: "Zirconia crown", material: "Zirconia", unit: "tooth" },
  { key: "zirconia-bridge", name: "Zirconia bridge unit", material: "Zirconia", unit: "tooth" },
  { key: "pfm-crown", name: "PFM crown", material: "PFM (porcelain fused to metal)", unit: "tooth" },
  { key: "pfm-bridge", name: "PFM bridge unit", material: "PFM (porcelain fused to metal)", unit: "tooth" },
  { key: "emax-crown", name: "E-max crown", material: "E-max (lithium disilicate)", unit: "tooth" },
  { key: "emax-veneer", name: "E-max veneer", material: "E-max (lithium disilicate)", unit: "tooth" },
  { key: "inlay-onlay", name: "Inlay / onlay", material: "E-max (lithium disilicate)", unit: "tooth" },
  { key: "metal-crown", name: "Full metal crown", material: "Metal (Ni-Cr)", unit: "tooth" },
  { key: "post-core", name: "Post and core", material: "Metal (Ni-Cr)", unit: "tooth" },
  { key: "temporary-crown", name: "Temporary crown", material: "PMMA (temporary)", unit: "tooth" },
  { key: "implant-crown", name: "Implant crown", material: "Zirconia", unit: "tooth" },
  { key: "complete-denture", name: "Complete denture", material: "Acrylic", unit: "arch" },
  { key: "acrylic-partial", name: "Acrylic partial denture", material: "Acrylic", unit: "arch" },
  { key: "flexible-partial", name: "Flexible partial denture", material: "Flexible (Valplast)", unit: "arch" },
  { key: "cast-partial", name: "Cast partial denture", material: "Cobalt chrome", unit: "arch" },
  { key: "night-guard", name: "Night guard", material: "Acrylic", unit: "arch" },
  { key: "retainer", name: "Retainer", material: "Acrylic", unit: "arch" },
  { key: "denture-repair", name: "Denture repair", material: "Acrylic", unit: "piece" },
];
