import nodemailer from 'nodemailer';

// Two ways to send: the Brevo HTTPS API (when BREVO_API_KEY is set) or SMTP. Some hosts,
// e.g. Render's free plan, block outbound SMTP ports, so the HTTPS API is used there.
const useBrevo = () => Boolean(process.env.BREVO_API_KEY);

export const mailConfigured = () => useBrevo() || Boolean(process.env.SMTP_HOST);

// "Pure Pool <office@example.com>" or "office@example.com" -> { name?, email }
const parseSender = (value) => {
  const match = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(value || '');
  if (match)
    return { ...(match[1] ? { name: match[1].replace(/^"|"$/g, '') } : {}), email: match[2] };
  return { email: (value || '').trim() };
};

async function sendWithBrevo(to, subject, text) {
  const sender = parseSender(
    process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER,
  );
  if (!sender.email) throw Error('MAIL_FROM (verified Brevo sender) not configured');
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ sender, to: [{ email: to }], subject, textContent: text }),
    // Same idea as the SMTP timeouts below: a slow provider must not hold a request open.
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const err = Error(`Brevo responded ${response.status}`);
    err.name = 'BrevoError';
    throw err;
  }
  return response.json().catch(() => ({}));
}

export async function sendMail(to, subject, text) {
  if (useBrevo()) return sendWithBrevo(to, subject, text);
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
// whether the provider accepted the message. In development without a mail provider the
// message is written to the console so flows can still be tested locally.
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
    console.error(
      `[mail] delivery failed (${error.name}${error.message ? `: ${error.message}` : ''})`,
    );
    return false;
  }
}
