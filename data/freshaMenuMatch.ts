import type { FreshaService } from "@/data/freshaBookingDetails";
import { allServices, serviceTree, type ServiceLeaf, type ServiceNode } from "@/data/serviceTree";
import { SQUARE_SERVICE_MAP } from "@/data/squareServiceMap";

function menuWords(value: string) {
  return new Set(normalizeMenuText(value).trim().split(" ").filter((word) => word.length > 1));
}

function leafMinutes(node: ServiceNode): number[] {
  return node.type === "service" ? [node.durationMinutes] : node.children.flatMap(leafMinutes);
}

/**
 * Fresha Partner emails can name only a service group ("Nail Enhancement : Acrylic / Builder Gel / Gel X").
 * Without an .ics the slot is held for the group's longest menu service, so it is never under-blocked.
 */
export function serviceGroupDurationMinutes(group: string): number | null {
  const groupWords = menuWords(group);
  if (!groupWords.size) return null;
  let best: { score: number; minutes: number } | null = null;
  const visit = (nodes: ServiceNode[]) => {
    for (const node of nodes) {
      if (node.type !== "branch") continue;
      const branchWords = menuWords(node.nameEn);
      const shared = [...branchWords].filter((word) => groupWords.has(word)).length;
      const score = shared / new Set([...branchWords, ...groupWords]).size;
      const minutes = Math.max(...leafMinutes(node));
      if (score >= 0.6 && Number.isFinite(minutes) && (!best || score > best.score)) best = { score, minutes };
      visit(node.children);
    }
  };
  visit(serviceTree);
  return best ? (best as { minutes: number }).minutes : null;
}

/**
 * Square, Fresha and book.tuinailspa.ca share one menu, so a Fresha service line can be resolved to
 * the canonical service (name, minutes, price) instead of trusting whatever the email happened to show.
 */

export type MenuMatch = { service: ServiceLeaf; addOn: boolean };

export type MenuMatchDiagnostics = {
  extracted: number;
  matchedExtracted: number;
  scannedBody: number;
  unmatched: string[];
};

const TOTAL_LINE = /\b(?:total|subtotal|sous-total|taxes?|tps|tvq|gst|qst|hst|tip|pourboire|deposit|d[ée]p[ôo]t|balance|solde|discount|rabais|remise)\b/i;

export function normalizeMenuText(value: string) {
  return ` ${value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `;
}

type Alias = { key: string; words: number; service: ServiceLeaf };

function buildAliases() {
  const segmentOwners = new Map<string, Set<string>>();
  const squareSegments = new Map<string, string[]>();
  for (const service of allServices) {
    const squareName = SQUARE_SERVICE_MAP[service.id]?.squareName;
    if (!squareName) continue;
    const segments = squareName.split(/\s+\/\s+|\s+—\s+/).map(normalizeMenuText).filter((segment) => segment.trim());
    squareSegments.set(service.id, segments);
    for (const segment of segments) {
      if (!segmentOwners.has(segment)) segmentOwners.set(segment, new Set());
      segmentOwners.get(segment)!.add(service.id);
    }
  }

  const aliases: Alias[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined, service: ServiceLeaf) => {
    if (!raw) return;
    const key = normalizeMenuText(raw);
    const words = key.trim().split(" ").length;
    // "Option 1" / "Option 2" are also technician names, so they never identify a service alone.
    if (key.trim().length < 4 || /^ option [12] $/.test(key) || seen.has(`${key}|${service.id}`)) return;
    seen.add(`${key}|${service.id}`);
    aliases.push({ key, words, service });
  };
  for (const service of allServices) {
    add(service.displayNameEn, service);
    add(service.displayNameFr, service);
    add(SQUARE_SERVICE_MAP[service.id]?.squareName, service);
    // "Manicure - No Polish" / "Pédicure Shellac": the item part of the Square name, when it names only this service.
    for (const segment of squareSegments.get(service.id) ?? []) {
      if (segmentOwners.get(segment)?.size === 1) add(segment, service);
    }
  }
  // An alias shared by several services ("Shellac") cannot identify one of them.
  const owners = new Map<string, Set<string>>();
  for (const alias of aliases) {
    if (!owners.has(alias.key)) owners.set(alias.key, new Set());
    owners.get(alias.key)!.add(alias.service.id);
  }
  return aliases
    .filter((alias) => owners.get(alias.key)!.size === 1)
    .sort((left, right) => right.key.length - left.key.length);
}

