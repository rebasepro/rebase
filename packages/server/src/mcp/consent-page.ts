/**
 * The one screen a person sees in the whole OAuth flow.
 *
 * Self-contained HTML with no build step, no framework and no external asset.
 * It is served by the backend, which may be running with no frontend deployed
 * at all — a `runtimeMode: managed` API pod has no bundle to link a stylesheet
 * out of — and a consent screen that renders unstyled or half-loaded is one
 * people click through without reading.
 *
 * What it must get right, in order of how badly it goes wrong:
 *
 *  1. **Name the client, and make clear it is not us.** The single most common
 *     OAuth phishing shape is a consent screen that looks like the provider's
 *     own login and mentions the third party in small print. The client's name
 *     is attacker-controlled — anyone may register — so it is escaped, length-
 *     capped, and always rendered as a quoted, untrusted string.
 *  2. **Say what is being granted in words**, not scope identifiers. `data:read`
 *     means nothing to the person deciding.
 *  3. **Say what is NOT being granted.** The interesting property of this
 *     integration is that the grant cannot exceed the user's own access, and
 *     stating it is what makes the decision an informed one.
 *
 *  4. **Promise only what the system keeps.** This screen briefly said "You can
 *     revoke this at any time" while nothing user-facing could revoke anything.
 *     It says it again now that `DELETE ${basePath}/oauth/grants/:clientId`
 *     exists — and says *where*, because "at any time" with no route to it is
 *     the sentence that makes saying yes feel safe while meaning nothing.
 *  5. **Never post the password anywhere but the existing login endpoint.**
 *     The form below sends credentials to `${basePath}/auth/login` and nowhere
 *     else; this file's own endpoint receives only the resulting session token.
 *  6. **Say where the code goes.** Registration is open by default and the
 *     client name is the registrant's to choose, so "“Claude” wants access"
 *     can be anyone. The redirect host cannot, and the page names it.
 *  7. **Let every account that can sign in consent.** An account with a second
 *     factor finishes here through the existing MFA routes. Someone already
 *     signed in to this app's own frontend in this browser — with Google,
 *     GitHub, an email link or a password — consents as that account (see
 *     `refreshUrl`). An account with only a social sign-in and no session here
 *     is told how to get a password, rather than shown an error it cannot act
 *     on.
 *  8. **Refuse to be framed.** See {@link consentPageHeaders} — a consent screen
 *     that can be iframed is a consent screen an attacker can have clicked.
 */

export interface ConsentPageParams {
    clientName: string;
    scope: string;
    scopeDescriptions: { scope: string; description: string }[];
    /** The signed authorization request, posted back untouched. */
    requestToken: string;
    /** The existing auth endpoint the sign-in form posts to. */
    loginUrl: string;
    /**
     * The existing MFA routes (`POST /auth/mfa/challenge` and
     * `/auth/mfa/challenge/verify`). An account with a verified factor answers
     * the login with `MFA_REQUIRED` and a pending token; the page opens a
     * challenge with it and posts the code, which is where that account's
     * session is minted. Without this step such an account could never consent.
     */
    mfaChallengeUrl: string;
    mfaVerifyUrl: string;
    /**
     * The existing `POST /auth/refresh`. When this app's own frontend keeps a
     * session in this browser (the SDK's `corabase_auth` in `localStorage`, on
     * this same origin), the page offers to consent as that account: on
     * Allow — never before, and never without the press — it uses the
     * session's access token, or renews it here when it has expired and
     * hands the renewed pair back to the frontend's storage. This is how an
     * account that signs in with Google or GitHub consents without a
     * password: the Corabase Cloud console and its connector share an origin.
     */
    refreshUrl?: string;
    /**
     * Where the authorization code goes once the person allows.
     *
     * The client's name is free text anyone may register, so it proves nothing;
     * the redirect URI is the one fact on this screen an attacker cannot make
     * look like someone else's without owning that host. It is shown, as a
     * host, with a plain statement that this server has not verified it.
     */
    redirectUri: string;
    /** Where the decision is posted. */
    decisionUrl: string;
    /** The canonical resource, shown so the user can see which person this is. */
    resource: string;
    /**
     * A per-response nonce for the inline script.
     *
     * The page carries its own behaviour inline — it has no build step and no
     * asset host to load from — so a CSP that forbids inline script would
     * forbid the page. A nonce keeps the policy strict for everything the page
     * did NOT emit, which is the part an injection would need.
     */
    nonce: string;
}

