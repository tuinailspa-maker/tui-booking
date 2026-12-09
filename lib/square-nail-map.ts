import { allServices } from "@/data/serviceTree";
import { SQUARE_SERVICE_MAP } from "@/data/squareServiceMap";
import { SQUARE_TEAM_MEMBER_IDS } from "@/data/squareConfig";

export const SQUARE_NAIL_LOCATION_ID = "R73A64VPAR34X";
export const SQUARE_NAIL_LOCATION_ADDRESS = "1570 Rue Saint-Timothée, Montreal, Quebec, Canada";
export const SQUARE_NAIL_TIME_ZONE = "America/Toronto";

export const SQUARE_TEAM_IDS = {
  Jenny: SQUARE_TEAM_MEMBER_IDS.Jenny,
  "Option 1": SQUARE_TEAM_MEMBER_IDS["Option 1"],
  "Option 2": SQUARE_TEAM_MEMBER_IDS["Option 2"],
  Nana: SQUARE_TEAM_MEMBER_IDS.Nana,
  Melika: SQUARE_TEAM_MEMBER_IDS.Melika,
} as const;

export type NailServiceCategory = "repair" | "hands" | "feet" | "removal" | "wax";
export type NailServiceVariation = {
  serviceId: string;
  nameEn: string;
  nameFr: string;
  variationId: string;
  version: number;
  durationMinutes: number;
  waxArea?: "body" | "facial" | "intimate";
};

const serviceById = new Map(allServices.map((service) => [service.id, service]));
const staticVariations = Object.entries(SQUARE_SERVICE_MAP).flatMap(([serviceId, mapping]) => {
  const service = serviceById.get(serviceId);
  if (!service || !mapping) return [];
  const waxArea = serviceId.startsWith("waxing-")
    ? serviceId.startsWith("waxing-bikini-") || serviceId.startsWith("waxing-brazilian-")
      ? "intimate" as const
      : ["waxing-chin", "waxing-upper-lip", "waxing-eyebrow"].includes(serviceId)
        ? "facial" as const
        : "body" as const
    : undefined;
  return [{
    serviceId,
    nameEn: service.nameEn,
    nameFr: service.nameFr,
    variationId: mapping.variationId,
    version: mapping.version,
    durationMinutes: mapping.durationMinutes,
    ...(waxArea ? { waxArea } : {}),
  }];
});

export const SQUARE_SERVICE_VARIATIONS: Record<NailServiceCategory, readonly NailServiceVariation[]> = {
  repair: staticVariations.filter((service) => service.serviceId.startsWith("repair-")),
  hands: staticVariations.filter((service) => service.serviceId.startsWith("hands-") || service.serviceId.startsWith("enhancement-")),
  feet: staticVariations.filter((service) => service.serviceId.startsWith("feet-")),
  removal: staticVariations.filter((service) => service.serviceId.startsWith("removal-")),
  wax: staticVariations.filter((service) => service.serviceId.startsWith("waxing-")),
};