let cachedAliases: Alias[] | null = null;
const menuAliases = () => (cachedAliases ??= buildAliases());

const TECHNICIAN_ALIAS = / option [12] /;

function addOnMentioned(service: ServiceLeaf, text: string, normalized: string) {
  const addOn = service.addOn;
  if (!addOn) return false;
  if (addOn.key === "length-ml") return /\bm\s*\/\s*l\b|\bmedium\s*(?:\/|or|ou)?\s*long\b/i.test(text);
  if (addOn.key === "over-3-weeks") return /\b(?:over|more than|plus de)\s*3\s*(?:weeks?|semaines?)\b/i.test(text);
  return [addOn.nameEn, addOn.nameFr].some((name) => normalized.includes(normalizeMenuText(name)));
}

/** Exact alias first; otherwise the longest multi-word alias contained in the line. */
export function matchMenuService(text: string): MenuMatch | null {
  const normalized = normalizeMenuText(text);
  const aliases = menuAliases();
  const found =
    aliases.find((alias) => alias.key === normalized) ??
    aliases.find((alias) => alias.words >= 2 && !TECHNICIAN_ALIAS.test(alias.key) && normalized.includes(alias.key));
  if (!found) return null;
  return { service: found.service, addOn: addOnMentioned(found.service, text, normalized) };
}

/** Every menu service named in the body, in order, for emails whose service lines carry no price or duration. */
export function scanMenuServices(text: string): MenuMatch[] {
  const matches: MenuMatch[] = [];
  const used = new Set<string>();
  const aliases = menuAliases().filter((alias) => alias.words >= 2 && !TECHNICIAN_ALIAS.test(alias.key));
  for (const line of text.split("\n")) {
    if (!line.trim() || TOTAL_LINE.test(line)) continue;
    let remaining = normalizeMenuText(line);
    for (const alias of aliases) {
      if (!remaining.includes(alias.key)) continue;
      remaining = remaining.replace(alias.key, " | ");
      if (used.has(alias.service.id)) continue;
      used.add(alias.service.id);
      matches.push({ service: alias.service, addOn: addOnMentioned(alias.service, line, normalizeMenuText(line)) });
    }
    if (matches.length >= 10) break;
  }
  return matches;
}

function toFreshaService(match: MenuMatch, fromEmail?: FreshaService): FreshaService {
  const { service, addOn } = match;
  const withAddOn = addOn && service.addOn ? service.addOn : null;
  return {
    name: withAddOn ? `${service.displayNameEn ?? service.nameEn} + ${withAddOn.nameEn}` : service.displayNameEn ?? service.nameEn,
    durationMinutes: fromEmail?.durationMinutes ?? service.durationMinutes + (withAddOn?.durationMinutes ?? 0),
    priceCents: fromEmail?.priceCents ?? Math.round((service.priceCad + (withAddOn?.priceCad ?? 0)) * 100),
    currency: fromEmail?.currency ?? "CAD",
    menuServiceId: service.id,
    category: fromEmail?.category ?? null,
  };
}

/**
 * Resolves the services read from a Fresha email against the shared menu. Matched lines take the menu's
 * canonical name and fill in any missing minutes/price; when no line matches, the body is scanned for menu names.
 */
export function resolveMenuServices(extracted: FreshaService[], bodyText: string) {
  const diagnostics: MenuMatchDiagnostics = { extracted: extracted.length, matchedExtracted: 0, scannedBody: 0, unmatched: [] };
  const resolved = extracted.map((service) => {
    // "Category + Service" is the exact Square name ("Nail Enhancement : … / Gel X / Overlay / Shellac");
    // the service part alone ("Overlay / Shellac") is often shared by several menu entries.
    const match = (service.category ? matchMenuService(`${service.category} ${service.name}`) : null) ?? matchMenuService(service.name);
    if (!match) {
      diagnostics.unmatched.push(service.name);
      return service;
    }
    diagnostics.matchedExtracted += 1;
    return toFreshaService(match, service);
  });
  if (diagnostics.matchedExtracted > 0) return { services: resolved, diagnostics };
  const scanned = scanMenuServices(bodyText);
  diagnostics.scannedBody = scanned.length;
  if (!scanned.length) return { services: extracted, diagnostics };
  return { services: scanned.map((match) => toFreshaService(match)), diagnostics };
}
