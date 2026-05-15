const { createClient } = require('@supabase/supabase-js');
const ws = require('ws');

// Lazy singleton – created on first use so the module can be required
// without crashing when env vars are not yet loaded.
let _client = null;

function getClient() {
  if (!_client) {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set in .env');
    }
    _client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
      realtime: { transport: ws },
    });
  }
  return _client;
}

// Proxy so callers can write `supabase.from(...)` without change
module.exports = new Proxy(
  {},
  {
    get(_target, prop) {
      return getClient()[prop];
    },
  }
);
