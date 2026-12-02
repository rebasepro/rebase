---
sourceHash: e374acd04649e3cf
title: Authentifizierung
sidebar_label: Authentifizierung
description: Konfigurieren Sie JWT-Authentifizierung, OAuth-Provider, SMTP-E-Mail, Bot-Schutz und die Users-Tabelle im Corabase-Backend.
---

Authentifizierung umfasst drei Seiten, da es sich um drei Aufgaben handelt. Diese hier behandelt die **Konfiguration**: Was in den `auth`-Block und in die Umgebung gehört.

- [Endpunkte und Tokens](/docs/backend/auth-endpoints/) — die Routen, die das Backend bereitstellt, die Antwortstrukturen, MFA, der Datenbankkontext, den eine Policy sieht, JWKS und Service-Keys.
- [Benutzerdefinierte Auth-Adapter](/docs/backend/auth-adapters/) — Ersetzen des integrierten Providers durch Clerk, Firebase Auth oder Ihre eigene Lösung.

## Übersicht

Corabase enthält ein vollständiges Backend-Authentifizierungssystem:

- **JWT-Tokens** — Access- und Refresh-Token-Flow mit konfigurierbarer Gültigkeitsdauer
- **OAuth-Provider** — Google, LinkedIn, GitHub, Microsoft, Apple und mehr
- **SMTP-E-Mail** — Abläufe für Passwort-Zurücksetzung und E-Mail-Verifizierung
- **Auth-Hooks** — Lifecycle-Hooks für Benutzererstellung und mehr
- **Benutzerdefinierte Auth-Adapter** — Binden Sie Firebase Auth, Auth0, Clerk oder beliebige externe Provider an
- **Service-Key** — Statischer Schlüssel für Server-zu-Server-Authentifizierung
- **Automatisches Bootstrapping** — Außerhalb der Produktion erhält der erste Benutzer automatisch die Administratorrolle; ein produktives Deployment benennt seinen Administrator über `CORABASE_ADMIN_EMAIL` / `CORABASE_ADMIN_PASSWORD`

## Konfiguration

