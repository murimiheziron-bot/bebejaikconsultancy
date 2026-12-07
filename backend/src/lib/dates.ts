/** Business timezone is Africa/Nairobi (UTC+3, no DST). Due dates are calendar dates in EAT. */
export const todayEat = (now = new Date()) => new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
export const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
export const parseDateOnly = (s: string) => new Date(`${s}T00:00:00.000Z`);
export const addDaysEat = (days: number) => dateOnly(new Date(Date.now() + 3 * 3600_000 + days * 86400_000));
