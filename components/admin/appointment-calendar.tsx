"use client";

import type { CSSProperties } from "react";
import { Fragment, useEffect, useMemo, useRef } from "react";
import { serviceById } from "@/data/serviceTree";
import { getClosingTimeForDate } from "@/data/staffSchedule";
import type { StaffShiftWindow, StaffShiftsMap } from "@/data/adminShifts";
import "./appointment-calendar.css";

export type CalendarBookingSegment = {
  bookingId: string;
  segmentIndex: number;
  startAt: string;
  durationMinutes: number;
  teamMemberId: string;
  technician: string;
  serviceLabel: string;
};

export type CalendarBooking = {
  id: string;
  status: string;
  startAt: string;
  arrivalAt?: string | null;
  checkedInAt?: string | null;
  squareBookingIds?: string[];
  queueAt?: string | null;
  otherDateFrom?: string | null;
  customerName: string;
  phone?: string;
  source?: "fresha" | "direct";
  estimatedSubtotal?: number;
  technicians: string[];
  durationMinutes: number;
  serviceIds: string[][];
  segments?: CalendarBookingSegment[];
  squarePayment?: { totalCents: number } | null;
};

const OTHER_DATE_TITLE =
  "Different appointment date / Autre date de rendez-vous: checked in today for an appointment booked on another day.";

function otherDateLabel(iso: string, withTime: boolean) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(new Date(iso));
}

type AppointmentCalendarProps = {
  date: string;
  bookings: CalendarBooking[];
  view: "day" | "list";
  checkedOut: Record<string, boolean>;
  onOpenSlot: (technician: string, time: string) => void;
  onSelectBooking: (booking: CalendarBooking) => void;
  staffNames?: string[];
  staffShifts?: StaffShiftsMap;
  canManageColumns?: boolean;
  canCreateBookings?: boolean;
  showArrivalTimes?: boolean;
  canOwnerCheckIn?: boolean;
  onOwnerCheckIn?: (booking: CalendarBooking) => void;
  checkInBusyId?: string | null;
  hiddenColumns?: Set<string>;
};

type PastelTechStyle = {
  headerBg: string;
  headerText: string;
  headerBorder: string;
  workBg: string;
  apptBg: string;
  apptBorder: string;
  apptText: string;
};

// Bảng màu pastel nhẹ nhàng cho từng cột thợ & thẻ cuộc hẹn
const PASTEL_STAFF_STYLES: Record<string, PastelTechStyle> = {
  Jenny: {
    headerBg: "#FFF0F6",
    headerText: "#9D174D",
    headerBorder: "#F472B6",
    workBg: "#FFF9FB",
    apptBg: "#FBCFE8",
    apptBorder: "#DB2777",
    apptText: "#831843",
  },
  Melika: {
    headerBg: "#FFFBEB",
    headerText: "#92400E",
    headerBorder: "#FBBF24",
    workBg: "#FFFDF6",
    apptBg: "#FDE68A",
    apptBorder: "#D97706",
    apptText: "#78350F",
  },
  Nana: {
    headerBg: "#ECFDF5",
    headerText: "#065F46",
    headerBorder: "#34D399",
    workBg: "#F5FCF9",
    apptBg: "#A7F3D0",
    apptBorder: "#059669",
    apptText: "#064E3B",
  },
  "Option 1": {
    headerBg: "#F5F3FF",
    headerText: "#5B21B6",
    headerBorder: "#A78BFA",
    workBg: "#FAF8FF",
    apptBg: "#DDD6FE",
    apptBorder: "#7C3AED",
    apptText: "#4C1D95",
  },
  "Option 2": {
    headerBg: "#F0F9FF",
    headerText: "#075985",
    headerBorder: "#38BDF8",
    workBg: "#F6FBFF",
    apptBg: "#BAE6FD",
    apptBorder: "#0284C7",
    apptText: "#0C4A6E",
  },
};

const DEFAULT_PASTEL_STYLE: PastelTechStyle = {
  headerBg: "#F8FAFC",
  headerText: "#334155",
  headerBorder: "#94A3B8",
  workBg: "#FFFFFF",
  apptBg: "#E2E8F0",
  apptBorder: "#64748B",
  apptText: "#0F172A",
};

const OFF_HOURS_STYLE: CSSProperties = {
  backgroundColor: "#F4F3F1",
  backgroundImage: "repeating-linear-gradient(135deg, rgba(0,0,0,0.025) 0px, rgba(0,0,0,0.025) 6px, transparent 6px, transparent 12px)",
  color: "#9A958E",
  border: "1px solid #E5E2DC",
};

