export type FreshaCustomer = {
  name: string | null;
  phone: string | null;
  email: string | null;
  /** Fresha hid or masked the client's contact details. */
  hidden: boolean;
};

export type FreshaService = {
  name: string;
  durationMinutes: number | null;
  priceCents: number | null;
  currency: string | null;
  /** Shared-menu service id when the line matched the Square / book.tuinailspa.ca menu. */
  menuServiceId?: string;
  /** Fresha's category prefix from "<Category> • <Service>" lines, e.g. "Nail Enhancement : Acrylic / Builder Gel / Gel X". */
  category?: string | null;
  /** True when Fresha only named the parent service group (Partner "booked online <Group> with <Tech>"). */
  groupOnly?: boolean;
};

/**
 * Reads the parent service group from Fresha Partner emails:
 * "The following appointment has been booked online <Group> with <Technician> ...".
 */
export function extractFreshaServiceGroup(text: string): string | null {
  const flat = text.replace(/\s+/g, " ");
  const match = flat.match(/booked\s+online\s*[:\-–]?\s*(.{3,160}?)\s+with\s+(?!you\b|us\b)[^\s,.]+/i);
  if (!match) return null;
  const group = match[1].replace(/^[\s"'“”:\-–]+|[\s"'“”:\-–]+$/g, "").trim();
  if (!group || group.length > 120) return null;
  if (/\d{1,2}[:h.]\d{2}|\b\d{1,2}\s*(?:am|pm)\b|\$\s?\d|https?:|@/i.test(group)) return null;
  return group;
}

export type FreshaDetailsDiagnostics = {
  customerNameSource: "label" | "heading" | "sentence" | "subject" | "near_contact" | "none";
  phoneSource: "label" | "near_customer" | "none";
  emailSource: "label" | "near_customer" | "none";
  contactHidden: boolean;
  serviceLines: number;
};

export type FreshaBookingDetails = {
  customer: FreshaCustomer;
  services: FreshaService[];
  /** Client notes / special requests written on the Fresha booking. */
  notes: string | null;
  diagnostics: FreshaDetailsDiagnostics;
};

const NAME_STOP_WORDS = new Set([
  "you", "your", "we", "a", "an", "the", "new", "client", "customer", "guest", "appointment", "booking", "reservation",
  "rendez-vous", "fresha", "team", "staff", "hi", "hello", "bonjour", "salut", "someone", "quelqu'un", "vous", "votre",
  "nouveau", "nouvelle", "un", "une", "le", "la", "online", "walk-in", "details", "détails",
]);

const SERVICE_REJECT = /^(?:services?|prestations?|appointment|booking|rendez-vous|r[ée]servation|date|time|heure|duration|dur[ée]e|staff|with|avec|client|customer|ref(?:erence)?|location|address|adresse|notes?|total|subtotal|sous-total|taxes?|tps|tvq|gst|qst|hst|tip|pourboire|deposit|d[ée]p[ôo]t|balance|solde|paid|pay[ée]|amount|montant|price|prix|view|manage|g[ée]rer)\b/i;
const TOTAL_LINE = /\b(?:total|subtotal|sous-total|tax(?:es)?|taxe|tps|tvq|gst|qst|hst|tip|pourboire|deposit|d[ée]p[ôo]t|balance|solde|amount due|montant d[ûu]|paid|pay[ée]|discount|rabais|remise)\b/i;
const WEEKDAY = /\b(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lun|mar|mer|jeu|ven|sam|dim|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b\.?/i;
const MONTH_WORD = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|janv|janvier|f[ée]vr?|f[ée]vrier|mars|avr|avril|mai|juin|juil|juillet|ao[ûu]t|septembre|octobre|novembre|d[ée]cembre)\b\.?/i;

const TIME_RANGE = /(\d{1,2})[:h.](\d{2})\s*([ap])?\.?\s?m?\.?\s*(?:-|–|—|to|à|a|au)\s*(\d{1,2})[:h.](\d{2})\s*([ap])?\.?\s?m?\.?/i;
const SINGLE_TIME = /\b\d{1,2}[:h]\d{2}\s*(?:[ap]\.?\s?m\.?)?/gi;
// "à 9h" / "lundi 14 h" is a start time, not a 9-hour service; same anchors as the parser's hour-only times.
const HOUR_ONLY_TIME = /(?<=(?:^|[\s,])(?:a|à|@|vers|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)[\s,]+)(?:[01]?\d|2[0-3])\s?h\b(?!\s?\d)/gi;
const DURATION = /\b(\d{1,2})\s*(?:h|hr|hrs|hour|hours|heure|heures)(?![a-z])(?:\s*(?:and\s+|et\s+)?(\d{1,2})\s*(?:m|min|mins|minute|minutes)(?![a-z]))?|\b(\d{1,3})\s*(?:m|min|mins|minute|minutes)(?![a-z])/i;
const PRICE = /(?:(CA\$|C\$|US\$|CAD\s?\$?|\$|€)\s?(\d{1,4}(?:[.,]\d{1,2})?))|(?:(\d{1,4}(?:[.,]\d{1,2})?)\s?(\$|€|CAD|EUR)(?![a-z]))/i;

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b|\+\d[\d\s().-]{7,17}\d/g;
const PHONE_LABEL = /\b(?:phone|tel|t[ée]l[ée]phone|mobile|cell|cellulaire|portable|num[ée]ro)\b/i;
const EMAIL_LABEL = /\b(?:e-?mail|courriel|adresse (?:e-?mail|courriel))\b/i;
const CLIENT_HEADING = /^(?:client|customer|guest|cliente?|client details|customer details|client info(?:rmation)?|d[ée]tails du client|informations? (?:du )?client|coordonn[ée]es du client)\s*:?$/i;
const NAME_LABEL = /^(?:client(?:\s+name)?|customer(?:\s+name)?|guest(?:\s+name)?|cliente?|nom du client|nom|name)\s*[:\-–]\s*(.+)$/i;
const HIDDEN_CONTACT = /(?:contact (?:details?|info(?:rmation)?)|client details|coordonn[ée]es)[^\n]{0,50}\b(?:hidden|masked|private|not (?:shared|available)|masqu[ée]e?s?|cach[ée]e?s?|priv[ée]e?s?|non (?:partag|disponible))/i;

function normalizePhone(value: string) {
  const plus = value.trim().startsWith("+");
  const digits = value.replace(/\D/g, "");
  if (!plus && digits.length === 10) return `+1${digits}`;
  if (!plus && digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (plus && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

function cleanName(value: string) {
  let name = value.replace(/[\s,.;:!?·•|"“”(]+$/u, "").replace(/^[\s,.;:·•|"“”)-]+/u, "").replace(/\s+/g, " ").trim();
  // "Over 3 Weeks (Refill)" keeps its closing parenthesis; only a dangling one is trimmed.
  while (name.endsWith(")") && (name.match(/\)/g)?.length ?? 0) > (name.match(/\(/g)?.length ?? 0)) {
    name = name.slice(0, -1).replace(/[\s,.;:!?·•|"“”(]+$/u, "").trim();
  }
  while (name.startsWith("(") && (name.match(/\(/g)?.length ?? 0) > (name.match(/\)/g)?.length ?? 0)) {
    name = name.slice(1).trim();
  }
  return name;
}

function validCustomerName(value: string, technicians: string[]) {
  const name = cleanName(value);
  if (name.length < 2 || name.length > 60) return null;
  if (!/^\p{L}[\p{L}\p{M}'’.\- ]*$/u.test(name)) return null;
  const words = name.split(" ");
  if (words.length > 5) return null;
  if (words.every((word) => NAME_STOP_WORDS.has(word.toLowerCase()))) return null;
  if (NAME_STOP_WORDS.has(words[0].toLowerCase()) && words.length === 1) return null;
  const lowered = name.toLowerCase();
  if (technicians.some((technician) => technician.toLowerCase() === lowered)) return null;
  if (/\b(?:appointment|booking|rendez-vous|r[ée]servation|fresha|salon|spa)\b/i.test(name)) return null;
  return name;
}

function toMinutes(hour: number, minute: number, meridiem: string | undefined) {
  let value = hour;
  if (meridiem) {
    const lower = meridiem.toLowerCase();
    if (lower === "p" && value !== 12) value += 12;
    if (lower === "a" && value === 12) value = 0;
  }
  return value * 60 + minute;
}

function lineDuration(line: string) {
  const range = TIME_RANGE.exec(line);
  if (range) {
    const start = toMinutes(Number(range[1]), Number(range[2]), range[3]);
    let end = toMinutes(Number(range[4]), Number(range[5]), range[6] ?? range[3]);
    if (end <= start) end += 24 * 60;
    const elapsed = end - start;
    if (elapsed >= 5 && elapsed <= 12 * 60) return elapsed;
  }
  const withoutTimes = line.replace(TIME_RANGE, " ").replace(SINGLE_TIME, " ").replace(HOUR_ONLY_TIME, " ");
  const duration = DURATION.exec(withoutTimes);
  if (!duration) return null;
  const minutes = duration[3] ? Number(duration[3]) : Number(duration[1]) * 60 + Number(duration[2] ?? 0);
  return minutes >= 5 && minutes <= 12 * 60 ? minutes : null;
}

function linePrice(line: string): { priceCents: number; currency: string } | null {
  const match = PRICE.exec(line);
  if (!match) return null;
  const symbol = (match[1] ?? match[4] ?? "").toUpperCase();
  const amount = Number((match[2] ?? match[3]).replace(",", "."));
  if (!Number.isFinite(amount) || amount < 0 || amount > 5000) return null;
  return { priceCents: Math.round(amount * 100), currency: symbol.includes("€") || symbol === "EUR" ? "EUR" : symbol.startsWith("US") ? "USD" : "CAD" };
}

function serviceNameFrom(line: string, technicians: string[]) {
  let value = line
    .replace(TIME_RANGE, " ")
    .replace(SINGLE_TIME, " ")
    .replace(HOUR_ONLY_TIME, " ")
    .replace(new RegExp(DURATION.source, "gi"), " ")
    .replace(new RegExp(PRICE.source, "gi"), " ")
    .replace(/\b(?:with|avec|by|par)\s+[\p{L}\d ]{1,30}$/iu, " ")
    .replace(/\b(?:from|à partir de|starting at|dès)\s*$/i, " ");
  for (const technician of technicians) {
    value = value.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${technician.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}])`, "giu"), "$1 ");
  }
  const clean = (part: string) =>
    cleanName(part.replace(/[·|]+/g, " ").replace(/\(\s*\)/g, " ").replace(/\s+[-–—,]\s*(?=[-–—,]|$)/g, " ").replace(/\s+/g, " "));
  // Real Fresha emails write "<Category> • <Service>"; the part after the bullet is the menu service.
  const parts = value.split(/\s*•\s*/).map(clean).filter((part) => (part.match(/\p{L}/gu)?.length ?? 0) >= 3);
  if (parts.length >= 2) return { name: parts.at(-1)!, category: parts.slice(0, -1).join(" • ") };
  return { name: clean(value.replace(/•+/g, " ")), category: null };
}

function validServiceName(value: string) {
  if (value.length < 2 || value.length > 80) return false;
  if ((value.match(/\p{L}/gu)?.length ?? 0) < 3) return false;
  if (SERVICE_REJECT.test(value)) return false;
  if (WEEKDAY.test(value) && /\d/.test(value)) return false;
  if (MONTH_WORD.test(value) && /\d/.test(value)) return false;
  if (/\b20\d{2}\b/.test(value) || /@/.test(value)) return false;
  return true;
}

const DASH_ONLY = /^[-–—]$/;
// Fresha's variant line: "<duration> - <service>", e.g. "1 hour - New set /Shellac" or "45 mins - Overlay / Shellac".
const VARIANT_LINE = new RegExp(`^(?<prefix>.*?)\\s*(?<duration>${DURATION.source})\\s*[-–—]\\s+(?<service>.+)$`, "i");

function durationOnly(line: string) {
  return lineDuration(line) !== null && !linePrice(line) && line.replace(new RegExp(DURATION.source, "gi"), "").replace(/[-–—\s]/g, "") === "";
}

/** Gmail forwards often split "1 hour - Service" into "1 hour" / "-" / "Service"; put them back on one line. */
function mergeSplitVariantLines(lines: string[]) {
  const merged: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (durationOnly(line)) {
      let next = index + 1;
      if (DASH_ONLY.test(lines[next] ?? "")) next += 1;
      const name = lines[next];
      if (name && lineDuration(name) === null && !TOTAL_LINE.test(name) && (name.match(/\p{L}/gu)?.length ?? 0) >= 3) {
        merged.push(`${line.replace(/[-–—\s]+$/, "")} - ${name}`);
        index = next;
        continue;
      }
    }
    merged.push(line);
  }
  return merged;
}

function plausibleCategory(line: string | undefined, technicians: string[], customerName: string | null) {
  if (!line || lineDuration(line) !== null || linePrice(line) || TOTAL_LINE.test(line)) return null;
  const value = serviceNameFrom(line, technicians);
  const category = cleanName([value.category, value.name].filter(Boolean).join(" • "));
  if (!validServiceName(category) || /@|\d{3}[\s.-]?\d{4}/.test(category)) return null;
  if (customerName && category.toLowerCase() === customerName.toLowerCase()) return null;
  // Menu categories carry separators ("Nail Enhancement : Acrylic / Builder Gel") or are short ("Manicure").
  return /[:/&]/.test(category) || category.split(" ").length <= 4 ? category : null;
}

function extractServices(rawLines: string[], technicians: string[], customerName: string | null = null) {
  const lines = mergeSplitVariantLines(rawLines);
  const services: FreshaService[] = [];
  let serviceLines = 0;
  let previousHadTokens = false;
  for (let index = 0; index < lines.length && services.length < 10; index += 1) {
    const line = lines[index];
    const variant = TOTAL_LINE.test(line) ? null : VARIANT_LINE.exec(line)?.groups;
    if (variant) {
      const durationMinutes = lineDuration(variant.duration);
      const price = linePrice(variant.service);
      const { name } = serviceNameFrom(variant.service, technicians);
      if (durationMinutes !== null && validServiceName(name)) {
        serviceLines += 1;
        const category = plausibleCategory(variant.prefix.trim() || lines[index - 1], technicians, customerName);
        services.push({ name, durationMinutes, priceCents: price?.priceCents ?? null, currency: price?.currency ?? null, category });
        previousHadTokens = true;
        continue;
      }
    }
    const durationMinutes = lineDuration(line);
    const price = linePrice(line);
    if (durationMinutes === null && price === null) {
      previousHadTokens = false;
      continue;
    }
    if (TOTAL_LINE.test(line)) {
      previousHadTokens = false;
      continue;
    }
    serviceLines += 1;
    let { name, category } = serviceNameFrom(line, technicians);
    if (!validServiceName(name)) [name, category] = ["", null];
    if (!name) {
      const last = services.at(-1);
      // A price or duration on its own line belongs to the service right above it.
      if (previousHadTokens && last) {
        last.durationMinutes ??= durationMinutes;
        if (last.priceCents === null && price) [last.priceCents, last.currency] = [price.priceCents, price.currency];
        previousHadTokens = true;
        continue;
      }
      const above = lines[index - 1];
      if (above && lineDuration(above) === null && !linePrice(above)) {
        const candidate = serviceNameFrom(above, technicians);
        if (validServiceName(candidate.name)) ({ name, category } = candidate);
      }
    }
    if (!name) {
      previousHadTokens = false;
      continue;
    }
    const last = services.at(-1);
    if (last && last.name.toLowerCase() === name.toLowerCase()) {
      last.durationMinutes ??= durationMinutes;
      if (last.priceCents === null && price) [last.priceCents, last.currency] = [price.priceCents, price.currency];
    } else {
      services.push({ name, durationMinutes, priceCents: price?.priceCents ?? null, currency: price?.currency ?? null, category });
    }
    previousHadTokens = true;
  }
  return { services, serviceLines };
}

function extractCustomerName(lines: string[], subject: string, technicians: string[], isClientContact: (line: string) => boolean) {
  for (let index = 0; index < lines.length; index += 1) {
    const labelled = NAME_LABEL.exec(lines[index]);
    if (labelled) {
      const name = validCustomerName(labelled[1], technicians);
      if (name) return { name, index, source: "label" as const };
    }
  }
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!CLIENT_HEADING.test(lines[index])) continue;
    const name = validCustomerName(lines[index + 1], technicians);
    if (name) return { name, index: index + 1, source: "heading" as const };
  }
  const sentence = /^(.{2,60}?)\s+(?:has\s+|just\s+)?(?:booked|made a (?:new )?(?:booking|appointment)|rescheduled|cancel(?:l)?ed|a (?:r[ée]serv[ée]|annul[ée]|modifi[ée]|reprogramm[ée]|d[ée]plac[ée]))\b/i;
  const intro = /\b(?:new (?:booking|appointment) (?:from|for|by)|booking (?:from|for)|appointment (?:from|for)|nouvelle r[ée]servation (?:de|pour)|nouveau rendez-vous (?:de|pour|avec)|rendez-vous (?:de|pour))\s+(.{2,60}?)(?=\s+(?:with|avec|on|le|at|à|for|pour)\b|[,.!:|]|$)/i;
  for (const [index, line] of lines.slice(0, 40).entries()) {
    const match = sentence.exec(line) ?? intro.exec(line);
    const name = match ? validCustomerName(match[1], technicians) : null;
    if (name) return { name, index, source: "sentence" as const };
  }
  const subjectLabel = /^(?:new (?:booking|appointment)|booking (?:confirmed|rescheduled|updated|cancel(?:l)?ed)|appointment (?:confirmed|rescheduled|updated|cancel(?:l)?ed)|nouvelle r[ée]servation|nouveau rendez-vous|r[ée]servation (?:confirm[ée]e|modifi[ée]e|annul[ée]e)|rendez-vous (?:confirm[ée]|modifi[ée]|annul[ée]))\s*[:\-–—]\s*(.{2,60}?)(?=\s+(?:with|avec|on|le|at|à|for|pour)\b|[,.!|]|$)/i;
  const fromSubject = subjectLabel.exec(subject) ?? intro.exec(subject) ?? sentence.exec(subject);
  const subjectName = fromSubject ? validCustomerName(fromSubject[1], technicians) : null;
  if (subjectName) return { name: subjectName, index: lines.findIndex((line) => cleanName(line).toLowerCase() === subjectName.toLowerCase()), source: "subject" as const };
  // Fresha's client card lists the name directly above the client's phone/email.
  for (let index = 1; index < lines.length; index += 1) {
    if (!isClientContact(lines[index])) continue;
    let above = index - 1;
    while (above > 0 && isClientContact(lines[above])) above -= 1;
    const name = validCustomerName(lines[above], technicians);
    if (name) return { name, index: above, source: "near_contact" as const };
  }
  return { name: null, index: -1, source: "none" as const };
}

const NOTES_LABEL = /^(?:client\s+|customer\s+|booking\s+|appointment\s+)?(?:notes?|special\s+requests?|requests?|comments?|commentaires?|remarques?|demandes?\s+sp[ée]ciales?|note\s+du\s+client|notes?\s+(?:du|de\s+la)\s+(?:client|r[ée]servation|rendez-vous))\s*(?:[:\-–]\s*(.*)|$)/i;
const NOTES_STOP = /^(?:services?|prestations?|appointment|booking|rendez-vous|r[ée]servation|date|time|heure|staff|with|avec|client|customer|ref(?:erence)?|location|address|adresse|total|subtotal|price|prix|view|manage|g[ée]rer|cancel|annuler|reschedule|thanks|thank you|merci|fresha)\b/i;
const EMPTY_NOTE = /^(?:none|no notes?|n\/a|na|-+|aucune?|pas de notes?|sans notes?)\.?$/i;

/** Reads "Notes: ..." / "Special requests" (inline or on the following lines) from a Fresha booking email. */
function extractBookingNotes(lines: string[]) {
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(NOTES_LABEL);
    if (!match) continue;
    const parts: string[] = [];
    if (match[1]?.trim()) parts.push(match[1].trim());
    else {
      for (let next = index + 1; next < lines.length && parts.length < 3; next += 1) {
        const line = lines[next];
        if (NOTES_STOP.test(line) || NOTES_LABEL.test(line) || /:\s*\S/.test(line) && /^[A-Za-zÀ-ÿ ]{2,25}:/.test(line)) break;
        parts.push(line);
      }
    }
    const note = parts.join(" ").replace(/\s+/g, " ").replace(/^["“]|["”]$/g, "").trim();
    if (note && !EMPTY_NOTE.test(note)) return note.slice(0, 200);
  }
  return null;
}

export function extractFreshaBookingDetails(
  text: string,
  options: { subject?: string; technicians: string[]; excludedEmails?: string[]; excludedPhones?: string[] },
): FreshaBookingDetails {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const subject = (options.subject ?? "").replace(/^\s*(?:(?:fwd?|tr|re|transfert)\s*:\s*)+/i, "");
  const technicians = options.technicians;
  const excludedEmails = new Set((options.excludedEmails ?? []).map((email) => email.toLowerCase()));
  const excludedPhones = new Set((options.excludedPhones ?? []).map(normalizePhone).filter(Boolean) as string[]);
  const isSystemEmail = (value: string) => {
    const domain = value.split("@")[1] ?? "";
    return excludedEmails.has(value) || /(?:^|\.)fresha\.(?:com|co|ca)$/.test(domain) || /^(?:no-?reply|notifications?|support|bookings?|hello|info)@/.test(value);
  };
  // A bare contact line (no "salon"/"business" label) that isn't the salon's own number or a system address.
  const isClientContact = (line: string) => {
    if (/\b(?:salon|spa|business|entreprise|location|adresse|address)\b/i.test(line)) return false;
    const emails = [...line.matchAll(EMAIL)].map((match) => match[0].toLowerCase()).filter((value) => !isSystemEmail(value));
    const phones = [...line.replace(EMAIL, " ").matchAll(PHONE)].map((match) => normalizePhone(match[0])).filter((value): value is string => Boolean(value) && !excludedPhones.has(value!));
    return emails.length > 0 || phones.length > 0;
  };
  const nameResult = extractCustomerName(lines, subject, technicians, isClientContact);
  const nearStart = nameResult.index >= 0 ? nameResult.index : lines.findIndex((line) => CLIENT_HEADING.test(line));
  const near = (index: number) => nearStart >= 0 && index >= nearStart && index <= nearStart + 6;
  let masked = false;

  let email: string | null = null;
  let emailSource: FreshaDetailsDiagnostics["emailSource"] = "none";
  let phone: string | null = null;
  let phoneSource: FreshaDetailsDiagnostics["phoneSource"] = "none";

  lines.forEach((line, index) => {
    const labelledEmail = EMAIL_LABEL.test(line);
    const labelledPhone = PHONE_LABEL.test(line);
    if (/[A-Z0-9]\*+[A-Z0-9*]*@|\*{2,}\d{2,}|\d{2,}\*{2,}/i.test(line) && (labelledEmail || labelledPhone || near(index))) masked = true;
    for (const match of line.matchAll(EMAIL)) {
      const value = match[0].toLowerCase();
      if (isSystemEmail(value)) continue;
      const source = labelledEmail ? "label" : near(index) ? "near_customer" : null;
      if (!source || (emailSource === "label" && source !== "label")) continue;
      if (!email || (source === "label" && emailSource !== "label")) [email, emailSource] = [value, source];
    }
    for (const match of line.replace(EMAIL, " ").matchAll(PHONE)) {
      const value = normalizePhone(match[0]);
      if (!value || excludedPhones.has(value)) continue;
      const source = labelledPhone ? "label" : near(index) ? "near_customer" : null;
      if (!source || (phoneSource === "label" && source !== "label")) continue;
      if (!phone || (source === "label" && phoneSource !== "label")) [phone, phoneSource] = [value, source];
    }
  });

  const hidden = HIDDEN_CONTACT.test(text) || (masked && !email && !phone);
  const { services, serviceLines } = extractServices(lines, technicians, nameResult.name);
  return {
    customer: { name: nameResult.name, phone, email, hidden },
    services,
    notes: extractBookingNotes(lines),
    diagnostics: {
      customerNameSource: nameResult.source,
      phoneSource,
      emailSource,
      contactHidden: hidden,
      serviceLines,
    },
  };
}

/** For logs: keeps enough to recognise the value without exposing it. */
export function maskContact(value: string | null) {
  if (!value) return null;
  if (value.includes("@")) {
    const [user, domain] = value.split("@");
    return `${user.slice(0, 1)}***@${domain}`;
  }
  return `***${value.slice(-4)}`;
}

export function maskName(value: string | null) {
  if (!value) return null;
  return value.split(" ").map((part) => `${part.slice(0, 1)}${"*".repeat(Math.max(1, Math.min(4, part.length - 1)))}`).join(" ");
}
