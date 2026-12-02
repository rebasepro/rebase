---
sourceHash: e374acd04649e3cf
title: Authentification
sidebar_label: Authentification
description: Configurez l'authentification JWT, les fournisseurs OAuth, l'e-mail SMTP, la protection contre les bots et la table des utilisateurs sur le backend Corabase.
---

L'authentification s'étend sur trois pages, car elle comprend trois tâches. Celle-ci concerne la **configuration** : ce qui se place dans le bloc `auth` et dans l'environnement.

- [Endpoints and tokens](/docs/backend/auth-endpoints/) — les routes montées par le backend, la structure des réponses, le MFA, le contexte de base de données vu par une policy, les clés JWKS et de service.
- [Custom auth adapters](/docs/backend/auth-adapters/) — remplacer le fournisseur intégré par Clerk, Firebase Auth ou votre propre solution.

## Aperçu

Corabase inclut un système d'authentification backend complet :

- **Jetons JWT** — Flux de jetons d'accès et de rafraîchissement avec expiration configurable
- **Fournisseurs OAuth** — Google, LinkedIn, GitHub, Microsoft, Apple et plus encore
- **E-mail SMTP** — Flux de réinitialisation de mot de passe et de vérification d'e-mail
- **Hooks d'authentification** — Hooks de cycle de vie pour la création d'utilisateurs et plus encore
- **Adaptateurs d'authentification personnalisés** — Intégrez Firebase Auth, Auth0, Clerk ou tout fournisseur externe
- **Clé de service** — Clé statique pour l'authentification de serveur à serveur
- **Auto-bootstrapping** — Hors production, le premier utilisateur obtient automatiquement le rôle administrateur ; un déploiement en production désigne son administrateur via `CORABASE_ADMIN_EMAIL` / `CORABASE_ADMIN_PASSWORD`

## Configuration

:::note[Emplacement]
**Runtime managé :** variables d'environnement — `JWT_SECRET`, `AUTH_*`, `SMTP_*`, `CAPTCHA_*` et les paires `*_CLIENT_ID` / `*_CLIENT_SECRET` des fournisseurs, une pour chacun des douze fournisseurs ([leur graphie](#la-graphie-dans-lenvironnement) ; Apple requiert quatre clés, pas une paire). La table des utilisateurs est le [`defineAuthTable`](#la-table-des-utilisateurs) exporté depuis `backend/schema/index.ts`.
**Aucune route managée :** `auth.hooks`. Ce sont des fonctions ; éjectez pour les passer.
**Éjecté :** `initializeCorabaseBackend({ auth })` dans `backend/src/index.ts`.
:::

Le bloc `auth` dans `initializeCorabaseBackend` contrôle l'ensemble de l'authentification backend :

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

### Le bloc `auth`, au complet

