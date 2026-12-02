"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import useSWR from "swr";
import { useSquareSync } from "@/hooks/use-square-sync";
import { allServices, selectedServiceDuration, selectedServicePrice, serviceDisplayName, serviceDisplayNameWithAddOn, type ServiceAddOnKey } from "@/data/serviceTree";
import { MAX_BILL_GUESTS } from "@/data/billing";
import { ServiceTree } from "@/components/booking/service-tree";
import { translations } from "@/components/booking/copy";
import { getClosingTimeForDate } from "@/data/staffSchedule";
import { BackupBill } from "@/components/booking/backup-bill";
import type { SquarePaymentSummary } from "@/data/squarePayment";
import { AppointmentDrawer, type AppointmentStatus } from "./appointment-drawer";
import "./availability-panel.css";

function datePartsForTime(iso: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: parts.hour ?? "10", minute: parts.minute ?? "00" };
}

function subscribeToSquareOrders(callback: () => void) {
  window.addEventListener("tui-square-order-change", callback);
  return () => window.removeEventListener("tui-square-order-change", callback);
}

function readSquareOrder(bookingId: string) {
  return window.sessionStorage.getItem(`tui-square-order:${bookingId}`) ?? "";
}

export type MergeAppointment = {
  id: string;
  customerName: string;
  phone: string;
  startAt: string;
  technicians: string[];
  serviceIds: string[][];
  addOns: Record<string, ServiceAddOnKey>[];
  guestNames: string[];
  durationMinutes: number;
  subtotal: number;
  highlightReason?: string;
};

export type MergeBillPayload = {
  serviceIds: string[][];
  addOns: Record<string, ServiceAddOnKey>[];
  priceOverrides: Record<string, number>[];
  manualDiscountCents: number;
  technicians: string[];
  guestNames: string[];
  customerName: string;
};

type ServiceEditorProps = {
  initialServiceIds: string[][];
  initialAddOns: Record<string, ServiceAddOnKey>[];
  guestNames: string[];
  customerName: string;
  customerPhone: string;
  startAt: string;
  technician: string;
  initialTechnicians?: string[];
  squareServiceReference?: string[];
  onBillSelectionChange?: (serviceIds: string[][], addOns: Record<string, ServiceAddOnKey>[]) => void | Promise<void>;
  status: AppointmentStatus;
  busy?: boolean;
  checkedOut?: boolean;
  squarePayment?: SquarePaymentSummary | null;
  onSyncFromSquare?: () => Promise<void>;
  paymentAction?: React.ReactNode;
  onMarkCheckedOut?: () => void | Promise<void>;
  walkIn: boolean;
  onCancel: () => void;
  onTechnicianChange: (value: string) => void;
  onStatusChange: (value: AppointmentStatus) => void;
  onSave: (value: { serviceIds: string[][]; addOns: Record<string, ServiceAddOnKey>[]; customerName: string; customerPhone: string }) => void | Promise<void>;
  onBookingCreated?: () => Promise<void>;
  bookingId: string;
  staffNames?: string[];
  mergeCandidates?: MergeAppointment[];
  mergedAppointments?: MergeAppointment[];
  mergedInto?: string;
  onMergeAppointments?: (secondaryBookingIds: string[], bill: MergeBillPayload) => Promise<string | void>;
  onUnmergeAppointment?: (secondaryBookingId: string, bill: MergeBillPayload) => Promise<string | void>;
  onUnmergeAll?: () => Promise<string | void>;
  squareSyncResult?: string;
};

async function fetchSlotAvailability([url, date, partySize, durationMinutes]: readonly [string, string, number, number]): Promise<Record<string, string[]>> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date, partySize, durationMinutes }) });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error || "Could not load Square availability.");
  return result?.slots ?? {};
}

function upcomingDates(count: number) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const [year, month, day] = today.split("-").map(Number);
  return Array.from({ length: count }, (_, offset) => {
    const date = new Date(Date.UTC(year, month - 1, day + offset, 12));
    return {
      value: date.toISOString().slice(0, 10),
      weekday: offset === 0 ? "Today" : new Intl.DateTimeFormat("en-CA", { weekday: "short", timeZone: "UTC" }).format(date),
      label: new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric", timeZone: "UTC" }).format(date),
    };
  });
}