:::note[Wo dies hingehört]
**Managed Runtime:** Umgebung — `JWT_SECRET`, `AUTH_*`, `SMTP_*`, `CAPTCHA_*` und die Provider-Paare `*_CLIENT_ID` / `*_CLIENT_SECRET`, eines für jeden der zwölf Provider ([die Schreibweisen](#die-umgebungsvariablen-schreibweisen); Apples Konfiguration besteht aus vier Keys, keinem Paar). Die Users-Tabelle ist das aus `backend/schema/index.ts` exportierte [`defineAuthTable`](#die-users-tabelle).
**Keine Managed-Route:** `auth.hooks`. Dies sind Funktionen; ejecten Sie, um sie zu übergeben.
**Ejected:** `initializeCorabaseBackend({ auth })` in `backend/src/index.ts`.
:::

Der `auth`-Block in `initializeCorabaseBackend` steuert die gesamte Backend-Authentifizierung:

```typescript no-verify
const backend = await initializeCorabaseBackend({
    // ...
    auth: {
        jwtSecret: env.JWT_SECRET,           // Required — signing secret
        accessExpiresIn: "1h",               // Access token lifetime (default: 1h)
        refreshExpiresIn: "30d",             // Refresh token lifetime (default: 30d)
        serviceKey: env.CORABASE_SERVICE_KEY,  // Optional — for server-to-server calls
        allowRegistration: true,             // Allow new signups (default: false)

        // OAuth providers
        google: env.GOOGLE_CLIENT_ID
            ? { clientId: env.GOOGLE_CLIENT_ID }
            : undefined,

        // SMTP email (for password reset, email verification)
        email: env.SMTP_HOST
            ? {
                from: env.SMTP_FROM || `${env.APP_NAME} <noreply@example.com>`,
                smtp: {
                    host: env.SMTP_HOST,
                    port: env.SMTP_PORT,              // 587 for TLS, 465 for SSL
                    secure: env.SMTP_SECURE,           // true for port 465
                    auth: env.SMTP_USER
                        ? { user: env.SMTP_USER, pass: env.SMTP_PASS! }
                        : undefined,
                    name: env.SMTP_NAME,               // Optional EHLO/HELO hostname
                    timeoutMs: 30_000,                 // Connect, greeting and silence limit (the default)
                },
                appName: env.APP_NAME,
                logoUrl: env.EMAIL_LOGO_URL,           // Logo shown atop the default templates
                resetPasswordUrl: env.FRONTEND_URL,    // URL for password reset page
            }
            : undefined,

        // Lifecycle hooks
        hooks: {
            afterUserCreate: async (user) => {
                console.log(`New user registered: ${user.email}`);
            }
        }
    }
});
```

### Der `auth`-Block im Detail

| Key | Typ | Standard | Funktion |
|-----|------|---------|--------------|
| `jwtSecret` | `string` | — | HS256-Signierschlüssel. In der Produktion erforderlich |
| `signingKeys` | `JwtSigningKeyConfig[]` | — | Asymmetrische Signierschlüssel — siehe [Asymmetrische Tokens und JWKS](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) |
| `activeKid` | `string` | first key | Welcher der `signingKeys` neue Tokens ausstellt |
| `accessExpiresIn` | `string` | `1h` | Gültigkeitsdauer des Access-Tokens |
| `refreshExpiresIn` | `string` | `30d` | Gültigkeitsdauer des Refresh-Tokens. Gleitend: Jede Rotation erneuert sie, dies bestimmt also, wie lange eine Session bei **Inaktivität** überdauert. Die Runtime übergibt `JWT_REFRESH_EXPIRES_IN`, standardmäßig ebenfalls `30d`. Browser begrenzen das Refresh-Cookie auf 400 Tage, ein höherer Wert bringt im Cookie-Modus also keinen Vorteil |
| `refreshTokenReuseIntervalSeconds` | `number` | `10` | Wie lange ein rotierter Refresh-Token noch ein Geschwistertoken seiner Session ausstellen darf, damit ein Client, der eine Refresh-Antwort verloren hat, nicht abgemeldet wird |
| `refreshTokenReuse` | `"reject" \| "revoke-session"` | `"reject"` | Was geschieht, wenn ein Refresh-Token nach diesem Zeitfenster vorgelegt wird. `"reject"` weist ihn ab (`TOKEN_ALREADY_USED`) und protokolliert dies, während die Session bestehen bleibt: Dies ist keine Wiederverwendungserkennung (Reuse Detection), da derjenige, der zuerst aktualisiert hat, die Session behält. `"revoke-session"` beendet bei einem solchen Replay die gesamte Anmeldung (`SESSION_REVOKED`), so wie es GoTrue tut, und der Inhaber muss sich erneut anmelden. `AUTH_REFRESH_TOKEN_REUSE` |
| `requireAuth` | `boolean` | `true` | Eine Session für die Data-API voraussetzen |
| `allowRegistration` | `boolean` | `false` | Öffnet `POST /api/auth/register`. Außerhalb der Produktion wird der erste Benutzer bei leerer Tabelle in jedem Fall zugelassen; in der Produktion wird der Admin mit `CORABASE_ADMIN_EMAIL` benannt |
| `disableSelfRegistration` | `boolean` | `false` | Kill-Switch: Schließt auch das Bootstrap-Fenster für den ersten Benutzer, das `allowRegistration: false` offen lässt |
| `allowAnonymous` | `boolean` | `false` | Aktiviert `POST /api/auth/anonymous`. Bewusst nicht von `allowRegistration` abhängig — eine öffentliche Read-Mostly-App benötigt möglicherweise Sessions ohne Konten. Die Umwandlung eines Gasts in ein Konto (`POST /api/auth/anonymous/link`) ist eine Registrierung und erfordert zusätzlich `allowRegistration` — sowie weiterhin aktiviertes `allowAnonymous`: Ist es deaktiviert, werden auch bereits angemeldete Gäste abgewiesen, sodass keiner zu einem Konto werden kann (`403 ANONYMOUS_AUTH_DISABLED`) |
| `allowUserLookup` | `boolean` | `false` | Stellt `POST /api/auth/find-user` für Einladungsabläufe per E-Mail bereit |
| `captcha` | `CaptchaConfig` | — | Bot-Schutz für die Routen, die E-Mails versenden — siehe [Bot-Schutz](#bot-schutz) |
| `defaultRole` | `string` | — | Rolle, die einem neu registrierten Benutzer zugewiesen wird, wenn keine angegeben ist. Sie darf weder `admin` sein noch eine deklarierte Rolle, die einen Scope der Admin-Ebene enthält: Der Boot-Vorgang verweigert beides |
| `serviceKey` | `string` | — | Statischer Schlüssel für Server-zu-Server-Aufrufe — siehe [Service-Key-Authentifizierung](/docs/backend/auth-endpoints/#service-key-authentication) |
| `email` | `EmailConfig` | — | SMTP für Passwort-Zurücksetzung, Verifizierung, Einladungen und Magic Links |
| `magicLink` | `boolean` | `false` | Passwortlose E-Mail-Anmeldung aktivieren. Erfordert konfiguriertes `email`; andernfalls antworten die Routen mit `503 EMAIL_NOT_CONFIGURED` |
| `emailOtp` | `boolean` | `false` | Sechsstellige Anmeldecodes per E-Mail aktivieren — siehe [Einmalcodes](#einmalcodes-per-e-mail). Gleiche E-Mail-Voraussetzung |
| `deviceLogin` | `{ verificationUrl: string }` | — | Ermöglicht einem Terminal oder einem anderen Gerät ohne Browser, sich über einen solchen anzumelden — siehe [Geräte-Anmeldung](/docs/backend/device-sign-in/). Erfordert eine SQL-Datenbank |
| `magicLinkCreatesUsers` | `boolean` | `false` | Passwortlose Registrierung: Eine Magic-Link- oder E-Mail-Code-Anfrage für eine Adresse ohne Konto erstellt eines (ohne Passwort, unbestätigt, bis der Link oder Code verwendet wird), solange `allowRegistration` aktiv ist. Führt `beforeUserCreate` und die Standardrolle aus. Deaktiviert erstellen diese Anfragen nichts und antworten bei einer unbekannten Adresse genauso wie bei einer bekannten. `AUTH_MAGIC_LINK_CREATES_USERS` |
| `requireEmailVerification` | `boolean` | `false` | Passwort-Anmeldung verweigern, bis die Adresse bestätigt ist, und Registrierung im Confirm-First-Modus — siehe [E-Mail-Verifizierung](/docs/backend/email-verification/). Erfordert `email`; der Boot verweigert den Start ohne |
| `cookieAuth` | `CookieAuthConfig \| false` | on | Liefert den Refresh-Token als `httpOnly` `Secure` `SameSite`-Cookie anstelle im JSON-Body aus; `false` gibt ihn im Body zurück — siehe unten |
| `providers` | `OAuthProvider[]` | `[]` | Das kanonische OAuth-Array; die benannten Provider-Felder werden darin aufgelöst |
| `allowedRedirectUris` | `string[]` | — | Schränkt ein, welche Redirect-URIs die OAuth-Routen akzeptieren |
| `hooks` | `AuthHooks` | — | `beforeUserCreate`, `afterUserCreate`, `afterUserDelete`, … |

#### Refresh-Tokens in einem `httpOnly`-Cookie

```typescript no-verify
auth: { cookieAuth: { sameSite: "Lax" } }
```

Der Refresh-Token ist das langlebige Authentifizierungsmerkmal, und im Body kann jedes XSS auf der Seite ihn auslesen. `cookieAuth` hält ihn in einem Cookie, auf das Page-Skripte keinen Zugriff haben: standardmäßig aktiv, sofern nicht anders konfiguriert, immer in der Runtime und seit Version 0.30 in `initializeCorabaseBackend`.
Der **Access**-Token verbleibt im Body für den `Authorization`-Header. Eine Anfrage mit `x-corabase-auth-flow: json` erhält den Refresh-Token im Body; bei `cookieAuth: false` gilt dies für jede Anfrage, und ein Browser-Client benötigt `authFlowMode: "json"`.

Zwei Voraussetzungen müssen erfüllt sein, da die Anmeldung sonst fehlschlägt anstatt kontrolliert zurückzufallen: Client-Fetches zu den Auth-Endpunkten benötigen `credentials: "include"`, und CORS muss Credentials erlauben — was eine explizite Origin-Liste bedeutet, niemals `origin: "*"`.
`AUTH_COOKIE_SAME_SITE` ist die Umgebungsvariablen-Schreibweise von `sameSite` und `AUTH_COOKIE_SECURE` die von `secure`.

Das Cookie trägt das Flag `Secure`, sofern Sie es nicht deaktivieren, und keine Eigenschaft der Anfrage kann dies ändern: Aus dem Anfrageprotokoll gelesen, welches hinter einem TLS-terminierenden Proxy `http` ist, würde der Token im Klartext übertragen. `AUTH_COOKIE_SECURE=false` ist der einzige Ausweg für ein Deployment, das über reines HTTP betrieben wird (eine LAN-Adresse, eine Appliance), und gibt beim Booten eine Warnung aus. `http://localhost` benötigt dies nicht.

| Key | Standard | |
|-----|---------|--|
| `cookieName` | `__rb_refresh` | |
| `domain` | aktuelle Domain | |
| `path` | `/` | |
| `sameSite` | `Lax` | `None` ist nur für ein echtes Cross-Site-Frontend gedacht |
| `secure` | `true` | Standardmäßig sicher; `AUTH_COOKIE_SECURE=false` für reines HTTP |

:::caution[Tabellen-Hooks werden für Auth-Benutzer nicht ausgelöst]
Benutzererstellung und -aktualisierungen über das Auth-System — Registrierung, Admin-Benutzerverwaltung und OAuth — schreiben **direkt** in den Benutzerspeicher und umgehen die Save-Pipeline der Tabelle. Ein `beforeSave`/`afterSave`/`beforeDelete`/`afterDelete`-Hook auf der Users-Tabelle wird für diese Pfade **nicht** ausgeführt. Verwenden Sie für Nebeneffekte wie das Bereitstellen eines persönlichen Teams bei der Registrierung die Auth-Lifecycle-Hooks (`afterUserCreate`, `beforeUserCreate`, `afterUserDelete`, …), die den vollständig befüllten Benutzerdatensatz erhalten.

OAuth führt dieselben Hooks wie die anderen Anmeldungen aus: `beforeLogin` (mit der Adresse des Providers und `"oauth"`), `beforeUserCreate`, wenn die Anmeldung das Konto erstellt, `afterUserCreate` und `onAuthenticated`. `onAuthenticated` wird auch bei einem Token-Refresh (`"refresh"`), einem Passwort-Reset (`"password-reset"`) und einem zweiten Faktor (`"mfa"`) ausgelöst. `beforeLogin` wird bei einem Refresh nicht ausgeführt, da dies keine Neuanmeldung ist. Um ein Konto zu sperren, das bereits angemeldet ist, deaktivieren Sie es mit `PUT /api/admin/users/:uid { disabled: true }`: Dies verweigert jede Anmeldung und jeden Refresh und beendet jede aktive Session und jeden Token, den es hält.

`beforeEmailChange(user, newEmail)` wird ausgeführt, wenn ein angemeldeter Benutzer beantragt, sein Konto auf eine andere Adresse zu übertragen. Eine Adressregel, die Sie bei der Registrierung in `beforeUserCreate` durchsetzen (z. B. nur die eigene Domain), gehört auch hierher, da sich ein Mitglied sonst mit einer zulässigen Adresse registrieren und anschließend zu einer beliebigen anderen wechseln könnte.

Ein Hook, der die Aktion verweigert (`beforeUserCreate`, `beforeLogin`, `beforeUserDelete`, `beforeEmailChange`), wirft einen Fehler. Der Aufrufer erhält `400 HOOK_REJECTED` mit der Meldung des Fehlers oder dem Status, den der Fehler mitführt: ein `ApiError` oder ein beliebiger Fehler mit einem 4xx-`status`.
:::

### Bot-Schutz

Rate Limiting beschränkt einen einzelnen Aufrufer. Tausend Adressen, die jeweils eine einzige Anfrage senden, erreichen nie ein fensterbasiertes Limit pro IP — und `/auth/register`, `/auth/forgot-password` sowie `/auth/magic-link` versenden alle E-Mails, sodass die Zeche für ein ungeschütztes Formular mit der Reputation Ihrer Absenderdomain bezahlt wird.

```ts
auth: {
    captcha: {
        enabled: true,
        provider: "turnstile",              // or "hcaptcha"
        secret: process.env.CAPTCHA_SECRET
    }
}
```

Oder über die Umgebungsvariablen, wie es bei einem Managed-Deployment üblich ist:

```bash
CAPTCHA_PROVIDER=turnstile
CAPTCHA_SECRET=...
CAPTCHA_ROUTES=register,forgotPassword,magicLink,emailOtp   # optional; this is the default
```

Der Client sendet das Token des Widgets als `captchaToken` im JSON-Body oder im widget-eigenen Header `cf-turnstile-response` / `h-captcha-response`. Beide werden akzeptiert; setzen Sie `tokenField`, um einen anderen Body-Schlüssel zu verwenden.

**`login` ist standardmäßig nicht geschützt.** Eine Challenge bei jeder Anmeldung belastet jeden echten Benutzer, und gegen Credential Stuffing sind der Rate Limiter und die Kontosperrung da. Fügen Sie es zu `routes` hinzu, wenn Sie es wünschen.

`POST /auth/anonymous/link`, bei dem ein Gast eine E-Mail und ein Passwort erhält, gilt als Registrierung: Es erfordert die `register`-Challenge und führt `beforeUserCreate` aus, genau wie `/auth/register`. Die Gastanmeldung selbst (`POST /auth/anonymous`) erfordert keine Challenge.

#### Fail-Closed-Verhalten

Kann der Provider nicht erreicht werden, schlägt die Verifizierung fehl und die Anfrage wird abgewiesen. Ein Angreifer, der in der Lage wäre, einen solchen Ausfall herbeizuführen, könnte den Schutz andernfalls abschalten — was eine Challenge unter keinen Umständen zulassen darf.

Der Preis dafür ist, dass ein Ausfall des Providers Registrierungen blockiert. Dies ist laut, sichtbar und lässt sich durch Entfernen eines Konfigurationsschlüssels rückgängig machen — ein weitaus besseres Fehlerszenario als ein stiller Ausfall, der erst bemerkt wird, wenn die Mail-Domain auf einer Blocklist landet.

#### Eine Fehlkonfiguration verhindert den Start

`enabled: true` ohne Provider, mit einem unbekannten Provider oder ohne Secret verhindert den Start. Eine Challenge, die stillschweigend fehlt, während die Konfiguration ihr Vorhandensein vorgibt, ist der eine Fehler, der keinesfalls auftreten darf.

Dem Aufrufer wird lediglich mitgeteilt, dass die Challenge fehlgeschlagen ist — niemals, ob das Token fehlte, fehlerhaft war, bereits verwendet wurde oder nicht verifiziert werden konnte. Welcher Grund vorlag, wird protokolliert, denn Details an ein Skript zu verraten, hieße, ihm Hinweise für den nächsten Versuch zu geben.

### E-Mail in der Entwicklung

Ohne `SMTP_HOST` können Auth-E-Mails nirgendwohin gesendet werden. Anstatt die Anfrage abzuweisen, fängt ein Entwicklungsserver die Nachricht ab und gibt die Links in der Konsole aus:

```
⚠️  No SMTP is configured, so auth email is being captured here instead of sent.
ℹ️  [email] Sign in to Acme → you@example.com
             http://localhost:5173/auth/magic-link?token=…
```

Folgen Sie dem Link, und der Ablauf wird auf der Seite abgeschlossen, die diesen Pfad bedient: Das CMS bedient `/reset-password`, `/verify-email`, `/confirm-email-change` und `/auth/magic-link` eines Magic Links; ein anderes Frontend benötigt für jeden Pfad eine eigene Seite (siehe [Magic Links](/docs/sdk/authentication/#magic-links) des SDKs). Am Token ändert sich nichts — er wird exakt so generiert, gespeichert und validiert wie bei einem echten Posteingang; lediglich die Zustellung unterscheidet sich.

Dies ist aktiv, sobald alle drei Bedingungen erfüllt sind, und es gibt keine Einstellung, die dies ändert:

- `SMTP_HOST` ist nicht gesetzt — ein konfigurierter Mailserver hat immer Vorrang;
- `NODE_ENV` ist nicht `production`. Eine abgefangene E-Mail zum Zurücksetzen des Passworts enthält einen funktionierenden Reset-Token, daher ist der Erfassungspuffer ein Anmeldedatenspeicher und darf in der Produktion keinesfalls existieren;
- `FRONTEND_URL` ist eine absolute `http(s)`-URL, da der per E-Mail gesendete Link sonst keine Basis hat und ungültig wäre.

Wenn eine dieser Bedingungen nicht zutrifft, antworten `POST /auth/magic-link` und `POST /auth/forgot-password` wie bisher mit `503 EMAIL_NOT_CONFIGURED`. Setzen Sie in der Produktion `SMTP_HOST` (oder `auth.email.sendEmail`), um E-Mails tatsächlich zu versenden.

#### Abgefangene E-Mails ohne Terminal lesen

Das Protokoll nützt nur jemandem, der es aktiv beobachtet. Ein Server in Docker, ein zweites Fenster oder eine weggescrollte Zeile führen dazu, dass ein ausgegebener Link verloren geht — daher wird dieselbe Erfassung auch über HTTP bereitgestellt:

```
GET    /api/admin/dev/emails      → { enabled: true, messages: [ … ] }
DELETE /api/admin/dev/emails      → empties the mailbox
```

Jede Nachricht enthält `to`, `subject`, `at`, die `html`- und `text`-Teile sowie `links` — die absoluten URLs aus dem Nachrichtentext in Dokumentenreihenfolge, also genau den Teil, den man tatsächlich benötigt.

Dies erfordert den Scope `users:write` über dasselbe Gateway, das auch Cron, Logs und Backups nutzen, und antwortet mit `501 DEV_MAILBOX_UNAVAILABLE`, wenn nichts bereitzustellen ist — bei konfiguriertem SMTP wurden E-Mails zugestellt statt zwischengespeichert. `NODE_ENV=production` verweigert dies unabhängig von anderen Einstellungen: Der Inhalt dieser Nachrichten stellt ein funktionierendes Login dar.

### Einmalcodes per E-Mail

Ein Magic Link öffnet die Session auf dem Gerät, auf dem sich das E-Mail-Postfach befindet. Auf einem Laptop ist das das richtige Gerät, überall sonst jedoch das falsche — auf einem Fernseher, einem Terminal, einem zweiten Browser oder einem Kiosk. Ein Code überbrückt diese Lücke, da eine Person ihn manuell übertragen kann.

```ts
auth: {
    emailOtp: true,   // or AUTH_EMAIL_OTP=true
    email: { /* … */ }
}
```

```ts
await corabase.auth.sendEmailOtp("someone@example.com");
// …the person reads six digits out of their inbox…
const { user } = await corabase.auth.verifyEmailOtp("someone@example.com", "384102");
```

Die Adresse wird zusammen mit dem Code erneut gesendet, und das ist kein bloßer Komfort. Gespeichert wird ein Hash aus der Adresse *und* dem Code zusammen, sodass ein Rateversuch ein Versuch gegen ein bestimmtes Konto ist — nicht gegen jedes Konto in der Tabelle gleichzeitig, was eine reine Code-Suche aus einer Million Möglichkeiten machen würde.

Was sechs Ziffern sonst noch sicher macht:

- **Zehn Minuten** Gültigkeit und einmalige Verwendung.
- **Fünf Verifizierungsversuche pro Adresse und Zeitfenster**, bezogen auf die Adresse und nicht auf die IP des Aufrufers: Eine IP kann vom Angreifer gewechselt werden, das angegriffene Konto jedoch nicht. Die Zähler befinden sich dort, wo der Rate-Limit-Speicher des Deployments liegt — standardmäßig pro Replik, geteilt bei `CORABASE_RATE_LIMIT_STORE=sql`.
- **Gleichmäßig verteilte Ziffern**, erzeugt über `randomInt` statt über einen Modulo von Zufallsbytes.
- `POST /auth/otp` antwortet bei einer Adresse ohne Konto identisch, sodass der Endpunkt nicht verwendet werden kann, um herauszufinden, ob jemand Kunde ist.

Das Auslesen eines Codes aus dem Posteingang verifiziert die Adresse, sodass eine erfolgreiche Anmeldung diese als verifiziert markiert — genau wie das Aufrufen eines Magic Links. Bei einem Konto, das noch nicht verifiziert war, entfernt dieser erste Nachweis zudem alles, was bisher niemand verifiziert hat: das Passwort, jede verknüpfte Identität, deren Provider die Adresse nicht verifiziert hat, und jedes Anmeldedatenmerkmal, das vorab für das Konto erstellt wurde. Siehe [Konto-Verknüpfung über Anmeldemethoden hinweg](#konto-verknüpfung-über-anmeldemethoden-hinweg).

### Standard-E-Mails mit Branding versehen

Die integrierten Vorlagen für Passwort-Zurücksetzung, Verifizierung, Einladung, Begrüßung, Magic Links und E-Mail-Änderung rendern ein Logo über der Karte. Es stammt aus `email.logoUrl`:

```ts
email: {
    // …
    appName: "Acme",
    logoUrl: "https://acme.example/logo.png"   // 48×48, absolute https URL
}
```

Es muss sich um ein **PNG oder JPG unter einer absoluten `http(s)`-URL** handeln. E-Mail-Clients unterstützen kein SVG und blockieren `data:`-URIs, zudem wird das Bild vom Client des Empfängers und nicht von Ihrem Server abgerufen — ein relativer Pfad, ein Data-URI oder eine lokale Datei zeigt daher gar kein Logo anstelle eines fehlerhaften Bildes an. `appName` wird als `alt`-Text verwendet, sodass ein Client mit deaktivierten Bildern dennoch den Namen anzeigt.

Der Fallback ist bewusst asymmetrisch gewählt. `appName` fällt auf `Corabase` zurück, das Logo fällt jedoch nur dann auf das Corabase-Signet zurück, solange die Installation sich **nicht** umbenannt hat. Wenn Sie `appName` auf einen anderen Wert setzen, erhalten Sie kein Logo, bis Sie `logoUrl` konfigurieren — andernfalls würden Benutzer von Acme ein Corabase-Signet in einer von der Acme-Domain signierten E-Mail erhalten.

Wenn Sie eine Vorlage über `email.templates` ersetzen, gilt dies alles nicht: Ihre Funktion steuert den gesamten Body. `templates.emailChange(confirmUrl, user, newEmail)` ist der Link, der an die neue Adresse gesendet wird, wenn ein Benutzer diese ändert, und `templates.emailChangeNotice(user, newEmail)` die Benachrichtigung an die alte Adresse; `user.email` ist in beiden Fällen die aktuelle Adresse.

### OAuth-Provider

Jeder OAuth-Provider wird mindestens mit einer `clientId` konfiguriert. Einige Provider erfordern ein `clientSecret`:

```typescript
auth: {
    google:    { clientId: "..." },
    linkedin:  { clientId: "...", clientSecret: "..." },
    github:    { clientId: "...", clientSecret: "..." },
    microsoft: { clientId: "...", clientSecret: "...", tenantId: "..." },
    apple:     { clientId: "...", bundleIds: ["..."], teamId: "...", keyId: "...", privateKey: "..." },
    facebook:  { clientId: "...", clientSecret: "..." },
    twitter:   { clientId: "...", clientSecret: "..." },
    discord:   { clientId: "...", clientSecret: "..." },
    gitlab:    { clientId: "...", clientSecret: "..." },
    bitbucket: { clientId: "...", clientSecret: "..." },
    slack:     { clientId: "...", clientSecret: "..." },
    spotify:   { clientId: "...", clientSecret: "..." },
}
```

`gitlab` akzeptiert zudem eine optionale `baseUrl` für eine selbstgehostete GitLab-Instanz.

#### Die Umgebungsvariablen-Schreibweisen

Ein Managed- oder Bundle-Deployment verfügt über keinen `auth`-Block im Code — es konfiguriert den Server vollständig über die Umgebung. Daher besitzt jeder oben genannte Provider ein Paar aus `<PROVIDER>_CLIENT_ID` / `<PROVIDER>_CLIENT_SECRET`, und beide Teile müssen gesetzt sein, damit der Provider überhaupt konfiguriert wird:

```bash
DISCORD_CLIENT_ID=…
DISCORD_CLIENT_SECRET=…
```

`GET /api/auth/config` führt `discord` anschließend in `enabledProviders` auf, worüber sich überprüfen lässt, ob ein Paar übernommen wurde.

Google wird allein durch `GOOGLE_CLIENT_ID` konfiguriert: Der ID-Token-Flow benötigt kein Secret, daher ist `GOOGLE_CLIENT_SECRET` optional.

Apple verwendet kein Client-Secret: Corabase signiert ein ES256-JWT pro Austausch. Es benötigt `APPLE_TEAM_ID`, `APPLE_KEY_ID` und `APPLE_PRIVATE_KEY` (den Inhalt der `.p8`-Datei inklusive Zeilenumbrüchen) sowie `APPLE_CLIENT_ID` (die Services-ID fürs Web), `APPLE_BUNDLE_IDS` (kommagetrennte IDs Ihrer nativen iOS- und macOS-Apps) oder beides. Die Services-ID ist öffentlich, daher stellt `/auth/config` sie für das **Mit Apple anmelden** des Admins bereit.

Zwei Optionen besitzen keine Umgebungsvariablen-Entsprechung und erfordern den `auth`-Block (also ein ejected oder per Code konfiguriertes Backend): `microsoft.tenantId`, was andernfalls standardmäßig auf `common` gesetzt ist und jeden Entra-Tenant akzeptiert (bei jedem Tenant gilt eine Adresse erst dann als verifiziert, wenn die App-Registrierung den Claim `xms_edov` ausgibt), sowie `gitlab.baseUrl` für eine selbstgehostete Instanz.

Jedes benannte Feld wird beim Start in `auth.providers` aufgelöst, welches das kanonische Array und der Erweiterungspunkt für alles ist, was die benannten Felder nicht abdecken. Einträge werden mit den `create*Provider`-Factories erstellt, und beide Formen werden zusammengeführt — benannte Felder werden nach expliziten Einträgen angehängt:

```typescript no-verify
import { createGoogleProvider, createGitHubProvider } from "@corabase/server";

auth: {
    providers: [
        createGoogleProvider({ clientId: "…", clientSecret: "…" }),
        createGitHubProvider({ clientId: "…", clientSecret: "…" })
    ]
}
```

#### Einschränken der Redirect-URIs

```typescript no-verify
auth: { allowedRedirectUris: ["https://admin.example.com/"] }
```

Wird dies nicht konfiguriert, ist die einzige Prüfung bei einem OAuth-Redirect der Abgleich der registrierten URIs des Providers — was **jede** auf diesem OAuth-Client registrierte URI autorisiert, einschließlich des `localhost`-Eintrags, den jemand für die Entwicklung hinzugefügt hat, und des Staging-Hosts, den niemand entfernt hat. Die Auflistung der Origins, die dieses Backend tatsächlich bedient, schränkt dies auf diese ein. URIs werden anhand von Origin plus Pfad verglichen; Query-Parameter, Fragmente und ein abschließender Schrägstrich werden ignoriert.

### Konto-Verknüpfung über Anmeldemethoden hinweg

Was geschieht, wenn sich jemand mit E-Mail/Passwort als `ada@example.com` registriert und später bei einem Google-Konto mit derselben Adresse auf „Mit Google anmelden“ klickt? Corabase **verknüpft beide zu einem einzigen Konto**, jedoch nur, wenn der Provider bestätigt, dass die E-Mail-Adresse verifiziert ist. Es wird niemals stillschweigend ein zweites Konto für dieselbe Adresse erstellt.

Bei `POST /api/auth/<provider>` gilt folgende Auflösungsreihenfolge:

1. **Bekannte Provider-Identität**: Hat sich genau diese Provider-Identität bereits zuvor angemeldet, wird dieser Benutzer zurückgegeben. Die E-Mail-Adresse wird nicht herangezogen.
2. **Bestehendes Konto mit derselben E-Mail, Provider hat die E-Mail verifiziert**: Die Identität wird verknüpft und der Benutzer angemeldet. Ein Konto, zwei Zugangswege. Ein unbestätigtes Konto wird zuerst verifiziert (siehe unten).
3. **Bestehendes Konto mit derselben E-Mail, Provider hat sie nicht verifiziert**: Abgewiesen mit `403 EMAIL_NOT_VERIFIED` und dem `details.reason` `provider-email-unverified`. Es wird nichts erstellt oder geändert.
4. **Kein Konto mit dieser E-Mail vorhanden**: Ein neues Konto wird erstellt, verifiziert, falls der Provider die E-Mail verifiziert hat.

Schritt 3 ist der sicherheitskritische Fall. Würde eine unbestätigte Provider-E-Mail für eine Verknüpfung ausreichen, könnte jeder, der einen Provider dazu bringt, eine fremde Adresse auszugeben, das entsprechende Corabase-Konto übernehmen. Google bestätigt `email_verified` bei echten Google-Konten immer, daher ist Schritt 2 der reguläre Pfad für Google-Logins; Schritt 3 fängt vor allem Provider ab, bei denen Benutzer eine beliebige unbestätigte Adresse angeben können.

Auch der Zustand des Kontos ist entscheidend. Nichts überprüft die Adresse, die `POST /auth/register` übergeben wird; jeder könnte also die Adresse einer anderen Person mit einem Passwort registrieren oder sich darüber über einen Provider anmelden, der nicht dafür bürgt, und abwarten. Das Verknüpfen der Google-Anmeldung des eigentlichen Eigentümers mit diesem Konto darf den Zugangsweg der anderen Person nicht bestehen lassen.

Ein Provider, der die Adresse bestätigt hat, ein Verifizierungslink, ein Magic Link, ein E-Mail-Code oder ein Passwort-Reset weisen alle die Inhaberschaft der Adresse nach und verifizieren das Konto. Bei einem Konto, das noch nicht verifiziert war, entfernt dieser erste Nachweis das Passwort (ein Reset setzt das neue) und jede verknüpfte Identität, deren Provider diese Adresse nicht verifiziert hat, und beendet jede Session, bevor das Konto als verifiziert markiert wird: Ein von niemandem verifiziertes Passwort ist nach der ersten Google-Anmeldung verschwunden. Zudem widerruft dies jeden [persönlichen API-Key](/docs/backend/api-keys/#personal-keys) des Kontos, entfernt jeden MFA-Faktor samt Wiederherstellungscodes und bricht eine ausstehende Adressänderung ab. Jedes dieser Elemente hätte vor dem Erscheinen des eigentlichen Eigentümers aus einer Session des Kontos heraus erstellt worden sein können und hätte diese Session überdauert: ein Schlüssel, der im Namen des Kontos agiert, ein Faktor, den nur sein Ersteller beantworten kann, ein Bestätigungslink, der das Konto in ein anderes Postfach überträgt.

Ein Verifizierungslink behält das bei, was die Person, die ihm folgt, ebenfalls nachweist: eine aktive Session des Kontos oder dessen Passwort. Siehe [E-Mail-Verifizierung](/docs/backend/email-verification/). Konten, die von einem Administrator mit `POST /api/admin/users` erstellt wurden, werden bereits im Status „verifiziert“ gespeichert, sodass ein Eingeladener „Mit Google anmelden“ sofort nutzen kann. Ein benutzerdefiniertes Auth-Repository ohne `unlinkUserIdentity` verweigert einen solchen Nachweis mit `409 UNVERIFIED_IDENTITIES`, wenn eine Identität zu entfernen ist.

Dieses Verhalten ist nicht konfigurierbar — es gibt bewusst keine Option, Verknüpfungen anhand unbestätigter E-Mail-Adressen zuzulassen.

### E-Mail-Verifizierung

Die Registrierung sendet dem neuen Konto einen Verifizierungslink per E-Mail, und das Aufrufen des Links behält nur das bei, was die Person, die ihm folgt, ebenfalls nachweist. `requireEmailVerification` macht die Registrierung zu einem Confirm-First-Prozess. Siehe [E-Mail-Verifizierung](/docs/backend/email-verification/).

## Automatisch erstellte Tabellen

<span class="since-badge" data-since="0.42">Seit 0.42</span> Beim ersten Start richtet Corabase automatisch das `corabase`-Schema und die folgenden Tabellen in der Datenbank ein:

- **`corabase.users`** — Benutzerkonten mit E-Mail, Passwort-Hash, Metadaten und einer `roles`-text[]-Spalte (Rollen werden als Inline-Text-Arrays gespeichert, um Abfragen zu optimieren und Joins zu vermeiden).
- **`corabase.user_identities`** — Die mit jedem Konto verknüpften OAuth-Identitäten, eine Zeile pro Provider-Identität.
- **`corabase.refresh_tokens`** — Langlebige Sessions mit gehashten Refresh-Tokens, User-Agents und IP-Adressen. Enthält einen Unique Index auf `token_hash`. Eine Anmeldung entspricht einer `session_id`, die von jedem daraus rotierten Token geteilt wird; es gibt keine Beschränkung pro Gerät, sodass zwei Browser hinter derselben IP zwei Sessions sind. Jeder Token einer Session enthält zudem sein Assurance-Level (`aal`) und die Anmeldemethode (`method`, die von `providerId` gemeldet wird).
- **`corabase.password_reset_tokens`** — Ablaufbare Einmaldaten für Passwort-Wiederherstellungsabläufe.
- **`corabase.magic_link_tokens`** — Ablaufbare Einmaldaten für Magic-Link-Anmeldungen.
- **`corabase.mfa_factors`** — Registrierte Multi-Faktor-Authentifizierungsmethoden (z. B. mit AES-256 verschlüsselte TOTP-Secrets).
- **`corabase.mfa_challenges`** — Verifizierungsprotokolle zur Nachverfolgung aktiver MFA-Verifizierungsversuche.
- **`corabase.recovery_codes`** — Gehashte Multi-Faktor-Backup-/Wiederherstellungscodes.
- **`corabase.app_config`** — Key-Value-Store für Systemkonfigurationen.

Ablaufende Tokens — Reset-Links, Magic Links und E-Mail-Codes, Refresh-Tokens, MFA-Challenges — werden einmal pro Stunde nach ihrem Ablauf gelöscht. Der Bereinigungsprozess läuft auf den Prozessen, die die Timer verwalten (in einem aufgeteilten Deployment jede Rolle außer `functions`, es sei denn, `CORABASE_CRON_SCHEDULER=false` entfernt sie von der `api`) und auf einer Instanz der Flotte: Jede Stunde wird in `corabase.cron_claims` unter der Job-ID `corabase:auth:expired-tokens` beansprucht, ähnlich wie ein Cron-Slot. Bei `cronPersistence: false` existiert keine Claims-Tabelle, und jede dieser Instanzen führt die Bereinigung durch. Ein abgelaufenes Token wird bei der Vorlage abgewiesen, unabhängig davon, ob die Bereinigung bereits gelaufen ist; die Bereinigung verhindert lediglich das unbegrenzte Anwachsen der Tabellen.

## Bootstrapping des ersten Benutzers

Wenn keine Benutzer in der Datenbank existieren und der Server **nicht** mit `NODE_ENV=production` läuft, wird die erste Person, die sich registriert, automatisch zum Administrator. Danach wird die Registrierung über die Einstellung `allowRegistration` gesteuert.

In der Produktion ist dieses Fenster geschlossen, da ein Host mit einem öffentlichen Namen erreichbar ist, bevor sein Betreiber sich registriert hat, und wer auch immer zuerst da wäre, hätte die Kontrolle. Ein produktives Deployment benennt seinen ersten Administrator stattdessen in der Umgebung — `CORABASE_ADMIN_EMAIL` und `CORABASE_ADMIN_PASSWORD`, erstellt beim Booten, solange die Tabelle noch leer ist — oder weist die Rolle mit dem Service-Key zu. Bei geschlossenem Fenster weist eine leere Tabelle die Bootstrap-Registrierung mit `SETUP_REQUIRED` ab (und meldet dies entsprechend), ein über die offene Registrierung erstelltes erstes Konto ist ein gewöhnliches Konto, `GET /api/auth/config` meldet niemals `needsSetup`, `POST /api/admin/bootstrap` verweigert die Ausführung und das Boot-Protokoll warnt, wenn die Tabelle leer ist und kein Administrator benannt wurde.

Auf einem lokalen Entwicklungsrechner bedeutet dies, dass Sie eine neue Datenbank jederzeit ohne manuelles Seeding initialisieren können. Um gleichzeitige Ausführungen und Race Conditions bei der Schema-Generierung bei Hot Reloading (HMR) oder beim Start zu verhindern, werden Bootstrapping-Vorgänge über ein PostgreSQL Advisory Lock synchronisiert:
```sql
SELECT pg_advisory_xact_lock(hashtext('rebase_auth_functions_init'));
```

## Die users-Tabelle

Benutzer werden in der Tabelle gespeichert, die mit `defineAuthTable` in `backend/schema` deklariert ist. Es handelt sich um eine gewöhnliche Tabelle, die um die von der Authentifizierung benötigten Spalten, eine Policy, die jedem Benutzer das Lesen seiner eigenen Zeile erlaubt, sowie eine Admin-Only-Zugriffsbeschränkung für die Spalte `roles` erweitert wurde. Ihr `auth`-Block deklariert die Rollen, die Scopes der App, persönliche API-Keys und die Hooks, die ausgeführt werden, wenn ein Administrator einen Benutzer erstellt oder ein Passwort zurücksetzt:

```ts
import { defineAuthTable, col } from "@corabase/server/schema";

export const users = defineAuthTable("users", {
    columns: {
        id:    col.uuid().primaryKey().defaultRandom(),
        email: col.text().notNull().unique(),
    },
    rls: "admin-only",
    auth: {
        roles: { support: { name: "Support", scopes: ["users:read", "users:write", "logs:read"] } },
        personalKeys: true,
    },
});
```

[Die users-Tabelle](/docs/schema/auth-table/) behandelt die Spalten, die injizierten Policies, `onCreateUser` und `onResetPassword`; [Rollen und Scopes](/docs/backend/roles-and-scopes/) beschreibt, was jede Rolle und jeder Scope gewährt.

## Nächste Schritte

- **[Endpunkte und Tokens](/docs/backend/auth-endpoints/)** — jede Route, die diese Konfiguration bereitstellt
- **[Rollen und Scopes](/docs/backend/roles-and-scopes/)** — was jede Rolle tun darf und wie Keys und Tokens dies einschränken
- **[Benutzerdefinierte Auth-Adapter](/docs/backend/auth-adapters/)** — Anbindung Ihres eigenen Identitätsanbieters
- **[Frontend-Authentifizierung](/docs/frontend/authentication/)** — Login-UI, Auth-Controller, Benutzerverwaltung
- **[Row-Level Security](/docs/collections/security-rules/)** — Zugriffskontrolle auf Zeilenebene
- **[Authentifizierung im typisierten SDK](/docs/sdk/authentication/)** — Auth-Methoden im typisierten SDK
