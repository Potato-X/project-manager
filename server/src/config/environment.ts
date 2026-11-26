export interface Environment {
  NODE_ENV: 'development' | 'test' | 'production';
  HOST: string;
  PORT: number;
  CORS_ORIGINS: string[];
}

export function validateEnvironment(
  input: Record<string, unknown>,
): Record<string, unknown> & Environment {
  const nodeEnv = input.NODE_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(String(nodeEnv))) {
    throw new Error('NODE_ENV must be development, test, or production.');
  }

  const rawPort = String(input.PORT ?? 3000);
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const host = String(input.HOST ?? '127.0.0.1').trim();
  if (!host) {
    throw new Error('HOST must not be empty.');
  }

  const origins = String(
    input.CORS_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173',
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    throw new Error('CORS_ORIGINS must contain at least one HTTP or HTTPS origin.');
  }

  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error('CORS_ORIGINS must contain valid HTTP or HTTPS origins.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) {
      throw new Error('CORS_ORIGINS must contain origins without paths or trailing slashes.');
    }
  }

  return {
    ...input,
    NODE_ENV: nodeEnv as Environment['NODE_ENV'],
    HOST: host,
    PORT: port,
    CORS_ORIGINS: [...new Set(origins)],
  };
}
