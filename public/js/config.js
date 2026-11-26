/* Frontend settings. Loaded before the page scripts. */
window.KAUNTA_CONFIG = {
  API: '/api',              // where the Kaunta API lives (same server by default)
  GOOGLE_CLIENT_ID: '',     // paste your Google OAuth "Web application" client ID here to switch Google sign-in on
  DASHBOARD: 'dashboard.html' // where to go after signing in (the dashboard page comes next)
};

/* KSafe(text): the only text a person should ever see for an error. Server messages are already safe; this is the
   second lock for everything else, so a browser error ("Cannot read properties of undefined"), a database or
   network detail, or a stack trace can never reach the screen. Normal sentences pass through unchanged. */
window.KSafe = function (text, fallback) {
  var t = text === null || text === undefined ? '' : String(text);
  if (!t) return t;
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(t)) return 'We could not reach the server. Check your connection and try again.';
  var internal = /cannot read propert|cannot set propert|is not a function|is not defined|is not iterable|is not a constructor|\b(undefined|NaN)\b|unexpected (token|end|identifier)|in JSON|JSON\.parse|\b(TypeError|ReferenceError|SyntaxError|RangeError)\b|\bat [\w.<>$ ]+ \(|\.js:\d+|node_modules|\bSQL|postgres|\bpg_|relation "|column "|violates|duplicate key|syntax error at|constraint|ECONN|ETIMEDOUT|ENOTFOUND|\bstack\b/i;
  if (t.length > 300 || internal.test(t)) return fallback || 'Something went wrong. Please try again.';
  return t;
};
