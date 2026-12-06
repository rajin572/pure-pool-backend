import nodemailer from 'nodemailer';

export const mailConfigured = () => Boolean(process.env.SMTP_HOST);

export async function sendMail(to, subject, text) {
  if (!process.env.SMTP_HOST) throw Error('SMTP not configured');
  const t = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    // nodemailer waits up to 2 min (connect) / 10 min (socket) by default; a stalled
    // SMTP server must not hold an API request open that long.
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
  return t.sendMail({ to, from: process.env.SMTP_FROM || process.env.SMTP_USER, subject, text });
}

// Best-effort delivery for transactional mail (codes, reminders). Never throws; returns
// whether the provider accepted the message. In development without SMTP the message is
// written to the console so flows can still be tested locally.
export async function deliverMail(to, subject, text) {
  if (!mailConfigured()) {
    if ((process.env.NODE_ENV || 'development') === 'development')
      console.warn(`[mail:dev] to=${to} subject="${subject}"\n${text}`);
    return false;
  }
  try {
    await sendMail(to, subject, text);
    return true;
  } catch (error) {
    console.error(`[mail] delivery failed (${error.name})`);
    return false;
  }
}
