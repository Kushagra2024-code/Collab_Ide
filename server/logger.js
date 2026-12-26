import pino from 'pino';

const defaultLevel = process.env.NODE_ENV === 'test' ? 'silent' : 'info';

const logger = pino({
  level: process.env.LOG_LEVEL || defaultLevel,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'password',
      'passwordHash',
      'token',
      'inviteCode',
      '*.password',
      '*.passwordHash',
      '*.token',
      '*.inviteCode'
    ],
    censor: '[REDACTED]'
  },
  base: {
    service: 'collab-ide'
  },
  timestamp: pino.stdTimeFunctions.isoTime
});

export default logger;
