export type StaffShiftWindow = { startMinute: number; endMinute: number };
export type StaffShiftsMap = Record<string, StaffShiftWindow[]>;

export function subtractBusyFromShifts(shiftWindows: StaffShiftWindow[], busyWindows: StaffShiftWindow[]): StaffShiftWindow[] {
  const normalizedBusy = busyWindows
    .map(({ startMinute, endMinute }) => ({
      startMinute: Math.max(0, Math.min(1440, Math.floor(startMinute))),
      endMinute: Math.max(0, Math.min(1440, Math.ceil(endMinute))),
    }))
    .filter(({ startMinute, endMinute }) => endMinute > startMinute)
    .sort((left, right) => left.startMinute - right.startMinute);
  const mergedBusy: StaffShiftWindow[] = [];
  for (const window of normalizedBusy) {
    const previous = mergedBusy[mergedBusy.length - 1];
    if (previous && window.startMinute <= previous.endMinute) {
      previous.endMinute = Math.max(previous.endMinute, window.endMinute);
    } else {
      mergedBusy.push({ ...window });
    }
  }

  return shiftWindows.flatMap(({ startMinute, endMinute }) => {
    let remaining: StaffShiftWindow[] = [{
      startMinute: Math.max(0, Math.min(1440, Math.floor(startMinute))),
      endMinute: Math.max(0, Math.min(1440, Math.ceil(endMinute))),
    }];
    if (remaining[0].endMinute <= remaining[0].startMinute) return [];
    for (const busy of mergedBusy) {
      remaining = remaining.flatMap((window) => {
        if (busy.endMinute <= window.startMinute || busy.startMinute >= window.endMinute) return [window];
        return [
          ...(busy.startMinute > window.startMinute ? [{ startMinute: window.startMinute, endMinute: busy.startMinute }] : []),
          ...(busy.endMinute < window.endMinute ? [{ startMinute: busy.endMinute, endMinute: window.endMinute }] : []),
        ];
      });
    }
    return remaining;
  });
}

function torontoDayOfWeek(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay();
}

export function buildWeeklyShiftsForDate(date: string): StaffShiftsMap {
  const day = torontoDayOfWeek(date);
  const hours = (startHour: number, endHour: number): StaffShiftWindow[] => [
    { startMinute: startHour * 60, endMinute: endHour * 60 },
  ];

  return {
    Jenny:
      day === 1 ? hours(8, 19) :
      day >= 2 && day <= 5 ? hours(8, 12) :
      day === 6 ? hours(8, 10) :
      day === 0 ? hours(8, 12) : [],
    Melika:
      day === 2 || day === 4 || day === 5 ? hours(12, 18) : [],
    Nana:
      day === 3 || day === 4 || day === 5 ? hours(12, 18) : [],
    "Option 1": hours(10, 18),
    "Option 2":
      day >= 2 && day <= 5 ? hours(12, 18) :
      day === 6 ? hours(10, 18) :
      day === 0 ? hours(9, 11) : [],
  };
}
