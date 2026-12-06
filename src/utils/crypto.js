import crypto from 'node:crypto';

export const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