function getPastelStyle(name: string): PastelTechStyle {
  return PASTEL_STAFF_STYLES[name] ?? DEFAULT_PASTEL_STYLE;
}

const DEFAULT_STAFF_NAMES = ["Jenny", "Melika", "Nana", "Option 1", "Option 2"];
const HOURS_START_MINUTE = 8 * 60;
const HOURS_END_MINUTE = 21 * 60;
const DAY_END_MINUTE = 24 * 60;
const HALF_HOUR_HEIGHT = 48;
const TIME_AXIS_WIDTH = 44;
const MIN_COLUMN_WIDTH = 62;
const COLUMN_LABELS: Record<string, string> = {
  Jenny: "JENNY P",
  Melika: "MELIKA N",
  Nana: "NANA N",
};
const NO_HIDDEN_COLUMNS = new Set<string>();

function columnLabel(name: string) {
  return COLUMN_LABELS[name] ?? name.toUpperCase();
}

function hourLabel(minutes: number) {
  const hours = Math.floor(minutes / 60);
  return `${hours % 12 || 12}${hours >= 12 ? "PM" : "AM"}`;
}

function localMinutes(iso: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

function timeLabel(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const suffix = hours >= 12 ? "PM" : "AM";
  const hour = hours % 12 || 12;
  return `${hour}:${String(minute).padStart(2, "0")} ${suffix}`;
}

function shiftTimeLabel(minutes: number) {
  const hours = Math.floor(minutes / 60);
  return `${hours % 12 || 12}${hours >= 12 ? "PM" : "AM"}`;
}

function shiftSummary(windows?: StaffShiftWindow[]) {
  if (!windows?.length) return "Off";
  return windows
    .map((window) => `${shiftTimeLabel(window.startMinute)}–${shiftTimeLabel(window.endMinute)}`)
    .join(", ");
}

function isUnassigned(booking: CalendarBooking, staffNames: string[] = DEFAULT_STAFF_NAMES) {
  return (
    !booking.status.startsWith("WALK_IN") &&
    !booking.technicians.some((technician) => staffNames.includes(technician))
  );
}

function serviceSummary(booking: CalendarBooking) {
  const names = booking.serviceIds
    .flat()
    .map((id) => serviceById.get(id)?.nameEn)
    .filter((name): name is string => Boolean(name));
  if (names.length === 0) return "Unmapped Square service";
  return `${names.slice(0, 2).join(" · ")}${names.length > 2 ? ` +${names.length - 2} more` : ""}`;
}

type CalendarItem = {
  key: string;
  booking: CalendarBooking;
  startAt: string;
  durationMinutes: number;
  technician: string;
  serviceLabel: string;
};

function calendarItems(booking: CalendarBooking): CalendarItem[] {
  const segments = (booking.segments ?? []).filter((segment) => segment.startAt && segment.durationMinutes > 0);
  if (segments.length > 0) {
    return segments.map((segment) => ({
      key: `${segment.bookingId}:${segment.segmentIndex}`,
      booking,
      startAt: segment.startAt,
      durationMinutes: segment.durationMinutes,
      technician: segment.technician,
      serviceLabel: segment.serviceLabel,
    }));
  }
  return booking.technicians.map((technician, index) => ({
    key: `${booking.id}:fallback:${index}`,
    booking,
    startAt: booking.startAt,
    durationMinutes: booking.durationMinutes,
    technician,
    serviceLabel: serviceSummary(booking),
  }));
}

function checkInTimeLabel(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(value));
}

function bookingTimeSummary(booking: CalendarBooking, showArrivalTimes: boolean) {
  const arrivalAt = booking.arrivalAt || booking.queueAt;
  if (showArrivalTimes && arrivalAt) return timeLabel(localMinutes(arrivalAt));
  const times = Array.from(new Set((booking.segments ?? [])
    .filter((segment) => segment.startAt)
    .map((segment) => timeLabel(localMinutes(segment.startAt)))));
  return times.length > 1 ? times.join(" · ") : timeLabel(localMinutes(booking.startAt));
}

