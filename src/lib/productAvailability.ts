import { Bundle } from '../types';

export interface AvailabilityStatus {
  isAvailable: boolean;
  statusLabel: string;
  badgeBg: string;
  badgeText: string;
  badgeBorder: string;
  reason?: string;
  timeRemaining?: string;
  startsIn?: string;
}

/**
 * Format 24-hour time "11:00" or "15:00" to readable 12-hour "11:00 AM" or "3:00 PM"
 */
export function formatTime12H(timeStr?: string | null): string {
  if (!timeStr) return '';
  const parts = timeStr.trim().split(':');
  if (parts.length < 2) return timeStr;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(h)) return timeStr;
  const period = h >= 12 ? 'PM' : 'AM';
  const displayH = h % 12 === 0 ? 12 : h % 12;
  const displayM = isNaN(m) ? '00' : m < 10 ? `0${m}` : `${m}`;
  return `${displayH}:${displayM} ${period}`;
}

/**
 * Gets current hour, minute and total minutes in Nairobi, Kenya timezone (Africa/Nairobi, UTC+3)
 */
export function getNairobiTime(now: Date = new Date()): {
  hours: number;
  minutes: number;
  totalMinutes: number;
  timeString12H: string;
} {
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Nairobi',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    const hourPart = parts.find((p) => p.type === 'hour')?.value || '0';
    const minutePart = parts.find((p) => p.type === 'minute')?.value || '0';
    const hours = parseInt(hourPart, 10);
    const minutes = parseInt(minutePart, 10);
    return {
      hours,
      minutes,
      totalMinutes: hours * 60 + minutes,
      timeString12H: formatTime12H(`${hourPart}:${minutePart}`),
    };
  } catch {
    // Standard UTC+3 fallback for Nairobi time
    const utcHours = now.getUTCHours();
    const utcMinutes = now.getUTCMinutes();
    const nairobiHours = (utcHours + 3) % 24;
    return {
      hours: nairobiHours,
      minutes: utcMinutes,
      totalMinutes: nairobiHours * 60 + utcMinutes,
      timeString12H: formatTime12H(`${nairobiHours}:${utcMinutes}`),
    };
  }
}

/**
 * Checks whether a product/bundle is currently available for purchase
 * strictly using Nairobi time (Kenya, UTC+3)
 * based on its availabilityType:
 * - 'always': 24/7 available
 * - 'daily_window': daily recurring unavailable window (e.g. unavailable 11:00 AM to 3:00 PM, available outside it)
 * - 'custom': specific date/time calendar window (availableFrom to availableUntil)
 */
