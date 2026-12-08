export type StaffShiftWindow = { startMinute: number; endMinute: number };
export type StaffShiftsMap = Record<string, StaffShiftWindow[]>;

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
