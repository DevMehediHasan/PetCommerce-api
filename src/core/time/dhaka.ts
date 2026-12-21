const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar date in Bangladesh (UTC+6, no DST) as YYYY-MM-DD. */
export const dhakaDate = (date: Date) => formatter.format(date);
