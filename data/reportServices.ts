import { allServices, serviceDisplayName, serviceDisplayNameWithAddOn, type ServiceAddOnKey } from "@/data/serviceTree";

export type ReportModifier = { name: string; amount: number; durationMinutes?: number };
/** `technician` is set only when a guest's services were done by more than one technician. */
export type ReportServiceLine = { name: string; amount: number; durationMinutes?: number; modifiers?: ReportModifier[]; technician?: string };

const normalizeName = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function matchServiceLabel(label: string) {
  const normalizedLabel = normalizeName(label);
  if (["extra strong calcium gel", "gel calcium extra fort", "treatment extra strong calcium gel", "traitement gel calcium extra fort"].includes(normalizedLabel)) {
    const service = allServices.find((candidate) => candidate.id === "treatment-extra-calcium-strong-gel");
    if (service) return { service, addOnKey: undefined as ServiceAddOnKey | undefined };
  }
  for (const service of allServices) {
    if ([serviceDisplayName(service, "en"), serviceDisplayName(service, "fr"), service.nameEn, service.nameFr].some((name) => normalizeName(name) === normalizedLabel)) {
      return { service, addOnKey: undefined as ServiceAddOnKey | undefined };
    }
    if (service.addOn && [serviceDisplayNameWithAddOn(service, "en", service.addOn.key), serviceDisplayNameWithAddOn(service, "fr", service.addOn.key)].some((name) => normalizeName(name) === normalizedLabel)) {
      return { service, addOnKey: service.addOn.key };
    }
  }
  return null;
}

function matchesAddOn(name: string, addOn: NonNullable<(typeof allServices)[number]["addOn"]>) {
  const normalized = normalizeName(name);
  return [addOn.nameEn, addOn.nameFr].some((label) => {
    const expected = normalizeName(label);
    return normalized === expected || normalized.includes(expected);
  });
}

/** Canonicalizes known service and modifier labels, and attaches current menu durations without changing paid amounts. */
export function normalizeReportServices(services: ReportServiceLine[]): ReportServiceLine[] {
  return services.map((line) => {
    const match = matchServiceLabel(line.name);
    if (!match) return line;
    const { service, addOnKey } = match;
    const addOn = service.addOn;
    let foundAddOn = false;
    const modifiers = (line.modifiers ?? []).map((modifier) => {
      if (addOn && matchesAddOn(modifier.name, addOn)) {
        foundAddOn = true;
        return { ...modifier, name: addOn.nameEn, durationMinutes: addOn.durationMinutes };
      }
      return modifier;
    });
    let amount = line.amount;
    if (addOnKey && addOn && !foundAddOn) {
      const addOnAmount = Math.min(addOn.priceCad, Math.max(0, amount));
      amount -= addOnAmount;
      modifiers.push({ name: addOn.nameEn, amount: addOnAmount, durationMinutes: addOn.durationMinutes });
    }
    return {
      ...line,
      name: service.id === "treatment-extra-calcium-strong-gel" ? "Extra Strong Calcium gel" : serviceDisplayName(service, "en"),
      amount,
      durationMinutes: service.durationMinutes,
      ...(modifiers.length ? { modifiers } : {}),
    };
  });
}
