---
sourceHash: de14fd7d4802c91b
title: Autenticação
sidebar_label: Autenticação
description: Autenticação no lado do cliente com o Corabase SDK — login com e-mail/senha, provedores OAuth, gerenciamento de sessão e listeners de estado de autenticação.
---

## Visão Geral

O módulo `client.auth` lida com a autenticação de usuários, gerenciamento de tokens e persistência de sessão. Depois que um usuário faz login, todas as requisições de dados subsequentes incluem automaticamente o JWT.

O SDK persiste sessões no `localStorage` por padrão e atualiza automaticamente os tokens antes que expirem.

:::note[Todo método de login resolve para uma sessão simplificada]
`signInWithEmail`, `signUp` e todos os métodos `signInWith*` retornam **`{ user, accessToken, refreshToken }`** — o SDK já desembrulhou o envelope para você.

A API REST subjacente retorna o token aninhado, como `{ user, tokens: { accessToken, … } }`. Essa diferença só importa se você também chamar `/api/auth/*` diretamente com `fetch`, onde `body.accessToken` é `undefined` e o token está em `body.tokens.accessToken`. Consulte [o formato de transmissão](/docs/backend/auth-endpoints/#response-format).
:::

## E-mail / Senha

### Entrar

```typescript
const { user, accessToken, refreshToken } = await client.auth.signInWithEmail(
    "user@example.com",
    "password"
);
console.log(user.uid, user.email);
```

### Cadastrar-se

```typescript
const { user, confirmationRequired } = await client.auth.signUp(
    "user@example.com",
    "password",
    "Jane Doe"   // optional displayName
);
```

Com o [`requireEmailVerification`](/docs/backend/email-verification/) ativado,
não há sessão até que o endereço seja confirmado: `confirmationRequired` é `true` e `user` é `null`, portanto, oriente o usuário a verificar o e-mail. Caso contrário, `confirmationRequired` é `false` e `user` é a conta autenticada.

## Provedores OAuth

O SDK inclui métodos dedicados para provedores OAuth populares, além de um `signInWithOAuth()` genérico para qualquer provedor personalizado.

### Google

Suporta três estilos de invocação:

```typescript
// ID-token flow (One Tap / Sign In With Google button)
await client.auth.signInWithGoogle({ idToken: googleIdToken });

// Access-token flow (popup)
await client.auth.signInWithGoogle({ accessToken: googleAccessToken });

// Authorization code flow (most secure, server-side exchange)
await client.auth.signInWithGoogle({ code: authCode, redirectUri: "https://..." });
```

### Outros Provedores

Cada provedor segue o fluxo de código de autorização (authorization code flow) com `(code, redirectUri)`:

```typescript
await client.auth.signInWithGitHub(code, redirectUri);
await client.auth.signInWithMicrosoft(code, redirectUri);
await client.auth.signInWithFacebook(code, redirectUri);
await client.auth.signInWithLinkedin(code, redirectUri);
await client.auth.signInWithDiscord(code, redirectUri);
await client.auth.signInWithGitLab(code, redirectUri);
await client.auth.signInWithBitbucket(code, redirectUri);
await client.auth.signInWithSlack(code, redirectUri);
await client.auth.signInWithSpotify(code, redirectUri);
```

O Twitter também exige o code verifier do PKCE:

```typescript
await client.auth.signInWithTwitter(code, redirectUri, codeVerifier);
```

### Apple

Em um navegador, `signInWithApplePopup()` abre o popup da Apple, verifica o `state` e
faz o login com o código. Chame-o a partir de um manipulador de clique (click handler). Chame `preloadAppleSignIn()`
na montagem do componente, pois o Safari bloqueia popups que aguardam o download de um script:

```typescript
import { preloadAppleSignIn } from "@corabase/client";

void preloadAppleSignIn();                                          // on mount
await client.auth.signInWithApplePopup({ clientId: "com.example.web" }); // on click
```

Sem o `clientId`, o SDK lê o Services ID de `/auth/config`, o que
atrasa a exibição do popup. A URI de redirecionamento padroniza para a origem da página mais `/`, e
deve ser uma Return URL configurada no Services ID (HTTPS, nunca `localhost`). Um popup fechado
rejeita a promise com o código `APPLE_SIGN_IN_CANCELLED`.

Um aplicativo nativo para iOS ou macOS envia o código de autorização do
login nativo da Apple com seu bundle id. O bundle id deve estar listado em `APPLE_BUNDLE_IDS`:

```typescript
await client.auth.signInWithApple({
    code: credential.authorizationCode,
    bundleId: "com.example.ios",
    user: { name: { firstName: "Jane" } } // sent by Apple on the first sign-in only
});
```

### OAuth Genérico

Para qualquer provedor registrado no backend:

```typescript
await client.auth.signInWithOAuth("custom-provider", {
    code: authCode,
    redirectUri: "https://myapp.com/callback"
});
```

## Magic Links

Um link de login de um clique por e-mail. O link é sempre `<base>/auth/magic-link?token=…`, onde `<base>` é o `email.magicLinkUrl` do backend, ou sua base de redefinição de senha (`FRONTEND_URL` no runtime) quando este não estiver configurado. Não há `redirectTo` por requisição. Disponibilize esse caminho no seu frontend e envie o token de volta para trocá-lo por uma sessão. O CMS faz o atendimento dessa rota, autenticando (passando pela etapa de código quando houver um segundo fator); outros frontends precisam de uma landing page.

```typescript
// 1. Ask for the link.
await client.auth.sendMagicLink("user@example.com");

// 2. On the landing page, trade the token for a session.
const token = new URLSearchParams(location.search).get("token")!;
const { user } = await client.auth.verifyMagicLink(token);
```

`sendMagicLink` responde a mesma coisa independentemente de o endereço ter uma
conta ou não. Isso é deliberado: um endpoint que respondesse "usuário inexistente" é um oráculo de
enumeração de contas, portanto, não use a resposta para informar se a pessoa está
cadastrada — ele não informa isso.

O envio requer um serviço de e-mail configurado no backend, caso contrário o
`sendMagicLink` responderá com 503 `EMAIL_NOT_CONFIGURED`.

## One-Time Codes

Um código de seis dígitos por e-mail, para os mesmos casos em que um link é inconveniente — um aplicativo
nativo, um segundo dispositivo ou um navegador que corrompe links.

```typescript
const { expiresInSeconds } = await client.auth.sendEmailOtp("user@example.com");

// The address goes back with the code, because the code is only valid for it.
const { user } = await client.auth.verifyEmailOtp("user@example.com", "418293");
```

Enviar o endereço com o código é o que impede que uma tentativa de adivinhar o código de seis dígitos seja feita
contra todas as contas de uma vez, restringindo-a a *uma* única conta.

## Sessões Anônimas

Autentique um visitante sem nenhuma credencial, para que ele possa começar a usar o aplicativo
antes de ter um motivo para se cadastrar:

```typescript
const { user } = await client.auth.signInAnonymously();
user.isAnonymous;   // true
```

A conta é real: ela possui id, roles e uma sessão, de modo que a segurança em nível de linha (row-level security)
restringe suas linhas exatamente como faria com um usuário cadastrado. O que ela não tem é
uma forma de retorno — ninguém pode fazer login *como* ela uma segunda vez, portanto tudo o que pertence a ela é
perdido com a sessão.

`linkAnonymous` é a forma de torná-la permanente. O usuário **mantém seu id**, garantindo que
tudo o que ele criou enquanto anônimo continue sendo dele:

```typescript
await client.auth.linkAnonymous("user@example.com", "correct-horse-battery");
```

| Falha | Significado |
|-------|-------------|
| `ANONYMOUS_AUTH_DISABLED` (403) | O backend não habilitou a autenticação anônima ou a desativou desde que este convidado fez login: um convidado só se torna uma conta enquanto `allowAnonymous` estiver ativado |
| `REGISTRATION_DISABLED` (403) | O cadastro está desativado no backend, e converter-se em uma conta conta como cadastro |
| `NOT_ANONYMOUS` (400) | A sessão atual pertence a uma conta comum |
| `EMAIL_EXISTS` (409) | O endereço já possui uma conta — faça login nessa conta |

Um convidado que nunca mais retorna permanece como uma linha no banco. Um administrador pode
limpá-los com `client.admin.listGuests()`, `client.admin.deleteGuest(uid)` e
`client.admin.deleteGuests({ lastSeenBefore })`, ou no Corabase Cloud com
[`cora cloud guests`](/docs/cli/cloud/#guests). Essas ações afetam apenas convidados,
e `deleteGuests` opera em lotes: repita enquanto `remaining` não for 0, com
`offset` definido com a quantidade já ignorada até então.

## Vinculando um Provedor a uma Conta Existente

`signInWithGoogle` e métodos semelhantes realizam o *login* do usuário. Já o `linkProvider` vincula a
identidade de um provedor à conta que já está conectada, permitindo que a mesma pessoa retorne
por qualquer uma das opções:

```typescript
await client.auth.linkProvider("google", { idToken });
```

A sessão já comprova a posse da conta, portanto, ao contrário do login, isso não
exige que o provedor tenha verificado o e-mail, e os dois endereços não precisam
coincidir. A operação é bem-sucedida de forma idempotente (`alreadyLinked: true`) quando essa identidade
já estiver vinculada a esta conta, e falha com `IDENTITY_ALREADY_LINKED` (409) quando
pertencer a outra conta.

## Buscando um Usuário por E-mail

```typescript
const profile = await client.auth.findUserByEmail("user@example.com");
// { uid, displayName, photoURL } | null
```

Três campos não confidenciais e nada mais — o suficiente para exibir "você está convidando
Jane" antes do envio do convite. Requer ativação: permitido apenas para chamadores autenticados e retorna 404
a menos que o backend defina `AUTH_ALLOW_USER_LOOKUP=true` (`auth.allowUserLookup`).

## Autenticação Multifator

Cadastro de fator, a segunda etapa de login, códigos de recuperação e remoção de fator: [Autenticação Multifator](/docs/sdk/multi-factor-authentication/).

## Sair (Sign Out)

```typescript
await client.auth.signOut();
```

Isso revoga o token de atualização (refresh token) no servidor, limpa a sessão local e emite um evento `SIGNED_OUT`.

## Gerenciamento de Sessão

### Obter a Sessão Atual

```typescript
const session = client.auth.getSession();
// { accessToken, refreshToken, expiresAt, user } | null
```

**Nunca armazene o objeto de sessão.** `getSession()` é um snapshot. Cada renovação
do token de acesso, aproximadamente a cada hora, substitui a sessão por um novo
objeto. Portanto, uma sessão retida desde o carregamento da página carregará um token que o servidor recusará
assim que expirar, e a aplicação parecerá desconectada. Leia a sessão apenas quando precisar
dela.

### Enviar o Token para as Suas Próprias Rotas

Chamar uma função em `backend/functions/` não requer manipulação de token:
`client.functions.invoke` renova o token antes de enviar e tenta novamente uma vez em
caso de 401.

```typescript
const saved = await client.functions.invoke("progress", { level: 3 }, { path: "save" });
```

Para qualquer outra requisição, solicite o token a cada chamada com `getAccessToken()`.
Ele renova tokens expirados ou prestes a expirar, aguarda a restauração da sessão
no carregamento da página e retorna `null` quando ninguém estiver conectado.

```typescript
const token = await client.auth.getAccessToken();
await fetch("https://other.example.com/upload", {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: file
});
```

### Obter Usuário Atual (Verificado pelo Servidor)

```typescript
const user = await client.auth.getUser();
// Fetches the user from the backend (GET /auth/me)
```

### Atualizar Perfil do Usuário

```typescript
const updatedUser = await client.auth.updateUser({
    displayName: "Jane Doe",
    photoURL: "https://example.com/avatar.jpg"
});
```

### Atualizar Token

A atualização do token acontece automaticamente, mas você pode acioná-la manualmente:

```typescript
const session = await client.auth.refreshSession();
```

Uma requisição nunca é enviada com um token que o cliente sabe que expirou: as requisições
compartilham uma única renovação e são enviadas uma vez, com o novo token. Um token rejeitado
prematuramente pelo servidor ainda passa por uma renovação e, em seguida, uma nova tentativa por requisição.

## Onde a Sessão Fica Armazenada: `authFlowMode`

```typescript
const client = createCorabaseClient({
    baseUrl: API_URL,
    auth: { authFlowMode: "cookie" }
});
```

| Modo | Onde o refresh token fica | Padrão |
|------|---------------------------|--------|
| `"cookie"` | Um cookie **HttpOnly** definido pelo backend. Scripts em execução na sua página não podem lê-lo, o que o torna protegido contra XSS | No navegador |
| `"json"` | Retornado no corpo da resposta, mantido em `storage` (`localStorage` por padrão) | Fora do navegador (Node, workers, React Native), e no navegador quando você passa seu próprio `storage` |

O modo cookie requer `auth.cookieAuth` no backend: o runtime do Corabase (e consequentemente
o Corabase Cloud) sempre o ativa e, a partir da versão 0.30, o `initializeCorabaseBackend`
também, a menos que defina `cookieAuth: false`. O modo JSON funciona com qualquer um: suas
requisições de autenticação incluem `x-corabase-auth-flow: json`, respondidas com o refresh token no
corpo. Um backend anterior à versão 0.29 não envia nenhum para um cliente json, de modo que sua sessão termina
após cerca de uma hora, e o cliente registra nos logs qual modo utilizar (a menos que tenha passado `storage`).

Passar seu próprio `storage` mantém o cliente no navegador em modo json, ideal para um segundo
cliente que mantém seu próprio login separado do cookie da página, como uma sessão de convidado
paralela à conta autenticada. Seu refresh token fica nesse storage, onde scripts da página
podem lê-lo, portanto mantenha a conta principal da página no modo cookie.

## Aguardando a Restauração da Sessão

**Uma sessão restaurada não está disponível na primeira renderização.** O método `getSession()` é
síncrono, portanto, no carregamento da página, ele retorna `null` enquanto a restauração ainda está
em andamento — e, no modo cookie, a restauração está *sempre* em andamento, porque o refresh
token fica em um cookie inacessível pela página, exigindo que o cliente solicite ao servidor
um novo token de acesso.

Lê-lo de forma síncrona é o que causa o efeito visual de "desconectado" (flash) a cada recarregamento da página:

```typescript no-verify
// Wrong: renders the signed-out view for one round trip, every reload.
const session = client.auth.getSession();
if (!session) return <SignIn />;
```

`isInitialized()` resolve assim que o cliente conclui a tentativa — tenha
encontrado uma sessão ou não:

```typescript
async function currentUser() {
    await client.auth.isInitialized();
    return client.auth.getSession()?.user ?? null;
}
```

No React, isso se resume a um único efeito:

```tsx
import { useEffect, useState } from "react";

function useCurrentUser() {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let cancelled = false;
        client.auth.isInitialized().then(() => {
            if (cancelled) return;
            setUser(client.auth.getSession()?.user ?? null);
            setLoading(false);
        });
        return () => { cancelled = true; };
    }, []);

    return { user, loading };
}
```

O hook `useCorabaseAuthController` em `@corabase/app` já faz isso, portanto uma aplicação construída
sobre o template gerado obtém esse comportamento automaticamente. Requisições de dados não precisam aguardar: requisições feitas
durante a restauração são enviadas assim que ela se resolve — como o usuário restaurado ou anonimamente —, evitando que uma
primeira renderização leia uma listagem pública no lugar dos dados do próprio usuário.

Uma restauração que renova o token (um token armazenado expirado ou no modo cookie) chega ao
`onAuthStateChange` como `TOKEN_REFRESHED`; um token armazenado ainda válido é adotado
silenciosamente. Portanto, um listener não pode informar se a restauração terminou: uma inicialização que não
emite nada é indistinguível de uma ainda em andamento. Aguarde com `await isInitialized()`
para essa finalidade e use o listener para alterações posteriores a ela.

`restoreOutcome()` informa como a restauração terminou, uma vez que `isInitialized()` tenha
sido resolvido: `"restored"`, `"none"` (nada a restaurar), `"refused"` (o servidor
recusou a sessão) ou `"unreachable"` (não foi possível alcançar o servidor, portanto
a sessão não foi confirmada nem recusada). No modo cookie, `"unreachable"`
sem sessão é o único caso em que o estado "desconectado" não é garantido como verdadeiro:

```typescript
await client.auth.isInitialized();
if (!client.auth.getSession() && client.auth.restoreOutcome() === "unreachable") {
    console.log("Offline: could not check the session.");
}
```

## Listener de Estado de Autenticação

Reaja a mudanças de autenticação em toda a sua aplicação:

```typescript
const unsubscribe = client.auth.onAuthStateChange((event, session) => {
    // event: "SIGNED_IN" | "SIGNED_OUT" | "TOKEN_REFRESHED" | "USER_UPDATED"
    console.log("Auth event:", event);
    console.log("Session:", session?.user?.email);
});

// Stop listening
unsubscribe();
```

| Evento | Quando |
|-------|------|
| `SIGNED_IN` | Um login ou cadastro foi concluído |
| `TOKEN_REFRESHED` | O token de acesso foi renovado — incluindo a renovação silenciosa que restaura uma sessão no carregamento da página |
| `USER_UPDATED` | `updateUser()` alterou o perfil, `linkAnonymous()` converteu um convidado em conta, `changeEmail()` iniciou uma alteração de endereço ou `confirmEmailChange()` migrou esta conta para o novo endereço |
| `SIGNED_OUT` | Um logout, `revokeAllSessions()` ou uma renovação que falhou em definitivo |

## Gerenciamento de Senha

### Esqueci a Senha

```typescript
const { success, message } = await client.auth.resetPasswordForEmail(
    "user@example.com"
);
```

### Redefinir Senha (com Token)

```typescript
const { success, message } = await client.auth.resetPassword(
    resetToken,
    "newSecurePassword"
);
```

### Alterar Senha (Autenticado)

```typescript
const { success, message } = await client.auth.changePassword(
    "oldPassword",
    "newPassword"
);
```

Todas as outras sessões da conta são encerradas: qualquer outra pessoa ou dispositivo conectado precisará fazer login
com a nova senha. Este dispositivo permanece conectado. O servidor responde com uma nova
sessão e o cliente a adota (emitindo `TOKEN_REFRESHED`).

## Verificação de E-mail

O cadastro envia um link de verificação por e-mail para a nova conta quando o serviço de e-mail estiver
configurado. O método `sendVerificationEmail()` o envia novamente.

```typescript
// Send verification email to the current user
await client.auth.sendVerificationEmail();

// Verify with the token from the email link. Signed in as that account, this
// keeps everything on it.
const { passwordRemoved } = await client.auth.verifyEmail(token);

// Signed out, an account that holds a password answers PROOF_REQUIRED:
try {
    await client.auth.verifyEmail(token);
} catch (e) {
    if (e instanceof Error && "code" in e && e.code === "PROOF_REQUIRED") {
        // Keep the password, and sign in:
        await client.auth.verifyEmail(token, { password });
        // …or verify without it, which removes it:
        // await client.auth.verifyEmail(token, { removeUnproven: true });
    }
}
```

O link comprova o acesso à caixa de entrada, e não quem cadastrou o endereço; portanto, uma senha
que nem a sessão nem a chamada comprovem é removida em vez de mantida — consulte
[Verificação de e-mail](/docs/backend/email-verification/).

Em um backend com `requireEmailVerification`, `signUp()` é resolvido com
`{ confirmationRequired: true, user: null }` e sem sessão: a conta é
autenticada assim que o link for acessado acompanhado de sua senha.

## Alterando o Endereço de E-mail

Um usuário autenticado migra sua própria conta para outro endereço. Nada
é alterado até que o novo endereço responda:

```typescript
// Mails a link to the new address, and a notice to the current one
const { pendingEmail, expiresAt } = await client.auth.changeEmail("jane@new.example");

// On the page the link opens (<frontend>/confirm-email-change?token=…):
const { email, removedProviders } = await client.auth.confirmEmailChange(token);
```

O link tem validade de 24 horas; `getUser()` informa o endereço pendente como
`pendingEmail`. A confirmação não exige sessão, e um cliente conectado com essa
conta adota o novo endereço e emite `USER_UPDATED`. Os motivos de recusa estão listados
em [Alterando um endereço de e-mail](/docs/backend/auth-endpoints/#changing-an-email-address).

## Gerenciamento de Sessão (Múltiplos Dispositivos)

```typescript
// List all active sessions, one per sign-in
const sessions = await client.auth.getSessions();
// [{ id, userAgent, ipAddress, createdAt, isCurrentSession }, …]

// Revoke a specific session
await client.auth.revokeSession(sessionId);

// Revoke ALL sessions (logs out everywhere)
await client.auth.revokeAllSessions();
```

Cada token de acesso identifica a sessão de login à qual pertence, de modo que exatamente uma entrada possui
`isCurrentSession: true`: o dispositivo solicitante. Revogar uma sessão invalida o refresh token
e o access token daquele dispositivo simultaneamente a partir da próxima requisição,
tanto via HTTP quanto por um socket realtime aberto. O encerramento de sessão (`signOut()`) faz o
mesmo para o dispositivo que efetuou o logout. Um token de acesso emitido antes desta versão não
referencia nenhuma sessão e continuará funcionando até expirar, dentro de uma hora.

## Configuração de Autenticação

Consulte a configuração de autenticação do backend:

```typescript
const config = await client.auth.getAuthConfig();
// {
//   hasBuiltInAuthRoutes: boolean,
//   emailPasswordLogin: boolean,
//   registrationEnabled: boolean,   // open right now, bootstrap window included
//   passwordReset: boolean,         // needs an email service
//   adminPasswordReset: boolean,
//   sessionManagement: boolean,
//   profileUpdate: boolean,
//   emailVerification: boolean,
//   magicLink: boolean, emailOtp?: boolean, deviceLogin?: boolean,
//   anonymousLogin: boolean, enabledProviders: string[],
//   providerClientIds?: Record<string, string>,   // public ids, e.g. { apple: Services ID }
//   externalLoginUrl?: string, needsSetup?: boolean, storage?: boolean
// }
```

## Armazenamento de Sessão Personalizado

Por padrão, as sessões são armazenadas no `localStorage`. Você pode personalizar isso com a opção `auth`:

```typescript
import { createCorabaseClient, createCookieStorage } from "@corabase/client";

// Use cookies instead of localStorage
const client = createCorabaseClient({
    baseUrl: import.meta.env.VITE_API_URL,
    auth: {
        storage: createCookieStorage({
            path: "/",
            sameSite: "Lax",
            secure: true
        }),
        autoRefresh: true,       // default: true
        persistSession: true     // default: true
    }
});
```

## Usando seu próprio provedor de autenticação

Clerk, Firebase Auth ou uma sessão que sua aplicação já possui, utilizando uma função de obtenção
de token em vez de `client.auth`: [Seu Próprio Provedor de Autenticação](/docs/sdk/your-own-auth-provider/).

## Formato do Objeto de Usuário

```typescript
// Canonical type — import from @corabase/types
interface User {
    uid: string;
    email: string | null;
    displayName: string | null;
    photoURL: string | null;
    providerId: string;
    isAnonymous: boolean;
    emailVerified?: boolean;
    pendingEmail?: string | null; // an address change waiting for its link
    roles?: string[];          // text[] from the users table
    metadata?: Record<string, unknown>;
}
```

## Próximos Passos

- **[Consultando Dados](/docs/sdk/querying)** — Operações de CRUD e construtor de consultas
- **[Inscrições em Tempo Real](/docs/sdk/realtime)** — Dados em tempo real com WebSockets
- **[Backend de Autenticação](/docs/backend/authentication)** — Configuração de autenticação no servidor