function statusInfo(booking: CalendarBooking, checkedOut: boolean) {
  if (booking.status === "MERGED") return { label: "Merged", className: "is-merged" };
  if (booking.squarePayment) {
    return {
      label: `Paid · Đã trả · $${(booking.squarePayment.totalCents / 100).toFixed(2)}`,
      className: "is-checked-out",
    };
  }
  if (checkedOut || booking.status === "CHECKED_OUT") {
    return { label: "Checked Out", className: "is-checked-out" };
  }
  if (booking.status === "CHECKED_IN") return { label: "Checked In", className: "is-checked-in" };
  if (booking.status === "IN_SERVICE") return { label: "In Service", className: "is-in-service" };
  if (isUnassigned(booking)) return { label: "Unassigned", className: "is-unassigned" };
  return {
    label: booking.status.startsWith("WALK_IN") ? "Walk-in" : "Booked",
    className: "is-booked",
  };
}

/** Greedy lane packing so overlapping bookings in one column sit side by side instead of stacking. */
function layoutLanes(items: { id: string; start: number; end: number }[]) {
  const sorted = [...items].sort((left, right) => left.start - right.start || right.end - left.end);
  const placement = new Map<string, { lane: number; lanes: number }>();
  let group: { id: string; lane: number }[] = [];
  let laneEnds: number[] = [];
  let groupEnd = -Infinity;
  const flush = () => {
    group.forEach(({ id, lane }) => placement.set(id, { lane, lanes: laneEnds.length }));
    group = [];
    laneEnds = [];
  };
  for (const item of sorted) {
    if (item.start >= groupEnd) {
      flush();
      groupEnd = -Infinity;
    }
    let lane = laneEnds.findIndex((end) => end <= item.start);
    if (lane === -1) lane = laneEnds.push(item.end) - 1;
    else laneEnds[lane] = item.end;
    group.push({ id: item.id, lane });
    groupEnd = Math.max(groupEnd, item.end);
  }
  flush();
  return placement;
}