export function checkProductAvailability(bundle: Bundle, now: Date = new Date()): AvailabilityStatus {
  // If explicitly disabled by admin
  if (bundle.active === false) {
    return {
      isAvailable: false,
      statusLabel: 'Inactive',
      badgeBg: 'bg-gray-100',
      badgeText: 'text-gray-600',
      badgeBorder: 'border-gray-300',
      reason: 'This product has been temporarily disabled by the administrator.',
    };
  }

  const type = bundle.availabilityType || 'always';

  // 1. Always available 24/7
  if (type === 'always') {
    return {
      isAvailable: true,
      statusLabel: 'Available 24/7',
      badgeBg: 'bg-emerald-50',
      badgeText: 'text-emerald-700',
      badgeBorder: 'border-emerald-200',
    };
  }

  // 2. DAILY RECURRING UNAVAILABILITY WINDOW (using Nairobi time, Kenya)
  // When that time reaches (e.g. 11.00am to 3.00pm Nairobi time), product is unavailable.
  // When that time ends, product becomes available again, repeating daily.
  if (
    type === 'daily_window' ||
    (bundle.dailyUnavailableStart && bundle.dailyUnavailableEnd)
  ) {
    const unavStart = bundle.dailyUnavailableStart || '11:00';
    const unavEnd = bundle.dailyUnavailableEnd || '15:00';
    const [startH, startM] = unavStart.split(':').map((v) => parseInt(v, 10));
    const [endH, endM] = unavEnd.split(':').map((v) => parseInt(v, 10));

    // Calculate current minutes using strict Nairobi timezone
    const nairobi = getNairobiTime(now);
    const currentM = nairobi.totalMinutes;

    const startMins = (isNaN(startH) ? 11 : startH) * 60 + (isNaN(startM) ? 0 : startM);
    const endMins = (isNaN(endH) ? 15 : endH) * 60 + (isNaN(endM) ? 0 : endM);

    const startDisplay = formatTime12H(unavStart);
    const endDisplay = formatTime12H(unavEnd);

    let isCurrentlyUnavailable = false;
    let minsUntilAvailable = 0;

    if (startMins <= endMins) {
      // Normal daytime window, e.g. 11:00 to 15:00 (11:00 AM to 3:00 PM)
      if (currentM >= startMins && currentM < endMins) {
        isCurrentlyUnavailable = true;
        minsUntilAvailable = endMins - currentM;
      }
    } else {
      // Overnight window, e.g. 22:00 to 06:00 (10:00 PM to 6:00 AM)
      if (currentM >= startMins || currentM < endMins) {
        isCurrentlyUnavailable = true;
        minsUntilAvailable = currentM >= startMins ? (24 * 60 - currentM + endMins) : (endMins - currentM);
      }
    }

    if (isCurrentlyUnavailable) {
      const hoursLeft = Math.floor(minsUntilAvailable / 60);
      const minsLeft = minsUntilAvailable % 60;
      const timeLeftStr = hoursLeft > 0 ? `${hoursLeft}h ${minsLeft}m` : `${minsLeft}m`;

      return {
        isAvailable: false,
        statusLabel: `Unavailable until ${endDisplay}`,
        badgeBg: 'bg-red-50',
        badgeText: 'text-red-700',
        badgeBorder: 'border-red-200',
        reason: `This product is unavailable daily between ${startDisplay} and ${endDisplay} (Nairobi time, Kenya). It will automatically become available again at ${endDisplay} (in ${timeLeftStr}). Repeating daily.`,
        timeRemaining: timeLeftStr,
      };
    } else {
      return {
        isAvailable: true,
        statusLabel: `Available (Unavailable ${startDisplay}-${endDisplay})`,
        badgeBg: 'bg-emerald-50',
        badgeText: 'text-emerald-700',
        badgeBorder: 'border-emerald-200',
        reason: `Currently available. Scheduled daily unavailable window: ${startDisplay} to ${endDisplay} (Nairobi time).`,
      };
    }
  }

  // 3. Custom calendar date/time range
  const currentTime = now.getTime();

  if (bundle.availableFrom) {
    const fromTime = new Date(bundle.availableFrom).getTime();
    if (!isNaN(fromTime) && currentTime < fromTime) {
      const diffMs = fromTime - currentTime;
      const hours = Math.floor(diffMs / (1000 * 60 * 60));
      const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
      const startsIn = hours > 24 
        ? `${Math.floor(hours / 24)}d ${hours % 24}h`
        : hours > 0 ? `${hours}h ${mins}m` : `${Math.max(1, mins)}m`;

      return {
        isAvailable: false,
        statusLabel: `Opens in ${startsIn}`,
        badgeBg: 'bg-amber-50',
        badgeText: 'text-amber-800',
        badgeBorder: 'border-amber-200',
        reason: `Product will be available starting ${new Date(bundle.availableFrom).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' })} (Nairobi time).`,
        startsIn,
      };
    }
  }

  if (bundle.availableUntil) {
    const untilTime = new Date(bundle.availableUntil).getTime();
    if (!isNaN(untilTime) && currentTime > untilTime) {
      return {
        isAvailable: false,
        statusLabel: 'Time Expired',
        badgeBg: 'bg-red-50',
        badgeText: 'text-red-700',
        badgeBorder: 'border-red-200',
        reason: `This product's availability time ended on ${new Date(bundle.availableUntil).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' })}. It can no longer be purchased.`,
      };
    }

    const diffMs = untilTime - currentTime;
    const hours = Math.floor(diffMs / (1000 * 60 * 60));
    const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
    const timeRemaining = hours > 24 
      ? `${Math.floor(hours / 24)}d ${hours % 24}h left`
      : hours > 0 ? `${hours}h ${mins}m left` : `${Math.max(1, mins)}m left`;

    return {
      isAvailable: true,
      statusLabel: timeRemaining,
      badgeBg: 'bg-emerald-50',
      badgeText: 'text-emerald-700',
      badgeBorder: 'border-emerald-200',
      timeRemaining,
    };
  }

  return {
    isAvailable: true,
    statusLabel: 'Available Now',
    badgeBg: 'bg-emerald-50',
    badgeText: 'text-emerald-700',
    badgeBorder: 'border-emerald-200',
  };
}
