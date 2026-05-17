const { readFileSync } = require('fs');
const { join } = require('path');

// Load .env file
const envFile = join(__dirname, '.env');
const envVars = {};
try {
  const lines = readFileSync(envFile, 'utf-8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx > 0) envVars[trimmed.slice(0, idx)] = trimmed.slice(idx + 1);
  }
} catch {}

module.exports = {
  apps: [{
    name: 'markus-signal',
    script: 'dist/server.js',
    cwd: __dirname,
    env: {
      NODE_ENV: 'production',
      ...envVars,
    },
    max_memory_restart: '256M',
    log_date_format: 'YYYY-MM-DD HH:mm:ss',
  }],
};
