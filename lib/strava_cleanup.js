// TEMPORARY — remove together with the POST /internal/strava-cleanup route in
// server.js once the one-off Strava revocation has been run.
//
// Revokes every stored Strava authorization (deauthorize) and, on success,
// clears only the local Strava credential columns. No other column or table
// is touched. Tokens are never logged or returned.

const DELAY_MS = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function statusFromError(e) {
  // lib/strava.js errors look like "Strava refresh falhou (401): ..."; take only the status.
  const m = /\((\d{3})\)/.exec(String((e && e.message) || ''));
  return m ? Number(m[1]) : null;
}

async function runStravaCleanup(db, strava) {
  const users = db.prepare(
    `SELECT id, name, email, strava_athlete_id, strava_access_token, strava_refresh_token, strava_token_expires_at
       FROM users
      WHERE strava_athlete_id IS NOT NULL OR strava_access_token IS NOT NULL OR strava_refresh_token IS NOT NULL
      ORDER BY id`
  ).all();

  const clear = db.prepare(
    'UPDATE users SET strava_athlete_id = NULL, strava_access_token = NULL, strava_refresh_token = NULL, strava_token_expires_at = NULL WHERE id = ?'
  );

  const results = [];
  let ok = 0;
  let failed = 0;

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    const base = {
      user_id: u.id,
      name: u.name,
      email: u.email,
      strava_athlete_id: u.strava_athlete_id == null ? null : String(u.strava_athlete_id),
    };

    // No token at all, only a leftover athlete id: nothing to revoke remotely,
    // so just clear the local id.
    if (!u.strava_access_token && !u.strava_refresh_token) {
      clear.run(u.id);
      ok++;
      results.push({ ...base, result: 'ok', note: 'no_token_local_cleared' });
      continue;
    }

    if (i > 0) await sleep(DELAY_MS);

    let token = u.strava_access_token;
    if (u.strava_refresh_token) {
      try {
        // Reuses the existing refresh logic: renews (and persists) when the
        // access token is missing or expires in under 60 seconds.
        token = await strava.ensureValidToken(db, u);
      } catch (e) {
        const status = statusFromError(e);
        console.error(`strava-cleanup: refresh failed user_id=${u.id} status=${status}`);
        failed++;
        results.push({ ...base, result: 'error', http_status: status, detail: `refresh_failed:${status == null ? 'unknown' : status}` });
        continue;
      }
      await sleep(DELAY_MS);
    }

    try {
      const resp = await fetch('https://www.strava.com/oauth/deauthorize', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
      if (resp.status === 200) {
        clear.run(u.id);
        ok++;
        results.push({ ...base, result: 'ok' });
      } else {
        console.error(`strava-cleanup: deauthorize failed user_id=${u.id} status=${resp.status}`);
        failed++;
        results.push({ ...base, result: 'error', http_status: resp.status, detail: 'deauthorize_failed' });
      }
    } catch (e) {
      console.error(`strava-cleanup: network error user_id=${u.id}`);
      failed++;
      results.push({ ...base, result: 'error', http_status: null, detail: 'network_error' });
    }
  }

  return { total: users.length, ok, failed, results };
}

module.exports = { runStravaCleanup };