| Clé | Type | Valeur par défaut | Description |
|-----|------|-------------------|-------------|
| `jwtSecret` | `string` | — | Secret de signature HS256. Requis en production |
| `signingKeys` | `JwtSigningKeyConfig[]` | — | Clés de signature asymétriques — voir [Asymmetric Tokens and JWKS](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) |
| `activeKid` | `string` | première clé | Clé parmi `signingKeys` utilisée pour forger les nouveaux jetons |
| `accessExpiresIn` | `string` | `1h` | Durée de vie du jeton d'accès |
| `refreshExpiresIn` | `string` | `30d` | Durée de vie du jeton de rafraîchissement. Glissante : chaque rotation la réinitialise ; cela correspond donc à la durée pendant laquelle une session survit à l'**inactivité**. Le runtime transmet `JWT_REFRESH_EXPIRES_IN`, dont la valeur par défaut est également `30d`. Les navigateurs limitent le cookie de rafraîchissement à 400 jours, une valeur plus longue n'apporte donc rien en mode cookie |
| `refreshTokenReuseIntervalSeconds` | `number` | `10` | Durée pendant laquelle un jeton de rafraîchissement ayant fait l'objet d'une rotation génère encore un jumeau de sa session, afin qu'un client ayant perdu une réponse de rafraîchissement ne soit pas déconnecté |
| `refreshTokenReuse` | `"reject" \| "revoke-session"` | `"reject"` | Action effectuée lorsqu'un jeton de rafraîchissement est présenté après cette fenêtre. `"reject"` le refuse (`TOKEN_ALREADY_USED`) et le journalise, et la session subsiste : il ne s'agit pas d'une détection de réutilisation, car la première entité ayant rafraîchi conserve la session. `"revoke-session"` met fin à toute la connexion lors d'un tel rejeu (`SESSION_REVOKED`), à l'instar de GoTrue, obligeant le propriétaire à se reconnecter. `AUTH_REFRESH_TOKEN_REUSE` |
| `requireAuth` | `boolean` | `true` | Exige une session pour l'API de données |
| `allowRegistration` | `boolean` | `false` | Ouvre `POST /api/auth/register`. Hors production, le premier utilisateur sur une table vide est admis dans les deux cas ; en production, l'administrateur est désigné via `CORABASE_ADMIN_EMAIL` |
| `disableSelfRegistration` | `boolean` | `false` | Coupe-circuit : ferme également la fenêtre de bootstrap du premier utilisateur laissée ouverte par `allowRegistration: false` |
| `allowAnonymous` | `boolean` | `false` | Active `POST /api/auth/anonymous`. Délibérément non conditionné par `allowRegistration` — une application publique essentiellement en lecture peut nécessiter des sessions sans comptes. Transformer un invité en compte (`POST /api/auth/anonymous/link`) constitue une inscription et requiert également `allowRegistration` — ainsi qu'`allowAnonymous` toujours actif : s'il est désactivé, il refuse également les invités déjà connectés, empêchant toute conversion en compte (`403 ANONYMOUS_AUTH_DISABLED`) |
| `allowUserLookup` | `boolean` | `false` | Monte `POST /api/auth/find-user` pour les flux d'invitation par e-mail |
| `captcha` | `CaptchaConfig` | — | Protection contre les bots sur les routes qui envoient des e-mails — voir [Protection contre les bots](#protection-contre-les-bots) |
| `defaultRole` | `string` | — | Rôle attribué à un utilisateur nouvellement inscrit lorsqu'aucun n'est spécifié. Il ne peut pas s'agir de `admin` ni d'un rôle déclaré détenant une portée de niveau admin : le démarrage refusera les deux |
| `serviceKey` | `string` | — | Clé statique pour les appels de serveur à serveur — voir [Service Key Authentication](/docs/backend/auth-endpoints/#service-key-authentication) |
| `email` | `EmailConfig` | — | SMTP, pour la réinitialisation de mot de passe, la vérification, les invitations et les liens magiques |
| `magicLink` | `boolean` | `false` | Active la connexion par e-mail sans mot de passe. Nécessite la configuration d'`email` ; sans cela, les routes renvoient `503 EMAIL_NOT_CONFIGURED` |
| `emailOtp` | `boolean` | `false` | Active les codes de connexion à six chiffres par e-mail — voir [Codes à usage unique par e-mail](#codes-à-usage-unique-par-e-mail). Même prérequis d'e-mail |
| `deviceLogin` | `{ verificationUrl: string }` | — | Permet à un terminal ou à un autre appareil sans navigateur de se connecter via un navigateur — voir [Connexion d'appareils](/docs/backend/device-sign-in/). Nécessite une base de données SQL |
| `magicLinkCreatesUsers` | `boolean` | `false` | Inscription sans mot de passe : une demande de lien magique ou de code par e-mail pour une adresse sans compte en crée un (sans mot de passe, non vérifié jusqu'à l'utilisation du lien ou du code), tant qu'`allowRegistration` est actif. Exécute `beforeUserCreate` et applique le rôle par défaut. Si désactivé, ces requêtes ne créent rien et répondent pour une adresse inconnue de la même manière que pour une adresse connue. `AUTH_MAGIC_LINK_CREATES_USERS` |
| `requireEmailVerification` | `boolean` | `false` | Refuse la connexion par mot de passe tant que l'adresse n'est pas vérifiée, et applique une confirmation préalable à l'inscription — voir [Email verification](/docs/backend/email-verification/). Nécessite `email` ; le démarrage le refuse sans cela |
| `cookieAuth` | `CookieAuthConfig \| false` | on | Transmet le jeton de rafraîchissement sous la forme d'un cookie `httpOnly` `Secure` `SameSite` plutôt que dans le corps JSON ; `false` le renvoie dans le corps — voir ci-dessous |
| `providers` | `OAuthProvider[]` | `[]` | Tableau OAuth canonique ; les champs nommés de fournisseurs y sont résolus |
| `allowedRedirectUris` | `string[]` | — | Restreint les URI de redirection acceptées par les routes OAuth |
| `hooks` | `AuthHooks` | — | `beforeUserCreate`, `afterUserCreate`, `afterUserDelete`, … |

#### Jetons de rafraîchissement dans un cookie `httpOnly`

```typescript no-verify
auth: { cookieAuth: { sameSite: "Lax" } }
```

Le jeton de rafraîchissement est l'identifiant à longue durée de vie, et lorsqu'il est présent dans le corps de réponse, toute faille XSS sur la page peut le lire. `cookieAuth` le conserve dans un cookie auquel les scripts de la page ne peuvent accéder : actif par défaut à moins d'être configuré autrement, toujours dans le runtime et depuis la version 0.30 dans `initializeCorabaseBackend`.
Le jeton d'**accès** reste dans le corps, destiné à l'en-tête `Authorization`. Une requête avec `x-corabase-auth-flow: json` reçoit le jeton de rafraîchissement dans le corps ; avec `cookieAuth: false`, c'est le cas pour toutes les requêtes, et un client de navigateur nécessite `authFlowMode: "json"`.

Deux éléments doivent impérativement suivre, sous peine de bloquer la connexion plutôt que de fonctionner en mode dégradé : les requêtes `fetch` du client vers les endpoints d'authentification doivent inclure `credentials: "include"`, et CORS doit autoriser les informations d'authentification (credentials) — ce qui implique une liste explicite d'origines, jamais `origin: "*"`. `AUTH_COOKIE_SAME_SITE` est la variable d'environnement correspondant à `sameSite`, et `AUTH_COOKIE_SECURE` à `secure`.

Le cookie porte l'attribut `Secure` sauf si vous le désactivez, et aucun élément de la requête ne peut l'outrepasser : lu à partir du protocole de la requête, qui est `http` derrière tout proxy de terminaison TLS, le jeton serait envoyé en clair. `AUTH_COOKIE_SECURE=false` est la seule solution pour un déploiement servi en HTTP simple (une adresse de réseau local, une appliance), et un avertissement s'affiche au démarrage. `http://localhost` n'en a pas besoin.

| Clé | Valeur par défaut | |
|-----|-------------------|--|
| `cookieName` | `__rb_refresh` | |
| `domain` | domaine actuel | |
| `path` | `/` | |
| `sameSite` | `Lax` | `None` sert uniquement pour un frontend véritablement cross-site |
| `secure` | `true` | Sécurisé par défaut ; `AUTH_COOKIE_SECURE=false` pour le HTTP simple |

:::caution[Les hooks de table ne se déclenchent pas pour les utilisateurs d'authentification]
La création et les mises à jour d'utilisateurs via le système d'authentification — inscription, gestion des utilisateurs par un admin et OAuth — écrivent **directement** dans le magasin d'utilisateurs et contournent le pipeline de sauvegarde de la table. Un hook `beforeSave`/`afterSave`/`beforeDelete`/`afterDelete` sur la table des utilisateurs ne s'exécutera **pas** pour ces opérations. Pour des effets de bord tels que l'attribution d'une équipe personnelle lors de l'inscription, utilisez les hooks de cycle de vie de l'authentification (`afterUserCreate`, `beforeUserCreate`, `afterUserDelete`, …), qui reçoivent l'enregistrement utilisateur complet.

OAuth exécute les mêmes hooks que les autres modes de connexion : `beforeLogin` (avec l'adresse du fournisseur et `"oauth"`), `beforeUserCreate` lorsque la connexion crée le compte, `afterUserCreate` et `onAuthenticated`. `onAuthenticated` se déclenche également lors d'un rafraîchissement de jeton (`"refresh"`), d'une réinitialisation de mot de passe (`"password-reset"`) et d'un second facteur (`"mfa"`). `beforeLogin` ne s'exécute pas lors d'un rafraîchissement, qui n'est pas une connexion. Pour bloquer un compte déjà connecté, désactivez-le avec `PUT /api/admin/users/:uid { disabled: true }` : cela refusera chaque connexion et rafraîchissement, et mettra fin à chaque session et jeton associés.

`beforeEmailChange(user, newEmail)` s'exécute lorsqu'un utilisateur connecté demande à transférer son compte vers une autre adresse. Une règle d'adresse imposée à l'inscription dans `beforeUserCreate` (votre propre domaine uniquement, par exemple) doit également être présente ici, sous peine de voir un membre s'inscrire avec une adresse autorisée puis changer pour n'importe quelle autre.

Un hook qui refuse (`beforeUserCreate`, `beforeLogin`, `beforeUserDelete`, `beforeEmailChange`) lève une exception. L'appelant reçoit `400 HOOK_REJECTED` avec le message de l'erreur, ou le statut porté par l'erreur : une `ApiError`, ou toute erreur avec un `status` 4xx.
:::

### Protection contre les bots

La limitation de débit (rate limiting) restreint un seul appelant. Mille adresses envoyant une seule requête chacune n'atteignent jamais une fenêtre par IP — or `/auth/register`, `/auth/forgot-password` et `/auth/magic-link` envoient tous des e-mails : la facture d'un formulaire non protégé se paie donc sur la réputation de votre domaine d'envoi.

```ts
auth: {
    captcha: {
        enabled: true,
        provider: "turnstile",              // or "hcaptcha"
        secret: process.env.CAPTCHA_SECRET
    }
}
```

Ou depuis l'environnement, ce qu'utilise un déploiement managé :

```bash
CAPTCHA_PROVIDER=turnstile
CAPTCHA_SECRET=...
CAPTCHA_ROUTES=register,forgotPassword,magicLink,emailOtp   # optional; this is the default
```

Le client envoie le jeton du widget en tant que `captchaToken` dans le corps JSON, ou dans l'en-tête propre au widget `cf-turnstile-response` / `h-captcha-response`. Les deux sont acceptés ; définissez `tokenField` pour utiliser une autre clé dans le corps.

**`login` n'est pas protégé par défaut.** Un challenge à chaque connexion pénalise chaque utilisateur réel, et le bourrage d'identifiants (credential stuffing) est déjà pris en charge par le limiteur de débit et le verrouillage de compte. Ajoutez-le à `routes` si vous le souhaitez.

`POST /auth/anonymous/link`, où un invité obtient un e-mail et un mot de passe, compte comme une inscription : cette route applique le challenge `register` et exécute `beforeUserCreate`, tout comme `/auth/register`. La connexion invité elle-même (`POST /auth/anonymous`) ne nécessite aucun challenge.

#### Échec en mode fermé (fail-closed)

Si le fournisseur est injoignable, la vérification échoue et la requête est refusée. Un attaquant capable de provoquer cette panne pourrait autrement désactiver la protection, ce qu'un challenge ne doit en aucun cas permettre.

Le compromis est qu'une panne du fournisseur bloque les inscriptions. C'est immédiat, visible et résolu en retirant une simple clé de configuration — un échec bien préférable à un dysfonctionnement silencieux constaté uniquement lorsque le domaine de messagerie se retrouve sur liste noire.

#### Une mauvaise configuration bloque le démarrage

`enabled: true` sans fournisseur, avec un fournisseur inconnu ou sans secret refuse systématiquement de démarrer. Un challenge silencieusement absent alors que la configuration indique sa présence est l'erreur absolue à éviter.

L'appelant est uniquement informé de l'échec du challenge — jamais si le jeton était manquant, malformé, déjà utilisé ou invérifiable. La raison exacte est consignée dans les logs, car en informer un script lui indiquerait comment affiner son attaque.

### E-mails en développement

Sans `SMTP_HOST`, les e-mails d'authentification n'ont nulle part où aller. Plutôt que de rejeter la requête, un serveur de développement capture le message et affiche ses liens :

```
⚠️  No SMTP is configured, so auth email is being captured here instead of sent.
ℹ️  [email] Sign in to Acme → you@example.com
             http://localhost:5173/auth/magic-link?token=…
```

Suivez le lien et le flux se termine, sur la page qui gère ce chemin : le CMS dessert `/reset-password`, `/verify-email`, `/confirm-email-change` et le chemin `/auth/magic-link` d'un lien magique ; un autre frontend requiert une page dédiée pour chacun (voir les [Magic Links](/docs/sdk/authentication/#magic-links) du SDK). Rien ne change concernant le jeton — il est généré, stocké et validé exactement comme il le serait depuis une véritable boîte de réception ; seule la distribution diffère.

Ce comportement est activé dès lors que ces trois conditions sont réunies, et aucun paramètre ne modifie cela :

- `SMTP_HOST` n'est pas défini — un serveur de messagerie configuré a toujours la priorité ;
- `NODE_ENV` n'est pas `production`. Un e-mail de réinitialisation de mot de passe capturé contient un jeton de réinitialisation valide, le tampon de capture constitue donc un magasin d'identifiants et ne doit pas exister en production ;
- `FRONTEND_URL` est une URL absolue en `http(s)`, faute de quoi le lien envoyé n'a pas de base et serait inutilisable à l'arrivée.

Si l'une de ces conditions n'est pas remplie, `POST /auth/magic-link` et `POST /auth/forgot-password` renvoient `503 EMAIL_NOT_CONFIGURED` comme auparavant. En production, configurez `SMTP_HOST` (ou `auth.email.sendEmail`) pour envoyer réellement les e-mails.

#### Consulter les e-mails capturés sans terminal

Les logs ne sont utiles qu'à la personne qui les surveille. Un serveur dans Docker, une deuxième fenêtre ou une ligne qui défile rapidement laissent un lien imprimé introuvable — ainsi, la même capture est exposée via HTTP :

```
GET    /api/admin/dev/emails      → { enabled: true, messages: [ … ] }
DELETE /api/admin/dev/emails      → empties the mailbox
```

Chaque message comporte `to`, `subject`, `at`, les parties `html` et `text`, ainsi que `links` — les URL absolues trouvées dans le corps, dans l'ordre du document, ce qui correspond à la partie qui intéresse réellement l'utilisateur.

Cette route requiert la portée `users:write`, via la même passerelle que celle utilisée par cron, les logs et les sauvegardes, et répond `501 DEV_MAILBOX_UNAVAILABLE` lorsqu'il n'y a rien à servir — avec SMTP configuré, le courrier a été envoyé au lieu d'être retenu. `NODE_ENV=production` la refuse quoi qu'il arrive : ce que contiennent ces messages permet une connexion directe.

### Codes à usage unique par e-mail

Un lien magique ouvre la session sur l'appareil qui détient la boîte de réception. C'est l'appareil idéal sur un ordinateur portable, mais pas dans tous les autres cas — un téléviseur, un terminal, un second navigateur, une borne. Un code franchit cette barrière, car une personne le transmet manuellement.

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

L'adresse est envoyée à nouveau avec le code, et ce n'est pas par simple commodité. Ce qui est stocké est un hachage de l'adresse *et* du code ensemble, de sorte qu'une tentative porte uniquement sur un compte précis — et non sur tous les comptes de la table à la fois, ce qu'une recherche par code seul entraînerait parmi un million de possibilités.

Le reste de ce qui garantit la sécurité de six chiffres :

- **Dix minutes**, et à usage unique.
- **Cinq tentatives de vérification par adresse par fenêtre**, indexées sur l'adresse plutôt que sur l'IP de l'appelant : l'attaquant peut faire varier l'IP, mais le compte attaqué reste le même. Les compteurs résident là où se trouve le magasin de limitation de débit du déploiement — par réplica par défaut, partagé avec `CORABASE_RATE_LIMIT_STORE=sql`.
- **Chiffres uniformes**, issus de `randomInt` plutôt que d'un modulo d'octets aléatoires.
- `POST /auth/otp` répond de manière identique pour une adresse sans compte, empêchant son utilisation pour vérifier si quelqu'un est client.

La lecture d'un code dans la boîte de réception prouve l'adresse, de sorte qu'une connexion réussie la marque comme vérifiée — exactement comme le fait de suivre un lien magique. Sur un compte non encore vérifié, cette première preuve supprime également ce qui n'a pas été prouvé : le mot de passe, chaque identité liée dont le fournisseur n'a pas vérifié l'adresse, et chaque identifiant émis sur le compte auparavant. Voir [Liaison de comptes entre méthodes de connexion](#liaison-de-comptes-entre-méthodes-de-connexion).

### Personnalisation des e-mails par défaut

Les modèles intégrés de réinitialisation de mot de passe, vérification, invitation, bienvenue, lien magique et changement d'e-mail affichent un logo au-dessus de la carte. Il provient de `email.logoUrl` :

```ts
email: {
    // …
    appName: "Acme",
    logoUrl: "https://acme.example/logo.png"   // 48×48, absolute https URL
}
```

Il doit s'agir d'un **PNG ou JPG sur une URL `http(s)` absolue**. Les clients de messagerie ne prennent pas en charge le SVG et bloquent les URI `data:`, et l'image est récupérée par le client du destinataire plutôt que par votre serveur — un chemin relatif, une URI data ou un fichier local n'affichera donc aucun logo plutôt qu'une image brisée. `appName` est utilisé comme texte alternatif (`alt`), de sorte qu'un client avec les images désactivées affiche tout de même le nom.

Le mécanisme de repli est délibérément asymétrique. `appName` se replie sur `Corabase`, mais le logo ne se replie sur la marque Corabase que tant que l'installation ne s'est **pas** renommée. Donnez une autre valeur à `appName` et vous n'aurez aucun logo jusqu'à ce que vous configuriez `logoUrl` — sinon les utilisateurs d'Acme recevraient le logo Corabase dans un e-mail signé par le domaine d'Acme.

Si vous remplacez un modèle via `email.templates`, rien de tout cela ne s'applique : votre fonction prend en charge l'intégralité du corps. `templates.emailChange(confirmUrl, user, newEmail)` est le lien envoyé par e-mail à la nouvelle adresse lorsqu'un utilisateur modifie la sienne, et `templates.emailChangeNotice(user, newEmail)` l'avis envoyé à l'ancienne ; `user.email` correspond à l'adresse actuelle dans les deux cas.

### Fournisseurs OAuth

Chaque fournisseur OAuth est configuré avec au minimum un `clientId`. Certains fournisseurs requièrent un `clientSecret` :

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

`gitlab` accepte également une option `baseUrl`, pour une instance GitLab auto-hébergée.

#### La graphie dans l'environnement

Un déploiement managé ou packagé (bundle) ne dispose d'aucun bloc `auth` où écrire — le serveur est entièrement configuré via l'environnement — chaque fournisseur ci-dessus possède donc une paire `<FOURNISSEUR>_CLIENT_ID` / `<FOURNISSEUR>_CLIENT_SECRET`, et les deux moitiés doivent être définies pour que le fournisseur soit configuré :

```bash
DISCORD_CLIENT_ID=…
DISCORD_CLIENT_SECRET=…
```

`GET /api/auth/config` liste ensuite `discord` dans `enabledProviders`, ce qui permet de vérifier que la paire a bien été prise en compte.

Google est configuré uniquement avec `GOOGLE_CLIENT_ID` : son flux de jetons d'identification n'a besoin d'aucun secret, `GOOGLE_CLIENT_SECRET` est donc optionnel.

Apple n'a pas de secret client : Corabase signe un JWT ES256 par échange. Il nécessite `APPLE_TEAM_ID`, `APPLE_KEY_ID` et `APPLE_PRIVATE_KEY` (le contenu du fichier `.p8`, retours à la ligne inclus), ainsi que `APPLE_CLIENT_ID` (l'identifiant de services pour le web), `APPLE_BUNDLE_IDS` (identifiants séparés par des virgules de vos applications natives iOS et macOS), ou les deux. L'identifiant de services étant public, `/auth/config` le publie pour l'option **Se connecter avec Apple** de l'administrateur.

Deux options n'ont pas d'équivalent en variable d'environnement et requièrent le bloc `auth` (donc un backend éjecté ou configuré par code) : `microsoft.tenantId`, qui vaut par défaut `common` et accepte tous les tenants Entra (quel que soit le tenant, une adresse n'est considérée comme vérifiée que si l'enregistrement de l'application émet la revendication `xms_edov`), et `gitlab.baseUrl`, pour une instance auto-hébergée.

Chaque champ nommé est résolu au démarrage dans `auth.providers`, qui constitue le tableau canonique et le point d'extension pour tout ce qui n'est pas couvert par les champs nommés. Les entrées sont créées avec les fonctions de fabrique `create*Provider`, et les deux formes fusionnent — les champs nommés sont ajoutés après les entrées explicites :

```typescript no-verify
import { createGoogleProvider, createGitHubProvider } from "@corabase/server";

auth: {
    providers: [
        createGoogleProvider({ clientId: "…", clientSecret: "…" }),
        createGitHubProvider({ clientId: "…", clientSecret: "…" })
    ]
}
```

#### Restriction des URI de redirection

```typescript no-verify
auth: { allowedRedirectUris: ["https://admin.example.com/"] }
```

Si elle n'est pas définie, la seule vérification sur une redirection OAuth est la correspondance avec les URI enregistrées auprès du fournisseur lui-même — ce qui autorise **chaque** URI enregistrée sur ce client OAuth, y compris l'entrée `localhost` ajoutée pour le développement et l'hôte de staging que personne n'a retiré. Lister les origines que ce backend dessert réellement permet de restreindre l'accès à celles-ci. Les URI sont comparées sur l'origine plus le chemin ; la chaîne de requête (query), le fragment et le slash final sont ignorés.

### Liaison de comptes entre méthodes de connexion

Que se passe-t-il lorsque quelqu'un s'inscrit avec e-mail/mot de passe sous `ada@example.com`, puis clique plus tard sur « Se connecter avec Google » sur un compte Google associé à cette même adresse ? Corabase **lie les deux au sein d'un compte unique**, mais uniquement lorsque le fournisseur certifie que l'e-mail est vérifié. Il ne crée jamais silencieusement un second compte pour la même adresse.

Sur `POST /api/auth/<provider>`, l'ordre de résolution est le suivant :

1. **Identité de fournisseur connue** : si cette identité exacte s'est déjà connectée auparavant, cet utilisateur est renvoyé. L'e-mail n'est pas consulté.
2. **Compte existant avec le même e-mail, fournisseur ayant vérifié l'e-mail** : l'identité est rattachée et l'utilisateur est connecté à ce compte. Un seul compte, deux moyens d'accès. Un compte non vérifié est d'abord vérifié (voir ci-dessous).
3. **Compte existant avec le même e-mail, fournisseur ne l'ayant pas vérifié** : rejeté avec `403 EMAIL_NOT_VERIFIED` et `details.reason` `provider-email-unverified`. Rien n'est créé ni modifié.
4. **Aucun compte avec cet e-mail** : un nouveau compte est créé, marqué comme vérifié si le fournisseur a vérifié l'e-mail.

L'étape 3 constitue le cas critique pour la sécurité. Si un e-mail non vérifié par le fournisseur suffisait pour lier les comptes, toute personne capable d'amener un fournisseur à émettre une adresse qu'elle ne possède pas pourrait s'emparer du compte Corabase correspondant. Google certifie toujours `email_verified` pour les vrais comptes Google, l'étape 2 est donc le chemin standard pour la connexion avec Google ; l'étape 3 intercepte principalement les fournisseurs qui permettent aux utilisateurs de fournir une adresse arbitraire non confirmée.

La situation du compte d'origine compte également. Rien ne vérifie l'adresse fournie à `POST /auth/register`, de sorte que n'importe qui peut inscrire l'adresse d'un tiers avec un mot de passe, ou s'y connecter via un fournisseur qui ne la garantit pas, et attendre. Associer la connexion Google du propriétaire légitime à ce compte ne doit pas y laisser subsister l'accès de l'autre personne.

Un fournisseur ayant vérifié l'adresse, un lien de vérification, un lien magique, un code par e-mail ou une réinitialisation de mot de passe prouvent tous l'adresse et vérifient le compte. Sur un compte non encore vérifié, la première preuve de ce type supprime le mot de passe (une réinitialisation définit le nouveau) ainsi que chaque identité liée dont le fournisseur n'a pas vérifié cette adresse, et met fin à chaque session, avant de marquer le compte comme vérifié : un mot de passe que personne n'a vérifié disparaît ainsi après la première connexion avec Google. Cela révoque également chaque [clé d'API personnelle](/docs/backend/api-keys/#personal-keys) sur le compte, supprime chaque facteur MFA et ses codes de récupération, et annule tout changement d'adresse en attente. Chacun de ces éléments aurait pu être configuré depuis une session du compte avant l'arrivée de son propriétaire légitime, et chacun aurait survécu à cette session : une clé agissant au nom du compte, un facteur auquel seul son créateur peut répondre, un lien de confirmation déplaçant le compte vers une autre boîte de réception.

Un lien de vérification conserve ce que la personne qui le suit prouve également : une session active du compte, ou son mot de passe. Voir [Email verification](/docs/backend/email-verification/). Les comptes créés par un administrateur avec `POST /api/admin/users` sont stockés comme vérifiés, de sorte qu'un invité peut immédiatement utiliser « Se connecter avec Google ». Un dépôt d'authentification personnalisé sans `unlinkUserIdentity` refuse une telle preuve avec `409 UNVERIFIED_IDENTITIES` lorsqu'il y a une identité à supprimer.

Ce comportement n'est pas configurable — il n'y a délibérément aucune option permettant la liaison sur des e-mails non vérifiés.

### Vérification de l'e-mail

L'inscription envoie par e-mail un lien de vérification au nouveau compte, et le fait de le suivre ne conserve que ce que la personne qui le suit prouve également. `requireEmailVerification` impose une confirmation préalable à l'inscription. Voir [Email verification](/docs/backend/email-verification/).

## Tables créées automatiquement

<span class="since-badge" data-since="0.42">Depuis 0.42</span> Lors du premier démarrage, Corabase provisionne automatiquement le schéma `corabase` et les tables suivantes dans la base de données :

- **`corabase.users`** — Comptes utilisateurs avec e-mail, hachage du mot de passe, métadonnées et une colonne `roles` de type text[] (les rôles sont stockés sous forme de tableaux de chaînes inline pour optimiser les requêtes et éviter les jointures).
- **`corabase.user_identities`** — Les identités OAuth liées à chaque compte, une ligne par identité de fournisseur.
- **`corabase.refresh_tokens`** — Sessions de longue durée contenant les jetons de rafraîchissement hachés, les agents utilisateurs (user agents) et les adresses IP. Comporte un index unique sur `token_hash`. Une connexion correspond à un `session_id`, partagé par chaque jeton issu de sa rotation ; il n'y a pas de contrainte par appareil, donc deux navigateurs derrière une même adresse représentent deux sessions. Chaque jeton d'une session porte également son niveau d'assurance (`aal`) et la manière dont la connexion a été effectuée (`method`, signalée par `providerId`).
- **`corabase.password_reset_tokens`** — Jetons à usage unique avec expiration pour les flux de récupération de mot de passe.
- **`corabase.magic_link_tokens`** — Jetons à usage unique avec expiration pour la connexion par lien magique.
- **`corabase.mfa_factors`** — Méthodes d'authentification multifacteur enregistrées (ex. secrets TOTP chiffrés en AES-256).
- **`corabase.mfa_challenges`** — Journaux de vérification suivant les tentatives actives de vérification MFA.
- **`corabase.recovery_codes`** — Codes de secours/récupération multifacteur hachés.
- **`corabase.app_config`** — Magasin clé-valeur pour les configurations système.

Les jetons qui expirent — liens de réinitialisation, liens magiques et codes par e-mail, jetons de rafraîchissement, challenges MFA — sont supprimés une fois par heure après leur expiration. Ce nettoyage s'exécute sur les processus détenteurs des timers (chaque rôle sauf `functions` dans un déploiement scindé, à moins que `CORABASE_CRON_SCHEDULER=false` ne les retire de `api`) et sur une seule instance du parc : chaque heure est revendiquée dans `corabase.cron_claims` sous l'identifiant de tâche `corabase:auth:expired-tokens`, comme pour un créneau cron. Avec `cronPersistence: false`, il n'y a pas de table de revendications, et chaque instance de ce type effectue le nettoyage. Un jeton expiré est rejeté lors de sa présentation, que le nettoyage ait tourné ou non ; le nettoyage sert uniquement à empêcher les tables de grossir.

## Amorçage du premier utilisateur (Bootstrap)

Lorsqu'aucun utilisateur n'existe dans la base de données et que le serveur ne fonctionne **pas** avec `NODE_ENV=production`, la première personne à s'inscrire devient automatiquement administrateur. Par la suite, les inscriptions sont régies par le paramètre `allowRegistration`.

En production, cette fenêtre est fermée, car un hôte doté d'un nom public est accessible avant même que son opérateur ne se soit inscrit, et le premier arrivé en prendrait le contrôle. Un déploiement en production désigne plutôt son premier administrateur dans l'environnement — `CORABASE_ADMIN_EMAIL` et `CORABASE_ADMIN_PASSWORD`, créés au démarrage tant que la table est encore vide — ou attribue le rôle à l'aide de la clé de service. La fenêtre étant fermée, une table vide refuse l'inscription d'amorçage avec `SETUP_REQUIRED` (et l'indique explicitement), un premier compte créé via une inscription ouverte est un compte ordinaire, `GET /api/auth/config` ne renvoie jamais `needsSetup`, `POST /api/admin/bootstrap` refuse l'opération, et les logs de démarrage avertissent si la table est vide alors qu'aucun administrateur n'est nommé.

Sur une machine locale, cela signifie que vous pouvez toujours amorcer une nouvelle base de données sans la remplir manuellement au préalable. Pour éviter les exécutions concurrentes et les conditions de concurrence lors de la génération de schéma au rechargement à chaud (HMR) ou au démarrage, les opérations d'amorçage sont synchronisées à l'aide d'un verrou consultatif (advisory lock) Postgres :
```sql
SELECT pg_advisory_xact_lock(hashtext('rebase_auth_functions_init'));
```

## La table des utilisateurs

Les utilisateurs sont stockés dans la table déclarée avec `defineAuthTable` dans `backend/schema`. Il s'agit d'une table ordinaire à laquelle sont ajoutées les colonnes nécessaires à l'authentification, une policy permettant à chaque utilisateur de lire sa propre ligne, ainsi qu'une restriction réservée aux administrateurs sur la colonne `roles`. Son bloc `auth` déclare les rôles, les portées de l'application, les clés d'API personnelles et les hooks qui s'exécutent lorsqu'un administrateur crée un utilisateur ou réinitialise un mot de passe :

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

[The users table](/docs/schema/auth-table/) détaille les colonnes, les policies injectées, `onCreateUser` et `onResetPassword` ; [Roles and scopes](/docs/backend/roles-and-scopes/) détaille ce que confèrent chaque rôle et chaque portée.

## Prochaines étapes

- **[Endpoints and tokens](/docs/backend/auth-endpoints/)** — chaque route montée par cette configuration
- **[Roles and scopes](/docs/backend/roles-and-scopes/)** — ce que chaque rôle peut faire, et comment les clés et jetons restreignent ses droits
- **[Custom auth adapters](/docs/backend/auth-adapters/)** — intégrer votre propre fournisseur d'identité
- **[Frontend Authentication](/docs/frontend/authentication/)** — interface de connexion, contrôleur d'authentification, gestion des utilisateurs
- **[Row-level security](/docs/collections/security-rules/)** — contrôle d'accès au niveau des lignes
- **[Typed SDK Authentication](/docs/sdk/authentication/)** — méthodes d'authentification dans le SDK typé