/**
 * The headers a consent screen must carry.
 *
 * `frame-ancestors 'none'` and `X-Frame-Options` are the ones that matter, and
 * they were missing. A consent screen is the single page in an OAuth flow that
 * must not be frameable: an attacker who can iframe it, make it transparent and
 * float a button under the user's cursor gets "Allow" pressed for a client they
 * registered — clickjacking, with the prize being the victim's data. The user
 * sees nothing, because the page they consented on was never visible.
 *
 * The rest follows from what the page is. `no-store`, because the HTML embeds a
 * signed authorization request. `no-referrer`, so the `client_id` and `state`
 * in this URL do not travel to whatever the redirect target loads. `form-action
 * 'self'`, so an injection cannot repoint the form at its own collector.
 */
/**
 * The `form-action` source for where Allow and Deny end up.
 *
 * The page posts to this origin, which answers 302 to the client's
 * `redirect_uri` — and Chrome holds a redirect after a form submission to the
 * submitting page's `form-action` too. With `'self'` alone the decision was
 * made, the code issued, and the browser refused to follow it home: no client
 * on another origin (claude.ai, an IDE on a loopback port) could ever finish
 * connecting. The redirect URI here is the one the client registered, already
 * checked by `/authorize`, so naming exactly its origin widens nothing else.
 * A custom scheme (`cursor://…`) has no origin; its scheme is the source.
 */
export function formActionSource(redirectUri: string): string | undefined {
    try {
        const url = new URL(redirectUri);
        if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
        return /^[a-z][a-z0-9+.-]*:$/i.test(url.protocol) ? url.protocol : undefined;
    } catch {
        return undefined;
    }
}

export function consentPageHeaders(nonce: string, redirectUri?: string): Record<string, string> {
    const redirectSource = redirectUri ? formActionSource(redirectUri) : undefined;
    return {
        "Content-Type": "text/html; charset=utf-8",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": [
            "default-src 'none'",
            `script-src 'nonce-${nonce}'`,
            "style-src 'unsafe-inline'",
            // The sign-in form posts to this origin's own login endpoint.
            "connect-src 'self'",
            // The decision posts here, then redirects to the client.
            `form-action 'self'${redirectSource ? ` ${redirectSource}` : ""}`,
            "frame-ancestors 'none'",
            "base-uri 'none'"
        ].join("; "),
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
    };
}

export function renderConsentPage(params: ConsentPageParams): string {
    const clientName = escapeHtml(params.clientName.slice(0, 120));
    const resource = escapeHtml(params.resource);
    const destination = describeRedirect(params.redirectUri);
    const permissions = params.scopeDescriptions
        .map(s => `<li><strong>${escapeHtml(s.description)}</strong></li>`)
        .join("");

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Authorize ${clientName}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9; --card: #ffffff; --ink: #16181d; --muted: #5b6472;
    --line: #e3e6ea; --accent: #2f6df6; --danger: #b42318;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1115; --card:#171a21; --ink:#e9ecf1; --muted:#9aa4b2; --line:#262b34; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    background: var(--bg); color: var(--ink);
    font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    width: 100%; max-width: 460px; background: var(--card);
    border: 1px solid var(--line); border-radius: 14px; padding: 28px;
  }
  h1 { font-size: 19px; margin: 0 0 6px; letter-spacing: -0.01em; }
  .resource { color: var(--muted); font-size: 13px; margin: 0 0 20px; word-break: break-all; }
  ul { margin: 0 0 8px; padding-left: 20px; }
  li { margin: 6px 0; }
  li strong { font-weight: 550; }
  .limits {
    margin: 18px 0 22px; padding: 12px 14px; border-radius: 9px;
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 22%, transparent);
    font-size: 13.5px; color: var(--muted);
  }
  label { display: block; font-size: 13px; color: var(--muted); margin: 12px 0 5px; }
  input[type=email], input[type=password] {
    width: 100%; padding: 9px 11px; border-radius: 8px;
    border: 1px solid var(--line); background: var(--bg); color: var(--ink); font: inherit;
  }
  .row { display: flex; gap: 10px; margin-top: 22px; }
  button {
    flex: 1; padding: 10px 14px; border-radius: 8px; font: inherit; font-weight: 550; cursor: pointer;
    border: 1px solid var(--line); background: transparent; color: var(--ink);
  }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button[disabled] { opacity: .55; cursor: progress; }
  button.link { flex: none; padding: 0; border: 0; color: var(--accent); font-weight: 500; font-size: 13px; }
  .error { color: var(--danger); font-size: 13px; margin-top: 12px; min-height: 1em; }
  .who { font-size: 13px; color: var(--muted); margin-top: 4px; }
  .destination {
    margin: 0 0 18px; padding: 12px 14px; border-radius: 9px; font-size: 13.5px;
    border: 1px solid var(--line); background: var(--bg); word-break: break-all;
  }
  .destination strong { font-size: 15px; color: var(--ink); }
  .destination span { display: block; color: var(--muted); margin-top: 4px; word-break: normal; }
  .note { font-size: 12.5px; color: var(--muted); margin: 14px 0 0; }
  input[inputmode=text] {
    width: 100%; padding: 9px 11px; border-radius: 8px; letter-spacing: .08em;
    border: 1px solid var(--line); background: var(--bg); color: var(--ink); font: inherit;
  }