export function AppointmentCalendar({
  date,
  bookings,
  view,
  checkedOut,
  onOpenSlot,
  onSelectBooking,
  staffNames = DEFAULT_STAFF_NAMES,
  staffShifts,
  canManageColumns = false,
  canCreateBookings = false,
  showArrivalTimes = false,
  canOwnerCheckIn = false,
  onOwnerCheckIn,
  checkInBusyId = null,
  hiddenColumns = NO_HIDDEN_COLUMNS,
}: AppointmentCalendarProps) {
  const ALL_COLUMNS = Array.from(new Set(staffNames.filter((name) => name && name !== "Walk-in")));
  const STAFF = canManageColumns
    ? ALL_COLUMNS.filter((name) => !hiddenColumns.has(name))
    : ALL_COLUMNS;
  const gridMinWidth = `calc(${TIME_AXIS_WIDTH}px + ${Math.max(1, STAFF.length)} * var(--cal-col-min, ${MIN_COLUMN_WIDTH}px))`;
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const nowParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const nowValues = Object.fromEntries(nowParts.map((part) => [part.type, part.value]));
  const nowMinute = Number(nowValues.hour) * 60 + Number(nowValues.minute);
  const closingTime = getClosingTimeForDate(date);
  const [closingHour, closingMinute] = closingTime.split(":").map(Number);
  const closingAt = closingHour * 60 + closingMinute;
  const displayItems = bookings.flatMap(calendarItems);
  const columnBookings = displayItems.filter((item) => STAFF.includes(item.technician));
  const bookingSpans = columnBookings.map((item) => {
    const start = localMinutes(item.startAt);
    return { start, end: start + Math.max(15, item.durationMinutes || 30) };
  });
  const outsideHoursCount = bookingSpans.filter(
    ({ start, end }) => start < HOURS_START_MINUTE || end > HOURS_END_MINUTE
  ).length;
  const START_MINUTE = Math.max(
    0,
    Math.min(HOURS_START_MINUTE, ...bookingSpans.map(({ start }) => Math.floor(start / 60) * 60))
  );
  const endMinute = Math.min(
    DAY_END_MINUTE,
    Math.max(HOURS_END_MINUTE, ...bookingSpans.map(({ end }) => Math.ceil(end / 60) * 60))
  );
  const columnHeight = ((endMinute - START_MINUTE) / 30) * HALF_HOUR_HEIGHT;
  const timeZoneLabel =
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Toronto",
      timeZoneName: "short",
    })
      .formatToParts(new Date(`${date}T12:00:00Z`))
      .find((part) => part.type === "timeZoneName")?.value ?? "ET";
  const showNow = date === today && nowMinute >= START_MINUTE && nowMinute <= endMinute;
  const ticks = useMemo(
    () => Array.from({ length: (endMinute - START_MINUTE) / 30 + 1 }, (_, index) => START_MINUTE + index * 30),
    [START_MINUTE, endMinute]
  );
  const shellRef = useRef<HTMLDivElement>(null);
  const hoursOffset = ((HOURS_START_MINUTE - START_MINUTE) / 30) * HALF_HOUR_HEIGHT;

  useEffect(() => {
    if (shellRef.current) shellRef.current.scrollTop = hoursOffset;
  }, [date, hoursOffset, view]);

  if (view === "list") {
    return (
      <div className="admin-appointment-list">
        {bookings.map((booking) => {
          const status = statusInfo(booking, checkedOut[booking.id] === true);
          const leadTech =
            booking.technicians.find((name) => PASTEL_STAFF_STYLES[name]) ??
            booking.technicians[0] ??
            "Option 1";
          const techStyle = getPastelStyle(leadTech);
          const checkedIn = Boolean(booking.checkedInAt) || ["CHECKED_IN", "IN_SERVICE", "CHECKED_OUT"].includes(booking.status);
          const checkedInTime = checkInTimeLabel(booking.checkedInAt);
          const canCheckIn = canOwnerCheckIn && Boolean(onOwnerCheckIn) && Boolean(booking.squareBookingIds?.length) && !checkedIn && !booking.status.startsWith("WALK_IN");
          return (
            <article
              className={`admin-list-booking ${status.className}`}
              key={booking.id}
              style={{
                backgroundColor: techStyle.apptBg,
                borderLeft: `4px solid ${techStyle.apptBorder}`,
                color: techStyle.apptText,
              }}
            >
              <button
                type="button"
                className="admin-list-booking-main"
                aria-label={`Open appointment for ${booking.customerName || "Walk-in guest"}`}
                onClick={() => onSelectBooking(booking)}
              >
                <strong>{bookingTimeSummary(booking, showArrivalTimes)}</strong>
                <span>
                  <b>{booking.customerName || "Walk-in guest"}</b>
                  {booking.source === "fresha" && <i className="admin-source-badge is-fresha">Fresha</i>}
                  {booking.otherDateFrom && (
                    <i className="admin-flag-other-date" title={OTHER_DATE_TITLE}>
                      Different appointment date · {otherDateLabel(booking.otherDateFrom, true)}
                    </i>
                  )}
                  <small>
                    {booking.phone ? `${booking.phone} · ` : ""}
                    {booking.technicians.filter((name) => name !== "Unassigned").join(", ") ||
                      "Unassigned"}{" "}
                    · {serviceSummary(booking)}
                  </small>
                  {checkedIn && <small className="admin-list-checkin-status" role="status">✅ Checked in{checkedInTime ? ` · ${checkedInTime}` : ""}</small>}
                </span>
                <em>
                  {status.label}
                  {booking.estimatedSubtotal !== undefined
                    ? ` · $${booking.estimatedSubtotal.toFixed(2)}`
                    : ""}
                </em>
              </button>
              {canCheckIn && (
                <button
                  type="button"
                  className="admin-list-checkin-button admin-primary-button"
                  disabled={checkInBusyId === booking.id}
                  onClick={() => onOwnerCheckIn?.(booking)}
                >
                  {checkInBusyId === booking.id ? "Checking in…" : "✅ Check-in"}
                </button>
              )}
            </article>
          );
        })}
      </div>
    );
  }

  return (
    <div className="admin-calendar-wrap">
      <p className="admin-hours-line">
        <strong>8AM – 9PM</strong>
        <span>Operating hours · {timeZoneLabel}</span>
        {closingAt < HOURS_END_MINUTE && <span>Closes {timeLabel(closingAt)} this day</span>}
        {outsideHoursCount > 0 && (
          <span className="is-outside">
            {outsideHoursCount} {outsideHoursCount === 1 ? "appointment" : "appointments"} outside hours shown
          </span>
        )}
      </p>
      {STAFF.length === 0 ? (
        <p className="admin-calendar-empty" role="status">
          All columns are hidden. Open the ••• menu to show a column.
        </p>
      ) : (
        <div className="admin-calendar-shell" ref={shellRef} aria-label="Appointments calendar">
          <div className="admin-cal-row admin-calendar-header" style={{ minWidth: gridMinWidth }}>
            <div className="admin-time-header" aria-hidden="true">
              {timeZoneLabel}
            </div>
            {STAFF.map((name) => {
              const techStyle = getPastelStyle(name);
              const shiftWindows = staffShifts?.[name] ?? [];
              return (
                <div
                  className="admin-cal-lane admin-staff-header"
                  key={name}
                  title={name}
                  style={{
                    backgroundColor: techStyle.headerBg,
                    color: techStyle.headerText,
                    borderBottom: `3px solid ${techStyle.headerBorder}`,
                  }}
                >
                  <strong>{columnLabel(name)}</strong>
                  <small className="admin-staff-shift" style={{ color: shiftWindows.length ? undefined : OFF_HOURS_STYLE.color }}>
                    {shiftSummary(shiftWindows)}
                  </small>
                </div>
              );
            })}
          </div>
          <div
            className="admin-cal-row admin-calendar-body"
            style={{ minWidth: gridMinWidth, height: `${columnHeight}px` }}
          >
            <div className="admin-time-axis" aria-hidden="true">
              {ticks
                .filter((minute) => minute % 60 === 0)
                .map((minute) => (
                  <span
                    key={minute}
                    style={{ top: `${((minute - START_MINUTE) / 30) * HALF_HOUR_HEIGHT}px` }}
                  >
                    {hourLabel(minute)}
                  </span>
                ))}
            </div>
            <div className="admin-cal-lanes">
              <div className="admin-grid-lines" aria-hidden="true">
                {ticks.map((minute) => (
                  <span
                    className={minute % 60 === 0 ? "is-hour" : ""}
                    key={minute}
                    style={{ top: `${((minute - START_MINUTE) / 30) * HALF_HOUR_HEIGHT}px` }}
                  />
                ))}
              </div>
              {STAFF.map((staff) => {
                const techStyle = getPastelStyle(staff);
                const shiftWindows = staffShifts?.[staff] ?? [];
                const assigned = columnBookings.filter((item) => {
                  const start = localMinutes(item.startAt);
                  return start >= START_MINUTE && start < endMinute && item.technician === staff;
                });
                const lanes = layoutLanes(
                  assigned.map((item) => {
                    const start = localMinutes(item.startAt);
                    return {
                      id: item.key,
                      start,
                      end: start + Math.max(15, item.durationMinutes || 30),
                    };
                  })
                );
                return (
                  <div
                    className="admin-cal-lane admin-staff-column"
                    key={staff}
                    style={{ backgroundColor: techStyle.workBg }}
                  >
                    {ticks.slice(0, -1).map((minute) => {
                      const working = shiftWindows.some(
                        (window) => window.startMinute < minute + 30 && window.endMinute > minute
                      );
                      return (
                        <span
                          className="admin-shift-cell"
                          key={minute}
                          aria-hidden="true"
                          style={{
                            top: `${((minute - START_MINUTE) / 30) * HALF_HOUR_HEIGHT}px`,
                            height: `${HALF_HOUR_HEIGHT}px`,
                            backgroundColor: working
                              ? techStyle.workBg
                              : OFF_HOURS_STYLE.backgroundColor,
                            backgroundImage: working ? undefined : OFF_HOURS_STYLE.backgroundImage,
                            color: working ? undefined : OFF_HOURS_STYLE.color,
                            border: working ? undefined : OFF_HOURS_STYLE.border,
                            borderTop: working
                              ? minute % 60 === 0
                                ? "1px solid #e5e7eb"
                                : "1px dashed #eceef0"
                              : OFF_HOURS_STYLE.border,
                          }}
                        />
                      );
                    })}
                    {canCreateBookings &&
                      ticks.slice(0, -1).map((minute) => (
                        <button
                          className="admin-calendar-slot"
                          type="button"
                          key={minute}
                          aria-label={`New ${staff} appointment at ${timeLabel(minute)}`}
                          style={{
                            top: `${((minute - START_MINUTE) / 30) * HALF_HOUR_HEIGHT}px`,
                            height: `${HALF_HOUR_HEIGHT}px`,
                            backgroundColor: "transparent",
                          }}
                          onClick={() =>
                            onOpenSlot(
                              staff,
                              `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(
                                minute % 60
                              ).padStart(2, "0")}`
                            )
                          }
                        />
                      ))}
                    {assigned.map((item) => {
                      const booking = item.booking;
                      const start = localMinutes(item.startAt);
                      const duration = Math.max(15, item.durationMinutes || 30);
                      const top = ((start - START_MINUTE) / 30) * HALF_HOUR_HEIGHT;
                      const height = Math.min(
                        columnHeight - top,
                        Math.max(34, (duration / 30) * HALF_HOUR_HEIGHT - 3)
                      );
                      const status = statusInfo(booking, checkedOut[booking.id] === true);
                      const checkedIn = Boolean(booking.checkedInAt) || ["CHECKED_IN", "IN_SERVICE", "CHECKED_OUT"].includes(booking.status);
                      const checkedInTime = checkInTimeLabel(booking.checkedInAt);
                      const canCheckIn = canOwnerCheckIn && Boolean(onOwnerCheckIn) && Boolean(booking.squareBookingIds?.length) && !checkedIn && !booking.status.startsWith("WALK_IN");
                      const { lane, lanes: laneCount } = lanes.get(item.key) ?? {
                        lane: 0,
                        lanes: 1,
                      };
                      const left = `calc(${(lane / laneCount) * 100}% + 4px)`;
                      const width = `calc(${100 / laneCount}% - 8px)`;
                      return (
                        <Fragment key={item.key}>
                          <button
                            type="button"
                            className={`admin-calendar-card ${status.className}${canCheckIn ? " has-checkin-action" : ""}`}
                            style={{
                              top: `${top}px`,
                              height: `${height}px`,
                              left,
                              width,
                              backgroundColor: techStyle.apptBg,
                              borderLeft: `4px solid ${techStyle.apptBorder}`,
                              color: techStyle.apptText,
                            }}
                            onClick={() => onSelectBooking(booking)}
                          >
                            <strong>
                              {timeLabel(start)} – {timeLabel(start + duration)}
                            </strong>
                            <b>{booking.customerName || "Walk-in guest"}</b>
                            {booking.source === "fresha" && <i className="admin-source-badge is-fresha">Fresha</i>}
                            {booking.otherDateFrom && (
                              <i className="admin-flag-other-date" title={OTHER_DATE_TITLE}>
                                Different date · {otherDateLabel(booking.otherDateFrom, false)}
                              </i>
                            )}
                            <small>{item.serviceLabel || serviceSummary(booking)}</small>
                            <small>
                              {[
                                booking.phone,
                                item.technician !== "Unassigned" ? item.technician : "Unassigned",
                                booking.estimatedSubtotal !== undefined
                                  ? `$${booking.estimatedSubtotal.toFixed(2)}`
                                  : "",
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </small>
                            <span>{checkedIn && checkedInTime ? `✅ Checked in · ${checkedInTime}` : status.label}</span>
                          </button>
                          {canCheckIn && (
                            <button
                              type="button"
                              className="admin-calendar-checkin-button"
                              aria-label={`Check in ${booking.customerName || "guest"}`}
                              title="Check in guest"
                              disabled={checkInBusyId === booking.id}
                              style={{ top: `${top + height - 15}px`, left, width, height: "14px" }}
                              onClick={() => onOwnerCheckIn?.(booking)}
                            >
                              {checkInBusyId === booking.id ? "Checking in…" : "✅ Check-in"}
                            </button>
                          )}
                        </Fragment>
                      );
                    })}
                  </div>
                );
              })}
            </div>
            {showNow && (
              <div
                className="admin-current-time"
                aria-label={`Current time ${timeLabel(nowMinute)}`}
                style={{
                  position: "absolute",
                  zIndex: 7,
                  left: 0,
                  right: 0,
                  top: `${((nowMinute - START_MINUTE) / 30) * HALF_HOUR_HEIGHT}px`,
                  display: "flex",
                  alignItems: "center",
                  gap: 0,
                  transform: "translateY(-50%)",
                  pointerEvents: "none",
                  color: "#d93025",
                  fontSize: 9,
                }}
              >
                <em
                  style={{
                    flex: `0 0 ${TIME_AXIS_WIDTH}px`,
                    width: TIME_AXIS_WIDTH,
                    boxSizing: "border-box",
                    paddingRight: 3,
                    background: "#fff",
                    fontStyle: "normal",
                    fontWeight: 600,
                    textAlign: "right",
                    whiteSpace: "nowrap",
                    letterSpacing: "-0.02em",
                  }}
                >
                  {timeLabel(nowMinute).replace(" ", "")}
                </em>
                <span
                  style={{
                    position: "static",
                    flex: "0 0 7px",
                    width: 7,
                    height: 7,
                    marginLeft: -4,
                    borderRadius: "50%",
                    background: "#e5483b",
                  }}
                />
                <i
                  aria-hidden="true"
                  style={{ flex: 1, height: 1, background: "#e5483b" }}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