function formatSlot(time: string) {
  const [hour, minute] = time.split(":").map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

export function ServiceEditor({ initialServiceIds, initialAddOns, guestNames, customerName, customerPhone, startAt, technician, initialTechnicians = [], squareServiceReference = [], onBillSelectionChange, status, busy, checkedOut, squarePayment, onSyncFromSquare, paymentAction, onMarkCheckedOut, walkIn, onCancel, onTechnicianChange, onStatusChange, onSave, onBookingCreated, bookingId, staffNames = ["Jenny", "Melika", "Nana", "Option 1", "Option 2"], mergeCandidates = [], mergedAppointments = [], mergedInto, onMergeAppointments, onUnmergeAppointment, onUnmergeAll, squareSyncResult }: ServiceEditorProps) {
  const guestCount = Math.max(1, initialServiceIds.length);
  const [activeGuest, setActiveGuest] = useState(0);
  const [serviceIds, setServiceIds] = useState(() => Array.from({ length: guestCount }, (_, index) => initialServiceIds[index] ?? []));
  const [addOns, setAddOns] = useState(() => Array.from({ length: guestCount }, (_, index) => initialAddOns[index] ?? {}));
  const [name, setName] = useState(customerName);
  const [phone, setPhone] = useState(customerPhone);
  const [validation, setValidation] = useState("");
  const [mode, setMode] = useState<"walkin" | "appointment">("walkin");
  const [partySize, setPartySize] = useState(guestCount);
  const [notes, setNotes] = useState("");
  const [bookingDate, setBookingDate] = useState(datePartsForTime(startAt).date);
  const [bookingTime, setBookingTime] = useState(`${datePartsForTime(startAt).hour}:${datePartsForTime(startAt).minute}`);
  const closingTime = getClosingTimeForDate(bookingDate);
  const [closingHour, closingMinute] = closingTime.split(":").map(Number);
  const closingMinutes = closingHour * 60 + closingMinute;
  const lastStartTime = `${String(Math.floor((closingMinutes - 30) / 60)).padStart(2, "0")}:${String((closingMinutes - 30) % 60).padStart(2, "0")}`;
  const [technicians, setTechnicians] = useState<string[]>(() => Array.from({ length: 3 }, (_, index) => initialTechnicians[index] ?? (index === 0 ? technician || staffNames[0] || "Jenny" : staffNames.filter((name) => name !== technician)[index - 1] ?? staffNames[0] ?? "Jenny")));
  const [submitting, setSubmitting] = useState(false);
  const selectionSyncQueue = useRef<Promise<void>>(Promise.resolve());
  const [selectionSyncStatus, setSelectionSyncStatus] = useState<"idle" | "syncing" | "saved" | "error">("idle");
  const [mergeSelectorOpen, setMergeSelectorOpen] = useState(false);
  const [selectedMergeIds, setSelectedMergeIds] = useState<string[]>([]);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState("");
  const [mergeSuccess, setMergeSuccess] = useState("");
  const mergeSelectorRef = useRef<HTMLElement>(null);
  const squareOrderId = useSyncExternalStore(subscribeToSquareOrders, () => readSquareOrder(bookingId), () => "");
  const [manualDiscountType, setManualDiscountType] = useState<"FIXED_AMOUNT" | "PERCENTAGE">("FIXED_AMOUNT");
  const [manualDiscountValue, setManualDiscountValue] = useState("");
  const [priceInputs, setPriceInputs] = useState<Record<string, string>[]>(() => Array.from({ length: guestCount }, () => ({})));
  const priceOverrideCents: Record<string, number>[] = serviceIds.map((ids, guestIndex) => {
    const overrides: Record<string, number> = {};
    for (const id of ids) {
      const raw = priceInputs[guestIndex]?.[id];
      if (raw === undefined || raw.trim() === "") continue;
      const dollars = Number(raw);
      if (Number.isFinite(dollars) && dollars >= 0 && dollars <= 99999) overrides[id] = Math.round(dollars * 100);
    }
    return overrides;
  });
  function linePrice(guestIndex: number, id: string) {
    const override = priceOverrideCents[guestIndex]?.[id];
    if (override !== undefined) return override / 100;
    const service = allServices.find((item) => item.id === id);
    return service ? selectedServicePrice(service, addOns[guestIndex]?.[id]) : 0;
  }
  function changeLinePrice(id: string, value: string) {
    setPriceInputs((current) => Array.from({ length: Math.max(current.length, serviceIds.length) }, (_, index) => index === activeGuest ? { ...(current[index] ?? {}), [id]: value } : current[index] ?? {}));
  }
  function pruneLinePrices(nextServiceIds: string[][]) {
    setPriceInputs((current) => nextServiceIds.map((ids, index) => Object.fromEntries(Object.entries(current[index] ?? {}).filter(([id]) => ids.includes(id)))));
  }
  const activeIds = serviceIds[activeGuest] ?? [];
  const activeAddOns = addOns[activeGuest] ?? {};
  const activeDuration = activeIds.reduce((total, id) => {
    const service = allServices.find((item) => item.id === id);
    return total + (service ? selectedServiceDuration(service, activeAddOns[id]) : 0);
  }, 0);
  const subtotal = Math.round(serviceIds.reduce((sum, ids, guestIndex) => sum + ids.reduce((guestTotal, id) => guestTotal + linePrice(guestIndex, id), 0), 0) * 100) / 100;
  const manualDiscountNumber = Number(manualDiscountValue);
  const manualDiscountAmount = manualDiscountValue && Number.isFinite(manualDiscountNumber) && manualDiscountNumber > 0
    ? Math.min(Math.max(0, subtotal), manualDiscountType === "PERCENTAGE" ? subtotal * manualDiscountNumber / 100 : manualDiscountNumber)
    : 0;
  const taxableSubtotal = Math.round(Math.max(0, subtotal - manualDiscountAmount) * 100) / 100;
  const tps = Math.round(taxableSubtotal * 0.05 * 100) / 100;
  const tvq = Math.round(taxableSubtotal * 0.09975 * 100) / 100;
  const estimatedTotal = Math.round((taxableSubtotal + tps + tvq) * 100) / 100;
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(startAt)).map((part) => [part.type, part.value]));
  const billDate = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const billTime = `${dateParts.hour}:${dateParts.minute}`;
  const requestedDuration = Math.max(0, ...serviceIds.slice(0, partySize).map((ids, index) => ids.reduce((total, id) => {
    const service = allServices.find((item) => item.id === id);
    return total + (service ? selectedServiceDuration(service, addOns[index]?.[id]) : 0);
  }, 0)));
  const findingAppointment = walkIn && mode === "appointment";
  const availabilityKey = findingAppointment && bookingDate && requestedDuration > 0 ? ["/api/bookings/availability", bookingDate, partySize, requestedDuration] as const : null;
  const availability = useSWR(availabilityKey, fetchSlotAvailability, { refreshInterval: 30_000, revalidateOnFocus: true, keepPreviousData: false });
  useSquareSync(() => void availability.mutate());
  const availableSlots = availability.data ?? {};
  const availableTimes = Object.keys(availableSlots).sort();
  const quickDates = upcomingDates(7);
  useEffect(() => {
    if (mergeSelectorOpen) mergeSelectorRef.current?.scrollIntoView({ block: "start", behavior: "auto" });
  }, [mergeSelectorOpen]);
  const mergeGroupGuestCount = serviceIds.length;
  const selectedMergeGuests = mergeCandidates.filter((candidate) => selectedMergeIds.includes(candidate.id)).reduce((sum, candidate) => sum + candidate.serviceIds.length, 0);
  const mergeAction = !walkIn && !checkedOut && !mergedInto && (mergeCandidates.length > 0 || mergedAppointments.length > 0)
    ? <button className="admin-secondary-button merge-bill-trigger" type="button" aria-expanded={mergeSelectorOpen} onClick={() => { setMergeSelectorOpen((open) => !open); setMergeError(""); }}>Merge Bill / Gộp bill</button>
    : null;

  function formatMergeTime(value: string) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "numeric", minute: "2-digit" }).format(new Date(value));
  }

  function candidateServices(candidate: MergeAppointment) {
    return candidate.serviceIds.flatMap((ids, guestIndex) => ids.map((id) => {
      const service = allServices.find((item) => item.id === id);
      return service ? serviceDisplayNameWithAddOn(service, "en", candidate.addOns[guestIndex]?.[id]) : id;
    })).join(" · ") || "Unmapped service";
  }

  function mergeBillPayload(nextServiceIds: string[][], nextAddOns: Record<string, ServiceAddOnKey>[], nextTechnicians: string[], nextGuestNames: string[], nextPriceOverrides: Record<string, number>[]): MergeBillPayload {
    return {
      serviceIds: nextServiceIds,
      addOns: nextAddOns,
      priceOverrides: nextPriceOverrides,
      manualDiscountCents: Math.round(manualDiscountAmount * 100),
      technicians: nextTechnicians,
      guestNames: nextGuestNames,
      customerName: customerName.trim() || name.trim(),
    };
  }

  async function mergeSelectedAppointments() {
    if (!onMergeAppointments || selectedMergeIds.length === 0 || mergeGroupGuestCount + selectedMergeGuests > MAX_BILL_GUESTS || mergeBusy) return;
    const selectedCandidates = mergeCandidates.filter((candidate) => selectedMergeIds.includes(candidate.id));
    const nextServiceIds = [...serviceIds, ...selectedCandidates.flatMap((candidate) => candidate.serviceIds)];
    const nextAddOns = [...addOns, ...selectedCandidates.flatMap((candidate) => candidate.addOns)];
    const nextPriceOverrides = [...priceOverrideCents, ...selectedCandidates.flatMap((candidate) => candidate.serviceIds.map(() => ({})))];
    const nextTechnicians = [
      ...technicians.slice(0, serviceIds.length),
      ...selectedCandidates.flatMap((candidate) => candidate.serviceIds.map((_, index) => candidate.technicians[index] ?? candidate.technicians[0] ?? "Unassigned")),
    ];
    const nextGuestNames = [
      ...Array.from({ length: serviceIds.length }, (_, index) => guestNames[index] ?? `Guest ${index + 1}`),
      ...selectedCandidates.flatMap((candidate) => candidate.guestNames.length ? candidate.guestNames : [candidate.customerName || "Guest"]),
    ];
    setMergeBusy(true);
    setMergeError("");
    try {
      const squareOrderId = await onMergeAppointments(selectedMergeIds, mergeBillPayload(nextServiceIds, nextAddOns, nextTechnicians, nextGuestNames, nextPriceOverrides));
      setMergeSuccess(squareOrderId ? `Synced to Square · Order ${squareOrderId}` : "Bill updated.");
      setSelectedMergeIds([]);
      setMergeSelectorOpen(false);
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : "Could not merge these appointments.");
    } finally {
      setMergeBusy(false);
    }
  }

  async function unmergeAppointment(secondaryBookingId: string) {
    if (!onUnmergeAppointment || mergeBusy || checkedOut) return;
    const primaryGuestCount = Math.max(1, serviceIds.length - mergedAppointments.reduce((sum, appointment) => sum + appointment.serviceIds.length, 0));
    let guestOffset = primaryGuestCount;
    const removedGuestIndices = new Set<number>();
    for (const appointment of mergedAppointments) {
      if (appointment.id === secondaryBookingId) {
        for (let index = 0; index < appointment.serviceIds.length; index += 1) removedGuestIndices.add(guestOffset + index);
      }
      guestOffset += appointment.serviceIds.length;
    }
    const keptIndices = serviceIds.map((_, index) => index).filter((index) => !removedGuestIndices.has(index));
    const nextGuestNames = keptIndices.map((index) => guestNames[index] ?? `Guest ${index + 1}`);
    const nextTechnicians = keptIndices.map((index) => technicians[index] ?? initialTechnicians[index] ?? "Unassigned");
    const nextPriceOverrides = keptIndices.map((index) => priceOverrideCents[index] ?? {});
    setMergeBusy(true);
    setMergeError("");
    try {
      const squareOrderId = await onUnmergeAppointment(secondaryBookingId, mergeBillPayload(
        keptIndices.map((index) => serviceIds[index]),
        keptIndices.map((index) => addOns[index] ?? {}),
        nextTechnicians,
        nextGuestNames,
        nextPriceOverrides,
      ));
      setMergeSuccess(squareOrderId ? `Updated Square order · ${squareOrderId}` : "Appointment unmerged.");
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : "Could not unmerge this appointment.");
    } finally {
      setMergeBusy(false);
    }
  }

  async function unmergeBill() {
    if (!onUnmergeAll || mergeBusy || checkedOut || mergedAppointments.length === 0) return;
    setMergeBusy(true);
    setMergeError("");
    try {
      const squareOrderId = await onUnmergeAll();
      setMergeSuccess(squareOrderId ? `Updated Square order · ${squareOrderId}` : "Bill unmerged.");
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : "Could not unmerge this bill.");
    } finally {
      setMergeBusy(false);
    }
  }

  function chooseSlot(time: string) {
    const free = availableSlots[time] ?? [];
    setBookingTime(time);
    setValidation("");
    setTechnicians((current) => {
      const kept = current.slice(0, partySize).filter((name, index, list) => free.includes(name) && list.indexOf(name) === index);
      const extra = free.filter((name) => !kept.includes(name));
      const assigned = current.slice(0, partySize).map((name) => kept.includes(name) ? name : extra.shift() ?? name);
      return [...assigned, ...current.slice(partySize)];
    });
  }

  function queueSelectionSync(nextServiceIds: string[][], nextAddOns: Record<string, ServiceAddOnKey>[]) {
    if (!onBillSelectionChange || squareOrderId || mergedAppointments.length > 0 || Boolean(mergedInto) || nextServiceIds.some((ids) => ids.length === 0)) return;
    setSelectionSyncStatus("syncing");
    selectionSyncQueue.current = selectionSyncQueue.current
      .catch(() => undefined)
      .then(() => onBillSelectionChange(nextServiceIds, nextAddOns))
      .then(() => setSelectionSyncStatus("saved"))
      .catch((error: unknown) => {
        setSelectionSyncStatus("error");
        setValidation(error instanceof Error ? error.message : "Could not sync services to Square.");
      });
  }

  function toggleService(id: string) {
    const removing = activeIds.includes(id);
    const nextServiceIds = serviceIds.map((ids, index) => index !== activeGuest
      ? ids
      : removing ? ids.filter((serviceId) => serviceId !== id) : [...ids, id]);
    const nextAddOns = removing
      ? addOns.map((items, index) => {
        if (index !== activeGuest) return items;
        const next = { ...items };
        delete next[id];
        return next;
      })
      : addOns;
    setServiceIds(nextServiceIds);
    setAddOns(nextAddOns);
    if (removing) pruneLinePrices(nextServiceIds);
    queueSelectionSync(nextServiceIds, nextAddOns);
    setValidation("");
  }

  function changeAddOn(serviceId: string, value: ServiceAddOnKey | "") {
    const nextAddOns = addOns.map((items, index) => {
      if (index !== activeGuest) return items;
      const next = { ...items };
      if (value) next[serviceId] = value;
      else delete next[serviceId];
      return next;
    });
    setAddOns(nextAddOns);
    queueSelectionSync(serviceIds, nextAddOns);
  }

  function toggleAddOn(serviceId: string) {
    const service = allServices.find((item) => item.id === serviceId);
    const currentKey = activeAddOns[serviceId];
    changeAddOn(serviceId, service?.addOn?.key === currentKey ? "" : service?.addOn?.key ?? "");
  }

  async function createSquareAppointment() {
    if (!name.trim() || !phone.trim()) { setValidation("Enter the client name and phone number."); return; }
    const selected = serviceIds.slice(0, partySize);
    if (selected.length !== partySize || selected.some((ids) => ids.length === 0)) { setValidation("Choose at least one service for each guest."); return; }
    const assigned = technicians.slice(0, partySize);
    if (new Set(assigned).size !== partySize) { setValidation("Choose a different technician for each guest."); return; }
    if (!bookingDate || !bookingTime) { setValidation("Choose an appointment date and start time."); return; }
    const [startHour, startMinute] = bookingTime.split(":").map(Number);
    const longestGuestDuration = Math.max(...selected.map((ids, index) => ids.reduce((total, id) => {
      const service = allServices.find((item) => item.id === id);
      return total + (service ? selectedServiceDuration(service, addOns[index]?.[id]) : 0);
    }, 0)));
    const startMinutes = startHour * 60 + startMinute;
    if (startMinutes < 8 * 60 || startMinutes >= closingMinutes || startMinutes + longestGuestDuration > closingMinutes) {
      setValidation("Appointments must start between 8:00 AM and the daily closing time, and finish by closing.");
      return;
    }
    setSubmitting(true); setValidation("");
    try {
      const localAsUtc = Date.parse(`${bookingDate}T${bookingTime}:00Z`);
      const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(localAsUtc)).map((part) => [part.type, part.value]));
      const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
      const startAt = new Date(localAsUtc - (represented - localAsUtc)).toISOString();
      const names = name.trim().split(/\\s+/);
      const response = await fetch("/api/bookings/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: crypto.randomUUID(), startAt, client: { firstName: names[0], lastName: names.slice(1).join(" ") || "Guest", countryCode: "+1", phone: phone.trim(), notes: notes.trim() }, guests: selected.map((ids, index) => ({ serviceIds: ids, addOns: addOns[index] ?? {}, technician: assigned[index] })) }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(response.status === 409 ? "This time conflicts with an existing Square appointment. Choose another time." : result.detail || result.error || "Could not create the Square appointment.");
      await onBookingCreated?.();
    } catch (error) { setValidation(error instanceof Error ? error.message : "Could not create the Square appointment."); }
    finally { setSubmitting(false); }
  }

  async function recordCheckout(checkout: { tipAmount: number; paymentMethod: "Card" | "Cash" }) {
    const squareOrderId = readSquareOrder(bookingId) || null;
    const grossByGuest = serviceIds.map((ids, index) => ids.reduce((sum, id) => sum + linePrice(index, id), 0));
    const totalGross = grossByGuest.reduce((sum, amount) => sum + amount, 0);
    const manualDiscountCents = Math.round(manualDiscountAmount * 100);
    const tipCents = Math.round(checkout.tipAmount * 100);
    let allocatedDiscount = 0;
    let allocatedTip = 0;
    const transactedGuests = serviceIds.map((ids, guestIndex) => {
      const discountShare = guestIndex === serviceIds.length - 1
        ? manualDiscountCents - allocatedDiscount
        : Math.round(manualDiscountCents * (totalGross > 0 ? grossByGuest[guestIndex] / totalGross : 1 / serviceIds.length));
      allocatedDiscount += discountShare;
      const subtotalCents = Math.max(0, Math.round(grossByGuest[guestIndex] * 100) - discountShare);
      const tipShare = guestIndex === serviceIds.length - 1
        ? tipCents - allocatedTip
        : Math.round(tipCents * (totalGross > 0 ? subtotalCents / Math.max(1, Math.round(totalGross * 100) - manualDiscountCents) : 1 / serviceIds.length));
      allocatedTip += tipShare;
      const services = ids.flatMap((id) => {
        const service = allServices.find((item) => item.id === id);
        if (!service) return [];
        const totalPrice = linePrice(guestIndex, id);
        const addOn = service.addOn?.key === addOns[guestIndex]?.[id] ? service.addOn : undefined;
        const addOnAmount = addOn ? Math.min(addOn.priceCad, totalPrice) : 0;
        return [{
          name: serviceDisplayName(service, "en"),
          amount: totalPrice - addOnAmount,
          durationMinutes: service.durationMinutes,
          ...(addOn ? { modifiers: [{ name: addOn.nameEn, amount: addOnAmount, durationMinutes: addOn.durationMinutes }] } : {}),
        }];
      });
      const response = fetch("/api/admin/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transactionId: `${bookingId}:${guestIndex}`,
          bookingId,
          squareOrderId,
          mergedBookingIds: mergedAppointments.map((appointment) => appointment.id),
          paymentMethod: checkout.paymentMethod,
          appointmentAt: startAt,
          guest: {
            discountAmount: discountShare / 100,
            guestIndex,
            guestName: guestNames[guestIndex]?.trim() || (guestIndex === 0 ? name.trim() || customerName : `Guest ${guestIndex + 1}`),
            technician: technicians[guestIndex] || initialTechnicians[guestIndex] || (guestIndex === 0 ? technician : "Unassigned"),
            services,
            serviceSubtotal: subtotalCents / 100,
            tipAmount: tipShare / 100,
          },
        }),
      }).then(async (result) => {
        const data = await result.json().catch(() => ({}));
        if (!result.ok) throw new Error(data.error || "Could not save checkout report.");
      });
      return response;
    });
    await Promise.all(transactedGuests);
    await onMarkCheckedOut?.();
  }

  function handleBillSelectionChange(nextServiceIds: string[][], nextAddOns: Record<string, ServiceAddOnKey>[]) {
    if (squareOrderId) return;
    setServiceIds(nextServiceIds);
    setAddOns(nextAddOns);
    pruneLinePrices(nextServiceIds);
    queueSelectionSync(nextServiceIds, nextAddOns);
  }

  async function save() {
    if (mode === "appointment") { void createSquareAppointment(); return; }
    if (walkIn && !name.trim()) {
      setValidation("Enter the walk-in customer name.");
      return;
    }
    if (serviceIds.some((ids) => ids.length === 0)) {
      setValidation("Choose at least one service for each guest.");
      return;
    }
    await selectionSyncQueue.current;
    await onSave({ serviceIds, addOns, customerName: name.trim(), customerPhone: phone.trim() });
  }

  return <AppointmentDrawer open staffNames={staffNames} name={walkIn ? (name || "New walk-in") : customerName || "Appointment"} phone={walkIn ? phone : customerPhone} startAt={startAt} technician={technician} status={status} busy={busy} onClose={onCancel} onTechnicianChange={onTechnicianChange} onStatusChange={onStatusChange}>
    <div className="admin-drawer-services">
      {(squareSyncResult || mergeSuccess) && <p className="admin-sync-note" role="status">{squareSyncResult || mergeSuccess}</p>}
      {mergedInto && <div className="admin-merge-notice" role="status"><strong>Merged appointment</strong><span>This appointment is included in bill {mergedInto.slice(-8)} and cannot be checked out separately.</span></div>}
      {!mergedInto && mergedAppointments.length > 0 && <section className="admin-merge-summary" aria-labelledby="merged-appointments-title">
        <div className="admin-merge-heading"><div><span className="admin-drawer-section-label">COMBINED BILL</span><h3 id="merged-appointments-title">Merged appointments</h3></div><span>{mergeGroupGuestCount} / {MAX_BILL_GUESTS} guests</span><button type="button" className="admin-merge-unmerge" onClick={() => void unmergeBill()} disabled={mergeBusy || checkedOut || !onUnmergeAll} aria-label="Unmerge all appointments from this bill">Unmerge bill</button></div>
        {mergedAppointments.map((appointment) => <div className="admin-merge-current-row" key={appointment.id}><span><strong>{appointment.customerName || "Guest"}</strong><small>{formatMergeTime(appointment.startAt)} · {appointment.technicians.join(", ") || "Unassigned"}</small></span><b>${appointment.subtotal.toFixed(2)}</b><button type="button" className="admin-merge-unmerge" onClick={() => void unmergeAppointment(appointment.id)} disabled={mergeBusy || checkedOut}>Unmerge</button></div>)}
        {mergeError && <p className="admin-form-error" role="alert">{mergeError}</p>}
        {checkedOut && <p className="admin-merge-locked">Paid bills cannot be unmerged.</p>}
      </section>}
      {mergeSelectorOpen && !mergedInto && <section ref={mergeSelectorRef} className="admin-merge-selector" aria-labelledby="merge-selector-title">
        <div className="admin-merge-heading"><div><span className="admin-drawer-section-label">SAME-DAY APPOINTMENTS</span><h3 id="merge-selector-title">Add to this bill</h3></div><span>{mergeGroupGuestCount + selectedMergeGuests} / {MAX_BILL_GUESTS} guests</span></div>
        <p className="admin-merge-copy">Select unpaid appointments from this day. Matching guests and overlapping times are highlighted.</p>
        {mergeCandidates.length === 0 ? <p className="admin-merge-empty">No other eligible appointments are available.</p> : <div className="admin-merge-options">
          {mergeCandidates.map((candidate) => {
            const selected = selectedMergeIds.includes(candidate.id);
            const tooManyGuests = mergeGroupGuestCount + selectedMergeGuests + candidate.serviceIds.length > MAX_BILL_GUESTS;
            return <label className={`admin-merge-option${candidate.highlightReason ? " is-highlighted" : ""}${selected ? " is-selected" : ""}`} key={candidate.id}>
              <input type="checkbox" checked={selected} disabled={mergeBusy || (!selected && tooManyGuests)} onChange={(event) => setSelectedMergeIds((current) => event.target.checked ? [...current, candidate.id] : current.filter((id) => id !== candidate.id))} />
              <span className="admin-merge-option-main"><span className="admin-merge-option-title"><strong>{candidate.customerName || "Guest"}</strong><time>{formatMergeTime(candidate.startAt)}</time></span>
                <small>{candidate.technicians.join(", ") || "Unassigned"}{candidate.phone ? ` · ${candidate.phone}` : ""}</small>
                <small>{candidateServices(candidate)}</small>
                {candidate.highlightReason && <em>{candidate.highlightReason}</em>}
                {tooManyGuests && !selected && <em>Bill limit: {MAX_BILL_GUESTS} guests</em>}
              </span><b>${candidate.subtotal.toFixed(2)}</b>
            </label>;
          })}
        </div>}
        {selectedMergeIds.length > 0 && <div className="admin-merge-estimate"><span>Combined services subtotal<strong>${(subtotal + mergeCandidates.filter((candidate) => selectedMergeIds.includes(candidate.id)).reduce((sum, candidate) => sum + candidate.subtotal, 0)).toFixed(2)}</strong></span><small>Taxes and tip will be recalculated at checkout.</small></div>}
        {mergeError && <p className="admin-form-error" role="alert">{mergeError}</p>}
        <div className="admin-merge-actions"><button type="button" className="admin-secondary-button" onClick={() => { setMergeSelectorOpen(false); setSelectedMergeIds([]); }} disabled={mergeBusy}>Cancel</button><button type="button" className="admin-primary-button" onClick={() => void mergeSelectedAppointments()} disabled={mergeBusy || selectedMergeIds.length === 0 || mergeGroupGuestCount + selectedMergeGuests > MAX_BILL_GUESTS}>{mergeBusy ? "Combining…" : `Merge ${selectedMergeIds.length || "selected"} appointment${selectedMergeIds.length === 1 ? "" : "s"}`}</button></div>
      </section>}
      {walkIn && <div className="admin-booking-mode" role="group" aria-label="Ticket type"><button type="button" aria-pressed={mode === "appointment"} onClick={() => { setMode("appointment"); setValidation(""); }}>Book Appointment (Sync to Square)</button><button type="button" aria-pressed={mode === "walkin"} onClick={() => { setMode("walkin"); setValidation(""); }}>Quick Walk-in</button></div>}
      <div className="admin-drawer-service-heading"><div><span className="admin-drawer-section-label">TICKET</span><h3>Services</h3></div><span>{serviceIds.flat().length} selected</span></div>
      {walkIn && <div className="admin-walkin-fields">
        <label>Client name<input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="Guest name" /></label>
        <label>Phone number<input type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="438-555-0100" /></label>
      </div>}
      {walkIn && mode === "appointment" && <div className="admin-booking-fields">
        <label>Appointment date<input type="date" value={bookingDate} onChange={(event) => setBookingDate(event.target.value)} /></label>
        <label>Start time<input type="time" min="08:00" max={lastStartTime} step="1800" value={bookingTime} onChange={(event) => setBookingTime(event.target.value)} /></label>
        <label>Party size<select value={partySize} onChange={(event) => { const size = Number(event.target.value); setPartySize(size); setServiceIds((current) => Array.from({ length: size }, (_, index) => current[index] ?? [])); setAddOns((current) => Array.from({ length: size }, (_, index) => current[index] ?? {})); setPriceInputs((current) => Array.from({ length: size }, (_, index) => current[index] ?? {})); setActiveGuest(Math.min(activeGuest, size - 1)); }}>{[1, 2, 3].map((size) => <option key={size} value={size}>{size} {size === 1 ? "guest" : "guests"}</option>)}</select></label>
      </div>}
      {findingAppointment && <section className="admin-availability" aria-labelledby="admin-availability-title">
        <div className="admin-availability-heading">
          <h4 id="admin-availability-title">Live Square availability</h4>
          <button type="button" className="admin-secondary-button" onClick={() => void availability.mutate()} disabled={!availabilityKey || availability.isValidating}>{availability.isValidating ? "Checking…" : "Refresh"}</button>
        </div>
        <div className="admin-availability-dates" role="group" aria-label="Choose a date">
          {quickDates.map((day) => <button key={day.value} type="button" aria-pressed={bookingDate === day.value} onClick={() => { setBookingDate(day.value); setValidation(""); }}><small>{day.weekday}</small><b>{day.label}</b></button>)}
        </div>
        <p className="admin-availability-meta">{requestedDuration > 0 ? `${partySize} ${partySize === 1 ? "guest" : "guests"} · ${requestedDuration} min needed (longest guest)` : "Choose services to see open times."}</p>
        {availabilityKey && availability.isLoading && <p className="admin-availability-state" role="status">Checking Square Appointments…</p>}
        {availabilityKey && availability.error && <p className="admin-availability-state is-error" role="alert">{availability.error instanceof Error ? availability.error.message : "Could not load Square availability."} You can still enter a time manually.</p>}
        {availabilityKey && !availability.isLoading && !availability.error && availableTimes.length === 0 && <p className="admin-availability-state" role="status">No open slots on this date for {partySize} {partySize === 1 ? "guest" : "guests"}. Try another day.</p>}
        {availableTimes.length > 0 && <div className="admin-availability-slots" role="group" aria-label="Available start times">
          {availableTimes.map((time) => <button key={time} type="button" aria-pressed={bookingTime === time} onClick={() => chooseSlot(time)}><b>{formatSlot(time)}</b><small>Available · {availableSlots[time].join(", ")}</small></button>)}
        </div>}
      </section>}
      {walkIn && mode === "appointment" && <label className="admin-search-label">Notes<textarea value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={500} placeholder="Anything the team should know?" /></label>}
      {(mode === "appointment" ? partySize : guestCount) > 1 && <div className="admin-guest-tabs" role="group" aria-label="Choose a guest">
        {Array.from({ length: mode === "appointment" ? partySize : guestCount }, (_, index) => <button key={index} type="button" aria-pressed={activeGuest === index} className={activeGuest === index ? "is-active" : ""} onClick={() => setActiveGuest(index)}>{`Guest ${index + 1}`}</button>)}
      </div>}
      {walkIn && mode === "appointment" && <label className="admin-search-label">Technician for Guest {activeGuest + 1}<select value={technicians[activeGuest] || "Jenny"} onChange={(event) => setTechnicians((current) => current.map((value, index) => index === activeGuest ? event.target.value : value))}>{staffNames.map((name) => <option key={name}>{name}</option>)}</select></label>}
      <div className="admin-service-tree">
        <ServiceTree language="en" copy={translations.en} selectedIds={activeIds} selectedAddOns={activeAddOns} onToggleService={toggleService} onToggleAddOn={toggleAddOn} disabled={Boolean(squareOrderId) || mergedAppointments.length > 0 || Boolean(mergedInto)} />
      </div>
      {activeIds.length > 0 && <div className="admin-selected-services" aria-label={`Selected services for guest ${activeGuest + 1}`}>
        <div className="admin-selected-heading">
          <span>Selected for Guest {activeGuest + 1}</span>
          <span>{activeIds.length} {activeIds.length === 1 ? "item" : "items"} · {activeDuration} min</span>
        </div>
        <ul className="admin-selected-list">
          {activeIds.map((id) => {
            const service = allServices.find((item) => item.id === id);
            if (!service) return null;
            const addOn = service.addOn;
            const addOnOn = Boolean(addOn && activeAddOns[id] === addOn.key);
            const label = serviceDisplayNameWithAddOn(service, "en", activeAddOns[id]);
            return <li key={id} className="admin-selected-row">
              <div className="admin-selected-main">
                <span className="admin-selected-name">{label}</span>
                <span className="admin-selected-meta">{selectedServiceDuration(service, activeAddOns[id])} min</span>
              </div>
              <strong className={`admin-selected-price${priceOverrideCents[activeGuest]?.[id] !== undefined ? " is-custom" : ""}`}>${linePrice(activeGuest, id).toFixed(2)}</strong>
              <div className="admin-selected-actions">
                <label className="admin-selected-custom-price">
                  <span aria-hidden="true">$</span>
                  <input type="number" inputMode="decimal" min="0" max="99999" step="0.01" value={priceInputs[activeGuest]?.[id] ?? ""} onChange={(event) => changeLinePrice(id, event.target.value)} placeholder={selectedServicePrice(service, activeAddOns[id]).toFixed(2)} disabled={Boolean(squareOrderId) || mergedAppointments.length > 0 || Boolean(mergedInto)} aria-label={`Custom price for ${label}`} title="Custom price for this appointment only" />
                </label>
                {addOn && <button type="button" className={`admin-selected-addon${addOnOn ? " is-on" : ""}`} aria-pressed={addOnOn} onClick={() => toggleAddOn(id)} disabled={Boolean(squareOrderId) || mergedAppointments.length > 0 || Boolean(mergedInto)}>
                  {addOnOn ? "−" : "+"} {addOn.nameEn} (+${addOn.priceCad} / +{addOn.durationMinutes} min)
                </button>}
                <button type="button" className="admin-selected-remove" onClick={() => toggleService(id)} disabled={Boolean(squareOrderId) || mergedAppointments.length > 0 || Boolean(mergedInto)} aria-label={`Remove ${label}`}>
                  <span aria-hidden="true">×</span> Remove
                </button>
              </div>
            </li>;
          })}
        </ul>
      </div>}
      {selectionSyncStatus === "syncing" && <p className="admin-access-copy" role="status">Updating services in Square…</p>}
      {selectionSyncStatus === "saved" && <p className="admin-access-copy" role="status">Services updated in Square.</p>}
      {validation && <p className="admin-form-error" role="alert">{validation}</p>}
      <div className="admin-ticket-totals"><span>Services subtotal<strong>${subtotal.toFixed(2)}</strong></span>{manualDiscountAmount > 0 && <span>Manual discount<strong>−${manualDiscountAmount.toFixed(2)}</strong></span>}<span>Taxable subtotal<strong>${taxableSubtotal.toFixed(2)}</strong></span><span>TPS (5%)<strong>${tps.toFixed(2)}</strong></span><span>TVQ (9.975%)<strong>${tvq.toFixed(2)}</strong></span><span className="admin-ticket-total">Estimated total with tax<strong>${estimatedTotal.toFixed(2)}</strong></span></div>
      <div className="admin-manual-discount">
        <label>Manual discount
          <span className="admin-discount-controls">
            <select aria-label="Manual discount type" value={manualDiscountType} onChange={(event) => setManualDiscountType(event.target.value as "FIXED_AMOUNT" | "PERCENTAGE")} disabled={Boolean(squareOrderId)}>
              <option value="FIXED_AMOUNT">Amount ($)</option><option value="PERCENTAGE">Percent (%)</option>
            </select>
            <input aria-label="Manual discount value" type="number" min="0.01" max={manualDiscountType === "PERCENTAGE" ? 100 : undefined} step="0.01" value={manualDiscountValue} onChange={(event) => setManualDiscountValue(event.target.value)} placeholder="No discount" disabled={Boolean(squareOrderId)} />
          </span>
        </label>
      </div>
      {squareOrderId && <p className="admin-square-order-confirmation" role="status"><strong>Square order recorded for this checkout.</strong><span>Square order: {squareOrderId}</span></p>}
      {!mergedInto && !mergedAppointments.length && paymentAction}
      {!mergedInto && <div className="admin-drawer-bill"><BackupBill language="en" date={billDate} time={billTime} selections={serviceIds} serviceAddOns={addOns} priceOverrides={priceOverrideCents} technicians={mode === "appointment" ? technicians.slice(0, serviceIds.length) : Array.from({ length: serviceIds.length }, (_, index) => initialTechnicians[index] || (index === 0 ? technician : "Unassigned"))} guestNames={guestNames} customerName={walkIn ? name : customerName} customerPhone={walkIn ? phone : customerPhone} bookingId={bookingId} terminalEnabled={!checkedOut} allowPaymentLinkFallback={!mergedAppointments.length} manualDiscountAmount={manualDiscountAmount} squareServiceReference={squareServiceReference} onBillSelectionChange={mergedAppointments.length ? undefined : handleBillSelectionChange} triggerLabel={checkedOut ? "View receipt" : "Check out / Bill"} mergeAction={mergeAction} onMarkCheckedOut={checkedOut ? undefined : recordCheckout} markCheckedOutLabel="Save checkout & mark paid" squarePayment={squarePayment} onSyncFromSquare={onSyncFromSquare} /></div>}
      <div className="admin-drawer-footer">
        <button className="admin-secondary-button" type="button" onClick={onCancel} disabled={submitting}>Close</button>
        {!mergedInto && !mergedAppointments.length && <button className="admin-primary-button" type="button" onClick={save} disabled={submitting}>{submitting ? "Syncing to Square…" : walkIn && mode === "appointment" ? "Book appointment" : walkIn ? "Create ticket" : "Save services"}</button>}
      </div>
    </div>
  </AppointmentDrawer>;
}