</style>
</head>
<body>
<main class="card">
  <h1>&ldquo;${clientName}&rdquo; wants access to your account</h1>
  <p class="resource">${resource}</p>

  <p class="destination">
    After you allow, you will be sent back to <strong>${escapeHtml(destination.label)}</strong>
    <span>${escapeHtml(destination.note)}</span>
  </p>

  <p style="margin:0 0 8px">If you allow it, this application will be able to:</p>
  <ul>${permissions}</ul>

  <div class="limits">
    It will act <strong>as you</strong>, and can never see more than you can:
    every row it reads is filtered by the same permissions that apply when you
    use this application yourself. You can disconnect it later, which stops it
    renewing its access.
  </div>

  <form id="consent" method="post" action="${escapeAttr(params.decisionUrl)}">
    <input type="hidden" name="request_token" value="${escapeAttr(params.requestToken)}">
    <input type="hidden" name="session_token" id="session_token" value="">
    <input type="hidden" name="decision" id="decision" value="allow">

    <div id="current" hidden>
      <p class="who">Signed in on this site as <strong id="current_email"></strong>. Allow uses this account.</p>
      <button type="button" class="link" id="other">Use another account</button>
    </div>
    <div id="signin">
      <label for="email">Email</label>
      <input type="email" id="email" name="email" autocomplete="username" required>
      <label for="password">Password</label>
      <input type="password" id="password" name="password" autocomplete="current-password" required>
      <p class="note">Signed in to this app with Google, GitHub or an email link before? This screen
      needs a password. Use &ldquo;Forgot password&rdquo; on the app's sign-in screen to set one, then
      come back.</p>
    </div>
    <div id="mfa" hidden>
      <label for="mfa_code">Code from your authenticator app, or a recovery code</label>
      <input type="text" id="mfa_code" name="mfa_code" inputmode="text" autocomplete="one-time-code">
    </div>
    <p class="who" id="who" hidden></p>

    <div class="row">
      <button type="button" id="deny">Deny</button>
      <button type="submit" class="primary" id="allow">Allow</button>
    </div>
    <p class="error" id="error"></p>
  </form>
</main>

<script nonce="${escapeAttr(params.nonce)}">
(function () {
  var form = document.getElementById("consent");
  var email = document.getElementById("email");
  var password = document.getElementById("password");
  var signin = document.getElementById("signin");
  var mfa = document.getElementById("mfa");
  var mfaCode = document.getElementById("mfa_code");
  var sessionToken = document.getElementById("session_token");
  var decision = document.getElementById("decision");
  var error = document.getElementById("error");
  var allow = document.getElementById("allow");
  var current = document.getElementById("current");
  var currentEmail = document.getElementById("current_email");
  var refreshUrl = ${JSON.stringify(params.refreshUrl ?? "")};

  // The session this app's own frontend keeps in this browser, if any: the
  // SDK's "corabase_auth" ("rebase_auth" from an SDK before the rename), on this same origin. Shown by its email; used only
  // when the person presses Allow, and sent nowhere but this server.
  var stored = null;
  try {
    var raw = refreshUrl && typeof localStorage !== "undefined" ? JSON.parse(localStorage.getItem("corabase_auth") || localStorage.getItem("rebase_auth") || "null") : null;
    if (raw && typeof raw.accessToken === "string" && raw.user && typeof raw.user.email === "string") stored = raw;
  } catch (e) {
    stored = null;
  }
  function useStored(on) {
    current.hidden = !on;
    signin.hidden = on;
    email.required = !on;
    password.required = !on;
  }
  if (stored) {
    currentEmail.textContent = stored.user.email;
    useStored(true);
  }
  document.getElementById("other").addEventListener("click", function () {
    stored = null;
    useStored(false);
    email.focus();
  });

  // Set once the password was accepted and the account answered MFA_REQUIRED.
  var mfaToken = null;
  var factorId = null;
  var challengeId = null;

  document.getElementById("deny").addEventListener("click", function () {
    decision.value = "deny";
    // The credential fields are required, and a denial must not be blocked by
    // them: refusing is the one answer that should never need a credential.
    email.required = false;
    password.required = false;
    mfaCode.required = false;
    form.submit();
  });

  // The words to show for a failed answer. The canonical envelope is
  // { error: { message, code } }; the flat spellings are what an OAuth-style
  // body or a deployment's transformed auth response may carry instead.
  function messageOf(r, fallback) {
    var b = r.body;
    if (b && b.error && typeof b.error === "object" && typeof b.error.message === "string") return b.error.message;
    if (b && typeof b.error_description === "string") return b.error_description;
    if (b && typeof b.message === "string") return b.message;
    if (b && typeof b.error === "string") return b.error;
    return fallback + (r.status ? " (HTTP " + r.status + ")." : ".");
  }
  function codeOf(r) {
    var b = r.body;
    return (b && b.error && typeof b.error === "object" && b.error.code) || null;
  }
  function failure(message) {
    var err = new Error(message);
    err.shown = true;
    return err;
  }

  // A body that is not JSON (a proxy's HTML error page) is a failure with no
  // message, not a parse error to print.
  function post(url, body, bearer) {
    var headers = { "Content-Type": "application/json" };
    if (bearer) headers.Authorization = "Bearer " + bearer;
    return fetch(url, { method: "POST", headers: headers, body: JSON.stringify(body) })
      .then(function (res) {
        return res.json().then(
          function (b) { return { ok: res.ok, status: res.status, body: b }; },
          function () { return { ok: res.ok, status: res.status, body: null }; }
        );
      });
  }

  // buildAuthResponse returns { user, tokens: { accessToken } }. The flatter
  // spellings are fallbacks rather than guesses: the response passes through
  // applyTransformHook, so a deployment can legitimately reshape it.
  //
  // No backticks anywhere in this script: it lives inside a template literal,
  // and one would end the string early.
  function sessionFrom(r) {
    var tokens = (r.body && r.body.tokens) || {};
    return tokens.accessToken || (r.body && (r.body.accessToken || r.body.access_token)) || null;
  }

  function finish(token) {
    sessionToken.value = token;
    form.submit();
  }

  function openChallenge() {
    return post(${JSON.stringify(params.mfaChallengeUrl)}, { factorId: factorId }, mfaToken).then(function (r) {
      if (!r.ok || !r.body || !r.body.challengeId) throw failure(messageOf(r, "Could not start the second step"));
      challengeId = r.body.challengeId;
    });
  }

  function signIn() {
    // The password goes to the EXISTING login endpoint and nowhere else. This
    // page never posts it to the OAuth surface, which sees only the resulting
    // session token.
    return post(${JSON.stringify(params.loginUrl)}, { email: email.value, password: password.value }).then(function (r) {
      var token = sessionFrom(r);
      if (r.ok && token) return finish(token);

      var details = r.body && r.body.error && r.body.error.details;
      if (codeOf(r) === "MFA_REQUIRED" && details && details.mfaToken) {
        var factors = details.factors || [];
        var factor = null;
        for (var i = 0; i < factors.length; i++) {
          if (factors[i].factorType === "totp") { factor = factors[i]; break; }
        }
        factor = factor || factors[0];
        if (!factor) throw failure("This account needs a second factor, but has none this screen can use.");
        mfaToken = details.mfaToken;
        factorId = factor.id;
        return openChallenge().then(function () {
          signin.hidden = true;
          email.required = false;
          password.required = false;
          mfa.hidden = false;
          mfaCode.required = true;
          allow.textContent = "Verify and allow";
          mfaCode.focus();
        });
      }
      throw failure(messageOf(r, "Sign-in failed"));
    });
  }

  // The stored session's access token, renewed first when it has expired or
  // is about to. A renewal rotates the refresh token, so the new pair goes
  // back where the frontend reads it; otherwise its next refresh would spend
  // the old one and sign it out.
  function storedSession() {
    if (typeof stored.expiresAt === "number" && stored.expiresAt > Date.now() + 30000) {
      return Promise.resolve(stored.accessToken);
    }
    if (!stored.refreshToken) {
      return Promise.reject(failure("Your session on this site has ended. Sign in below."));
    }
    return post(refreshUrl, { refreshToken: stored.refreshToken }).then(function (r) {
      var token = sessionFrom(r);
      var tokens = (r.body && r.body.tokens) || {};
      if (!r.ok || !token) throw failure("Your session on this site has ended. Sign in below.");
      var renewed = {
        accessToken: token,
        refreshToken: tokens.refreshToken || stored.refreshToken,
        expiresAt: tokens.accessTokenExpiresAt,
        user: stored.user
      };
      try { localStorage.setItem("corabase_auth", JSON.stringify(renewed)); localStorage.removeItem("rebase_auth"); } catch (e) { /* the consent still stands */ }
      return token;
    });
  }

  function verifyCode() {
    var code = String(mfaCode.value || "").trim();
    return post(${JSON.stringify(params.mfaVerifyUrl)}, { challengeId: challengeId, code: code }, mfaToken).then(function (r) {
      var token = sessionFrom(r);
      if (r.ok && token) return finish(token);
      var message = messageOf(r, "Verification failed");
      var errorCode = codeOf(r);
      // A spent or expired challenge cannot take another guess; open a fresh
      // one so the person can simply type the next code.
      if (errorCode === "CHALLENGE_EXHAUSTED" || errorCode === "INVALID_CHALLENGE") {
        return openChallenge().then(function () { throw failure(message + " Enter a new code."); });
      }
      throw failure(message);
    });
  }

  form.addEventListener("submit", function (event) {
    if (decision.value === "deny") return;
    if (sessionToken.value) return;      // already signed in; let it post

    event.preventDefault();
    error.textContent = "";
    allow.disabled = true;

    (mfaToken ? verifyCode() : stored ? storedSession().then(finish) : signIn())
      .then(function () { allow.disabled = false; })
      .catch(function (err) {
        allow.disabled = false;
        // A stored session that cannot be used falls back to signing in here.
        if (stored) {
          stored = null;
          useStored(false);
        }
        error.textContent = (err && err.shown && err.message) || "Sign-in failed.";
      });
  });
})();
</script>
</body>
</html>`;
}

/**
 * What to call the redirect target on the consent screen.
 *
 * The host, not the whole URI: a path is the registrant's to dress up
 * ("/claude/official/callback"), the host is what they must own. A loopback
 * redirect is a native client on this person's own machine; a private-use
 * scheme (`com.example.app:/cb`) has no host, so it is shown whole.
 */
export function describeRedirect(redirectUri: string): { label: string; note: string } {
    const unverified = "This server has not verified that this address belongs to the application named above. Allow only if you recognise it.";
    let url: URL;
    try {
        url = new URL(redirectUri);
    } catch {
        return { label: redirectUri.slice(0, 200), note: unverified };
    }
    if (url.protocol === "http:" || url.protocol === "https:") {
        const host = url.host;
        if (url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1" || url.hostname === "localhost") {
            return { label: `${host} (this computer)`, note: "An application running on this computer receives the access. It is not verified by this server." };
        }
        return { label: host, note: unverified };
    }
    return { label: redirectUri.slice(0, 200), note: unverified };
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Escape for an attribute value.
 *
 * Same as {@link escapeHtml} today, kept separate because the two have
 * different jobs and the attribute one must never be relaxed — a client name
 * containing a quote would otherwise close the attribute and open an event
 * handler.
 */
function escapeAttr(value: string): string {
    return escapeHtml(value);
}
