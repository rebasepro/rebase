---
sourceHash: e374acd04649e3cf
title: Autenticação
sidebar_label: Autenticação
description: Configure a autenticação JWT, provedores OAuth, e-mail SMTP, proteção contra bots e a tabela de usuários no backend do Corabase.
---

A autenticação é dividida em três páginas, porque são três tarefas distintas. Esta trata da **configuração**: o que vai no bloco `auth` e no ambiente.

- [Endpoints and tokens](/docs/backend/auth-endpoints/) — as rotas que o backend monta, os formatos de resposta, MFA, o contexto de banco de dados que uma política enxerga, JWKS e chaves de serviço.
- [Custom auth adapters](/docs/backend/auth-adapters/) — substituindo o provedor integrado por Clerk, Firebase Auth ou uma solução própria.

## Visão geral

O Corabase inclui um sistema completo de autenticação no backend:

- **Tokens JWT** — Fluxo de access token e refresh token com expiração configurável
- **Provedores OAuth** — Google, LinkedIn, GitHub, Microsoft, Apple e outros
- **E-mail SMTP** — Fluxos de redefinição de senha e verificação de e-mail
- **Hooks de autenticação** — Hooks de ciclo de vida para criação de usuários e muito mais
- **Adaptadores de autenticação personalizados** — Conecte Firebase Auth, Auth0, Clerk ou qualquer provedor externo
- **Chave de serviço** — Chave estática para autenticação servidor-para-servidor
- **Auto-bootstrapping** — Fora de produção, o primeiro usuário recebe automaticamente a role admin; uma implantação de produção define seu admin com `CORABASE_ADMIN_EMAIL` / `CORABASE_ADMIN_PASSWORD`

## Configuração

:::note[Onde isso vai]
**Runtime gerenciado:** ambiente — `JWT_SECRET`, `AUTH_*`, `SMTP_*`, `CAPTCHA_*` e os pares de provedor `*_CLIENT_ID` / `*_CLIENT_SECRET`, um para cada um dos doze provedores ([as grafias](#a-sintaxe-das-variáveis-de-ambiente); o da Apple são quatro chaves, não um par). A tabela de usuários é a [`defineAuthTable`](#a-tabela-de-usuários) exportada de `backend/schema/index.ts`.
**Sem rota gerenciada:** `auth.hooks`. Eles são funções; faça eject para passá-los.
**Com eject:** `initializeCorabaseBackend({ auth })` em `backend/src/index.ts`.
:::

O bloco `auth` em `initializeCorabaseBackend` controla toda a autenticação do backend:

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

### O bloco `auth` completo

| Chave | Tipo | Padrão | O que faz |
|-----|------|---------|--------------|
| `jwtSecret` | `string` | — | Segredo de assinatura HS256. Obrigatório em produção |
| `signingKeys` | `JwtSigningKeyConfig[]` | — | Chaves de assinatura assimétrica — veja [Tokens Assimétricos e JWKS](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) |
| `activeKid` | `string` | primeira chave | Qual das `signingKeys` emite novos tokens |
| `accessExpiresIn` | `string` | `1h` | Tempo de vida do access token |
| `refreshExpiresIn` | `string` | `30d` | Tempo de vida do refresh token. Deslizante: cada rotação o renova, portanto este é o tempo que uma sessão sobrevive à **inatividade**. O runtime passa `JWT_REFRESH_EXPIRES_IN`, cujo padrão também é `30d`. Os navegadores limitam o cookie de refresh a 400 dias, portanto um valor maior não traz benefícios no modo cookie |
| `refreshTokenReuseIntervalSeconds` | `number` | `10` | Por quanto tempo um refresh token que foi rotacionado ainda gera um irmão de sua sessão, para que um cliente que perdeu uma resposta de refresh não seja desconectado |
| `refreshTokenReuse` | `"reject" \| "revoke-session"` | `"reject"` | O que acontece quando um refresh token é apresentado após essa janela. `"reject"` o recusa (`TOKEN_ALREADY_USED`) e registra em log, mantendo a sessão: isso não é detecção de reuso, já que quem atualizou primeiro mantém a sessão. `"revoke-session"` encerra todo o login diante de tal repetição (`SESSION_REVOKED`), assim como faz o GoTrue, e o proprietário faz login novamente. `AUTH_REFRESH_TOKEN_REUSE` |
| `requireAuth` | `boolean` | `true` | Exige uma sessão para a API de dados |
| `allowRegistration` | `boolean` | `false` | Abre `POST /api/auth/register`. Fora de produção, o primeiro usuário em uma tabela vazia é aceito de qualquer forma; em produção, o admin é definido com `CORABASE_ADMIN_EMAIL` |
| `disableSelfRegistration` | `boolean` | `false` | Kill switch: também fecha a janela de inicialização do primeiro usuário que `allowRegistration: false` deixa aberta |
| `allowAnonymous` | `boolean` | `false` | Habilita `POST /api/auth/anonymous`. Deliberadamente não limitado por `allowRegistration` — um aplicativo público predominantemente de leitura pode querer sessões sem contas. Transformar um convidado em uma conta (`POST /api/auth/anonymous/link`) é um registro e também precisa de `allowRegistration` — além de `allowAnonymous` permanecer ativado: se desativado, também recusa os convidados que já estão logados, de modo que nenhum pode se tornar uma conta (`403 ANONYMOUS_AUTH_DISABLED`) |
| `allowUserLookup` | `boolean` | `false` | Monta `POST /api/auth/find-user` para fluxos de convite por e-mail |
| `captcha` | `CaptchaConfig` | — | Proteção contra bots nas rotas que enviam e-mails — veja [Proteção contra bots](#proteção-contra-bots) |
| `defaultRole` | `string` | — | Role atribuída a um usuário recém-registrado quando nenhuma é especificada. Não pode ser `admin`, nem uma role declarada que contenha um escopo do plano administrativo: a inicialização recusa ambos |
| `serviceKey` | `string` | — | Chave estática para chamadas servidor-para-servidor — veja [Autenticação por Chave de Serviço](/docs/backend/auth-endpoints/#service-key-authentication) |
| `email` | `EmailConfig` | — | SMTP, para redefinição de senha, verificação, convites e magic links |
| `magicLink` | `boolean` | `false` | Habilita login por e-mail sem senha (magic link). Precisa de `email` configurado; sem isso, as rotas respondem `503 EMAIL_NOT_CONFIGURED` |
| `emailOtp` | `boolean` | `false` | Habilita códigos de login de seis dígitos por e-mail — veja [Códigos de uso único por e-mail](#códigos-de-uso-único-por-e-mail). Mesma exigência de e-mail |
| `deviceLogin` | `{ verificationUrl: string }` | — | Permite que um terminal ou outro dispositivo sem navegador faça login por meio de um — veja [Device sign-in](/docs/backend/device-sign-in/). Requer um banco de dados SQL |
| `magicLinkCreatesUsers` | `boolean` | `false` | Cadastro sem senha: uma solicitação de magic link ou código por e-mail para um endereço sem conta cria uma (sem senha, não verificada até que o link ou código seja usado), enquanto `allowRegistration` estiver ativado. Executa `beforeUserCreate` e atribui a role padrão. Se desativado, essas solicitações não criam nada e respondem a um endereço desconhecido da mesma forma que respondem a um conhecido. `AUTH_MAGIC_LINK_CREATES_USERS` |
| `requireEmailVerification` | `boolean` | `false` | Recusa o login por senha até que o endereço seja verificado e cadastra exigindo confirmação primeiro — veja [Verificação de e-mail](/docs/backend/email-verification/). Precisa de `email`; a inicialização recusa sem ele |
| `cookieAuth` | `CookieAuthConfig \| false` | ativado | Entrega o refresh token como um cookie `httpOnly` `Secure` `SameSite` em vez de no corpo JSON; `false` responde com ele no corpo — veja abaixo |
| `providers` | `OAuthProvider[]` | `[]` | O array canônico de OAuth; os campos de provedores nomeados são resolvidos nele |
| `allowedRedirectUris` | `string[]` | — | Restringe quais URIs de redirecionamento as rotas OAuth aceitam |
| `hooks` | `AuthHooks` | — | `beforeUserCreate`, `afterUserCreate`, `afterUserDelete`, … |

#### Refresh tokens em um cookie `httpOnly`

```typescript no-verify
auth: { cookieAuth: { sameSite: "Lax" } }
```

O refresh token é a credencial de longa duração e, no corpo da resposta, qualquer XSS na página pode lê-lo. `cookieAuth` o mantém em um cookie que os scripts da página não podem acessar: ativado a menos que você o desative, sempre no runtime e, desde a versão 0.30, no `initializeCorabaseBackend`. O token de **acesso** permanece no corpo, para o cabeçalho `Authorization`. Uma requisição com `x-rebase-auth-flow: json` recebe o refresh token no corpo; com `cookieAuth: false`, todas as requisições o recebem, e um cliente no navegador precisa de `authFlowMode: "json"`.

Duas coisas devem ser seguidas, caso contrário o login falha em vez de degradar graciosamente: as requisições fetch do cliente para os endpoints de autenticação precisam de `credentials: "include"`, e o CORS precisa permitir credenciais — o que significa uma lista explícita de origens, nunca `origin: "*"`. `AUTH_COOKIE_SAME_SITE` é a variável de ambiente correspondente a `sameSite`, e `AUTH_COOKIE_SECURE` a `secure`.

O cookie carrega `Secure` a menos que você o desative, e nada na requisição pode inferir isso: lido do protocolo da requisição, que é `http` atrás de qualquer proxy de terminação TLS, ele enviou o token em texto puro. `AUTH_COOKIE_SECURE=false` é a única saída para uma implantação servida em http puro (um endereço de LAN, um appliance), emitindo um aviso na inicialização. `http://localhost` não precisa disso.

| Chave | Padrão | |
|-----|---------|--|
| `cookieName` | `__rb_refresh` | |
| `domain` | domínio atual | |
| `path` | `/` | |
| `sameSite` | `Lax` | `None` é apenas para um frontend genuinamente cross-site |
| `secure` | `true` | Seguro por padrão; `AUTH_COOKIE_SECURE=false` para http simples |

:::caution[Hooks de tabela não são acionados para usuários de auth]
A criação e atualização de usuários pelo sistema de autenticação — cadastro, gerenciamento de usuários pelo admin e OAuth — gravam **diretamente** no repositório de usuários e ignoram o pipeline de salvamento da tabela. Um hook `beforeSave`/`afterSave`/`beforeDelete`/`afterDelete` na tabela de usuários **não** será executado nesses caminhos. Para efeitos colaterais como provisionar uma equipe pessoal no cadastro, utilize os hooks de ciclo de vida de autenticação (`afterUserCreate`, `beforeUserCreate`, `afterUserDelete`, …), que recebem o registro de usuário totalmente preenchido.

O OAuth executa os mesmos hooks que os outros logins: `beforeLogin` (com o endereço do provedor e `"oauth"`), `beforeUserCreate` quando o login cria a conta, `afterUserCreate` e `onAuthenticated`. O `onAuthenticated` também é acionado na atualização de token (`"refresh"`), na redefinição de senha (`"password-reset"`) e em um segundo fator (`"mfa"`). `beforeLogin` não é executado em um refresh, que não é um login. Para suspender uma conta que já está conectada, desative-a com `PUT /api/admin/users/:uid { disabled: true }`: isso recusa cada login e refresh e encerra todas as sessões e tokens vinculados a ela.

`beforeEmailChange(user, newEmail)` é executado quando um usuário autenticado solicita a alteração de sua conta para outro endereço. Uma regra de endereço que você impõe no cadastro em `beforeUserCreate` (apenas seu próprio domínio, por exemplo) também deve ser colocada aqui, caso contrário um membro poderá se cadastrar com um endereço permitido e depois migrar para qualquer outro.

Um hook que recusa a operação (`beforeUserCreate`, `beforeLogin`, `beforeUserDelete`, `beforeEmailChange`) lança um erro (throw). O chamador recebe `400 HOOK_REJECTED` com a mensagem do erro, ou o status que o erro carrega: um `ApiError` ou qualquer erro com um `status` 4xx.
:::

### Proteção contra bots

O rate limiting limita um único chamador. Mil endereços enviando uma requisição cada nunca atingirão uma janela por IP — e `/auth/register`, `/auth/forgot-password` e `/auth/magic-link` enviam e-mails, portanto a conta de um formulário desprotegido é paga na reputação do seu domínio de envio.

```ts
auth: {
    captcha: {
        enabled: true,
        provider: "turnstile",              // or "hcaptcha"
        secret: process.env.CAPTCHA_SECRET
    }
}
```

Ou a partir do ambiente, que é como funciona em uma implantação gerenciada:

```bash
CAPTCHA_PROVIDER=turnstile
CAPTCHA_SECRET=...
CAPTCHA_ROUTES=register,forgotPassword,magicLink,emailOtp   # optional; this is the default
```

O cliente envia o token do widget como `captchaToken` no corpo JSON, ou no próprio cabeçalho `cf-turnstile-response` / `h-captcha-response` do widget. Ambos são aceitos; defina `tokenField` para usar uma chave de corpo diferente.

**O `login` não é protegido por padrão.** Um desafio a cada login penaliza todos os usuários legítimos, e credential stuffing é exatamente o que o rate limiter e o bloqueio de conta mitigam. Adicione-o a `routes` se desejar.

`POST /auth/anonymous/link`, onde um convidado recebe um e-mail e uma senha, conta como cadastro: ele exige o desafio de `register` e executa `beforeUserCreate`, exatamente como `/auth/register`. O login de convidado em si (`POST /auth/anonymous`) não exige desafio.

#### Falha segura (fail closed)

Se o provedor não puder ser alcançado, a verificação falha e a requisição é recusada. Um invasor capaz de provocar essa indisponibilidade poderia, de outra forma, desativar a proteção, que é exatamente o que um desafio não deve permitir.

O custo é que uma interrupção no provedor bloqueia os cadastros. Isso é ruidoso, visível e pode ser desfeito removendo uma única chave de configuração — uma falha muito melhor do que uma silenciosa, notada apenas quando o domínio de e-mail vai parar em uma lista de bloqueio.

#### Configuração incorreta impede a inicialização

`enabled: true` sem nenhum provedor, com um provedor desconhecido ou sem segredo recusa a inicialização. Um desafio silenciosamente ausente enquanto a configuração diz que ele deveria estar lá é a falha que este sistema não pode admitir.

O chamador é informado apenas de que o desafio falhou — nunca se o token estava ausente, malformado, já usado ou se não pôde ser verificado. O motivo exato vai para o log, pois informar isso a um script é dar dicas de como contorná-lo.

### E-mail em desenvolvimento

Sem `SMTP_HOST`, o e-mail de autenticação não tem para onde ir. Em vez de recusar a requisição, um servidor de desenvolvimento captura a mensagem e exibe seus links no terminal:

```
⚠️  No SMTP is configured, so auth email is being captured here instead of sent.
ℹ️  [email] Sign in to Acme → you@example.com
             http://localhost:5173/auth/magic-link?token=…
```

Acesse o link e o fluxo será concluído, em qualquer página que atenda a esse caminho: o CMS serve `/reset-password`, `/verify-email`, `/confirm-email-change` e `/auth/magic-link` para magic links; outro frontend precisa de uma página própria para cada um (consulte [Magic Links](/docs/sdk/authentication/#magic-links) no SDK). Nada no token muda — ele é gerado, armazenado e validado exatamente como seria a partir de uma caixa de entrada real; apenas a entrega é diferente.

Isso fica ativado sempre que todas as três condições forem verdadeiras, e não há configuração que altere isso:

- `SMTP_HOST` não está definido — um servidor de e-mail configurado sempre tem precedência;
- `NODE_ENV` não é `production`. Um e-mail de redefinição de senha capturado carrega um token de redefinição válido, portanto o buffer de captura é um armazenamento de credenciais e não deve existir em produção;
- `FRONTEND_URL` é uma URL `http(s)` absoluta, caso contrário o link enviado por e-mail não terá base e será inválido na chegada.

Se alguma delas não for atendida, `POST /auth/magic-link` e `POST /auth/forgot-password` responderão com `503 EMAIL_NOT_CONFIGURED`, como de costume. Em produção, defina `SMTP_HOST` (ou `auth.email.sendEmail`) para enviar e-mails de verdade.

#### Lendo os e-mails capturados sem um terminal

O log só é útil para quem está olhando para ele. Um servidor no Docker, uma segunda janela ou uma linha que passou da tela deixam um link que foi exibido mas não pode ser encontrado — portanto, a mesma captura é disponibilizada via HTTP:

```
GET    /api/admin/dev/emails      → { enabled: true, messages: [ … ] }
DELETE /api/admin/dev/emails      → empties the mailbox
```

Cada mensagem contém `to`, `subject`, `at`, as partes `html` e `text`, e `links` — as URLs absolutas encontradas no corpo, na ordem do documento, que é a parte que realmente interessa.

Requer o escopo `users:write`, por meio do mesmo controle que o cron, logs e backups usam, e responde com `501 DEV_MAILBOX_UNAVAILABLE` quando não há nada a servir — com o SMTP configurado, o e-mail foi entregue em vez de retido. `NODE_ENV=production` recusa isso independentemente de qualquer outra coisa: o que essas mensagens contêm é um login funcional.

### Códigos de uso único por e-mail

Um magic link abre a sessão no dispositivo em que está a caixa de entrada. Esse é o dispositivo certo em um laptop e o errado em qualquer outro lugar — uma televisão, um terminal, um segundo navegador, um totem de autoatendimento. Um código supera essa barreira, porque a própria pessoa o transporta.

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

O endereço é enviado novamente com o código, e isso não é por conveniência. O que é armazenado é um hash do endereço *junto* com o código; portanto, uma tentativa de adivinhação é feita contra uma conta específica — e não contra todas as contas da tabela simultaneamente, que é o que uma busca apenas por código faria entre um milhão de possibilidades.

O restante do que torna seis dígitos suficientes:

- **Dez minutos** e uso único.
- **Cinco tentativas de verificação por endereço por janela**, indexadas pelo endereço em vez do IP do chamador: o IP pode ser rotacionado pelo invasor, enquanto a conta sob ataque não. As contagens ficam onde quer que esteja o armazenamento de rate-limit da implantação — por réplica por padrão, compartilhado com `CORABASE_RATE_LIMIT_STORE=sql`.
- **Dígitos uniformes**, gerados a partir de `randomInt` em vez do módulo de bytes aleatórios.
- `POST /auth/otp` responde de forma idêntica para um endereço sem conta, de modo que não pode ser usado para descobrir se alguém é cliente.

Ler um código da caixa de entrada comprova a posse do endereço, portanto um login bem-sucedido o marca como verificado — exatamente como faz o clique em um magic link. Em uma conta que ainda não havia sido verificada, essa primeira comprovação também remove o que ninguém comprovou: a senha, qualquer identidade vinculada cujo provedor não tenha verificado o endereço e qualquer credencial emitida na conta antes disso. Veja [Vinculação de contas](#vinculação-de-contas-entre-métodos-de-login).

### Personalização da marca nos e-mails padrão

Os templates integrados de redefinição de senha, verificação, convite, boas-vindas, magic link e alteração de e-mail renderizam um logotipo acima do card. Ele é obtido de `email.logoUrl`:

```ts
email: {
    // …
    appName: "Acme",
    logoUrl: "https://acme.example/logo.png"   // 48×48, absolute https URL
}
```

Deve ser um arquivo **PNG ou JPG em uma URL `http(s)` absoluta**. Clientes de e-mail não renderizam SVG e bloqueiam URIs `data:`, e a imagem é buscada pelo cliente do destinatário em vez do seu servidor — portanto, um caminho relativo, uma URI data ou um arquivo local não renderizará logotipo algum em vez de mostrar uma imagem quebrada. `appName` é usado como texto `alt`, de modo que um cliente com imagens desativadas ainda exibirá o nome.

O fallback é deliberadamente assimétrico. O valor padrão de `appName` é `Corabase`, mas o logotipo só faz fallback para a marca do Corabase enquanto a instalação **não** tiver sido renomeada. Defina `appName` para qualquer outro valor e você não terá nenhum logotipo até definir `logoUrl` — caso contrário, os usuários da Acme receberiam uma marca do Corabase em e-mails assinados pelo domínio da Acme.

Se você substituir um template por meio de `email.templates`, nada disso se aplica: sua função gerencia o corpo inteiro. `templates.emailChange(confirmUrl, user, newEmail)` é o link enviado ao novo endereço quando um usuário altera o seu, e `templates.emailChangeNotice(user, newEmail)` é a notificação enviada ao endereço antigo; `user.email` é o endereço atual em ambos.

### Provedores OAuth

Cada provedor OAuth é configurado com, no mínimo, um `clientId`. Alguns provedores exigem um `clientSecret`:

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

`gitlab` também aceita um `baseUrl` opcional, para uma instância auto-hospedada do GitLab.

#### A sintaxe das variáveis de ambiente

Uma implantação gerenciada ou em pacote não tem um bloco `auth` para edição — ela configura o servidor inteiramente por meio do ambiente —, portanto, cada provedor acima possui um par `<PROVIDER>_CLIENT_ID` / `<PROVIDER>_CLIENT_SECRET`, e ambas as metades precisam ser definidas para que o provedor seja devidamente configurado:

```bash
DISCORD_CLIENT_ID=…
DISCORD_CLIENT_SECRET=…
```

`GET /api/auth/config` então lista `discord` em `enabledProviders`, que é a forma de verificar se o par foi reconhecido.

O Google é configurado apenas com `GOOGLE_CLIENT_ID`: seu fluxo de token de ID não precisa de segredo, portanto `GOOGLE_CLIENT_SECRET` é opcional.

A Apple não tem client secret: o Corabase assina um JWT ES256 por troca. Ela precisa de `APPLE_TEAM_ID`, `APPLE_KEY_ID` e `APPLE_PRIVATE_KEY` (o conteúdo do arquivo `.p8`, incluindo quebras de linha), além de `APPLE_CLIENT_ID` (o Services ID, para a web), `APPLE_BUNDLE_IDS` (IDs separados por vírgula dos seus aplicativos nativos para iOS e macOS) ou ambos. O Services ID é público, portanto `/auth/config` o publica para o botão **Iniciar sessão com a Apple** (Sign in with Apple) do painel de administração.

Duas opções não possuem sintaxe por variável de ambiente e exigem o bloco `auth` (portanto, um backend com eject ou configurado via código): `microsoft.tenantId`, que caso contrário tem como padrão `common` e aceita qualquer tenant do Entra (com qualquer tenant, um endereço só é considerado verificado quando o registro do app emite a declaração `xms_edov`), e `gitlab.baseUrl`, para uma instância auto-hospedada.

Cada campo nomeado é resolvido na inicialização em `auth.providers`, que é o array canônico e o ponto de extensão para qualquer coisa que os campos nomeados não cubram. As entradas são construídas com as factories `create*Provider`, e os dois formatos são mesclados — campos nomeados são anexados após as entradas explícitas:

```typescript no-verify
import { createGoogleProvider, createGitHubProvider } from "@corabase/server";

auth: {
    providers: [
        createGoogleProvider({ clientId: "…", clientSecret: "…" }),
        createGitHubProvider({ clientId: "…", clientSecret: "…" })
    ]
}
```

#### Restringindo as URIs de redirecionamento

```typescript no-verify
auth: { allowedRedirectUris: ["https://admin.example.com/"] }
```

Se deixada indefinida, a única verificação em um redirecionamento OAuth é a correspondência de URI registrada do próprio provedor — o que autoriza **toda** URI registrada naquele cliente OAuth, incluindo a entrada `localhost` que alguém adicionou para desenvolvimento e o host de staging que ninguém removeu. Listar as origens que este backend realmente atende restringe a apenas essas. As URIs são comparadas por origem e caminho; query, fragmento e barra final são ignorados.

### Vinculação de contas entre métodos de login

O que acontece quando alguém se cadastra com e-mail/senha como `ada@example.com` e, mais tarde, clica em "Fazer login com o Google" em uma conta do Google com esse mesmo endereço? O Corabase **vincula os dois em uma única conta**, mas apenas se o provedor declarar o e-mail como verificado. Ele nunca cria silenciosamente uma segunda conta para o mesmo endereço.

Em `POST /api/auth/<provider>`, a ordem de resolução é:

1. **Identidade de provedor conhecida**: se essa identidade exata do provedor já fez login anteriormente, esse usuário é retornado. O e-mail não é consultado.
2. **Conta existente com o mesmo e-mail, provedor verificou o e-mail**: a identidade é vinculada e o usuário faz login nela. Uma conta, duas formas de acesso. Uma conta não verificada é verificada primeiro (veja abaixo).
3. **Conta existente com o mesmo e-mail, provedor não o verificou**: rejeitado com `403 EMAIL_NOT_VERIFIED` e `details.reason` `provider-email-unverified`. Nada é criado ou modificado.
4. **Nenhuma conta com esse e-mail**: uma nova conta é criada, marcada como verificada se o provedor tiver verificado o e-mail.

O passo 3 é o caso crítico para a segurança. Se um e-mail não verificado pelo provedor fosse suficiente para vincular a conta, qualquer pessoa que conseguisse fazer com que um provedor emitisse um endereço que ela não possui poderia assumir o controle da conta correspondente no Corabase. O Google sempre atesta `email_verified` para contas reais do Google, portanto o passo 2 é o caminho padrão para o login do Google; o passo 3 captura principalmente provedores que permitem que os usuários forneçam um endereço não confirmado arbitrário.

O lado da conta também importa. Nada valida previamente o endereço fornecido em `POST /auth/register`, de modo que qualquer pessoa pode registrar o endereço de outra com uma senha, ou entrar com ele por meio de um provedor que não o garanta, e esperar. Vincular o login do Google do legítimo proprietário a essa conta não pode deixar ativa a forma de acesso da outra pessoa.

Um provedor que verificou o endereço, um link de verificação, um magic link, um código por e-mail ou uma redefinição de senha comprovam o endereço e verificam a conta. Em uma conta que ainda não havia sido verificada, a primeira comprovação desse tipo remove a senha (uma redefinição define a nova) e qualquer identidade vinculada cujo provedor não tenha verificado esse endereço, e encerra todas as sessões antes de marcar a conta como verificada: uma senha que ninguém verificou deixa de existir após o primeiro login com o Google. Isso também revoga todas as [chaves de API pessoais](/docs/backend/api-keys/#personal-keys) da conta, remove todos os fatores de MFA e seus códigos de recuperação, e cancela qualquer alteração de endereço pendente. Cada um desses itens poderia ter sido criado a partir de uma sessão da conta antes de seu verdadeiro dono aparecer, e cada um teria sobrevivido àquela sessão: uma chave agindo em nome da conta, um fator que somente seu criador pode responder, um link de confirmação que transfere a conta para outra caixa de entrada.

Um link de verificação mantém o que a pessoa que o acessa também comprova: uma sessão ativa da conta ou sua senha. Veja [Verificação de e-mail](/docs/backend/email-verification/). Contas criadas por um admin via `POST /api/admin/users` são armazenadas como verificadas, de modo que um convidado pode usar o "Fazer login com o Google" imediatamente. Um repositório de autenticação personalizado sem `unlinkUserIdentity` recusa essa comprovação com `409 UNVERIFIED_IDENTITIES` quando houver uma identidade a ser removida.

Esse comportamento não é configurável — deliberadamente não existe opção para vincular com e-mails não verificados.

### Verificação de e-mail

O cadastro envia um link de verificação por e-mail para a nova conta, e acessá-lo mantém apenas o que a pessoa que o acessa também comprova. `requireEmailVerification` faz com que o cadastro exija confirmação prévia. Veja [Verificação de e-mail](/docs/backend/email-verification/).

## Tabelas criadas automaticamente

<span class="since-badge" data-since="0.42">A partir do 0.42</span> Na primeira inicialização, o Corabase provisiona automaticamente o schema `corabase` e as seguintes tabelas no banco de dados:

- **`corabase.users`** — Contas de usuário com e-mail, hash de senha, metadados e uma coluna `roles` text[] (as roles são armazenadas como arrays de texto inline para otimizar consultas e evitar joins).
- **`corabase.user_identities`** — As identidades OAuth vinculadas a cada conta, uma linha por identidade de provedor.
- **`corabase.refresh_tokens`** — Sessões de longa duração contendo refresh tokens com hash, user agents e endereços IP. Inclui um índice exclusivo em `token_hash`. Um login equivale a um `session_id`, compartilhado por todos os tokens rotacionados a partir dele; não há restrição por dispositivo, portanto dois navegadores no mesmo endereço IP são duas sessões. Cada token de uma sessão também carrega seu nível de garantia (`aal`) e como o login foi realizado (`method`, reportado por `providerId`).
- **`corabase.password_reset_tokens`** — Tokens expiráveis de uso único para fluxos de recuperação de senha.
- **`corabase.magic_link_tokens`** — Tokens expiráveis de uso único para login via magic link.
- **`corabase.mfa_factors`** — Métodos de autenticação multifator cadastrados (ex.: segredos TOTP criptografados com AES-256).
- **`corabase.mfa_challenges`** — Logs de verificação rastreando tentativas ativas de verificação de MFA.
- **`corabase.recovery_codes`** — Códigos de backup/recuperação de multifator com hash.
- **`corabase.app_config`** — Armazenamento chave-valor para configurações do sistema.

Tokens que expiram — links de redefinição, magic links e códigos de e-mail, refresh tokens, desafios MFA — são excluídos uma vez por hora após expirarem. A limpeza (sweep) é executada nos processos que detêm os temporizadores (todas as roles, exceto `functions`, em uma implantação dividida, a menos que `CORABASE_CRON_SCHEDULER=false` os remova da `api`) e em uma única instância do cluster: cada hora é reivindicada em `corabase.cron_claims` sob o ID de tarefa `corabase:auth:expired-tokens`, assim como um slot de cron. Com `cronPersistence: false`, não há tabela de reivindicações (claims), e todas essas instâncias executam a limpeza. Um token expirado é recusado quando apresentado, independentemente de a limpeza ter sido executada ou não; a limpeza serve apenas para evitar o crescimento das tabelas.

## Inicialização do primeiro usuário (Bootstrap)

Quando não existem usuários no banco de dados e o servidor **não** está rodando com `NODE_ENV=production`, a primeira pessoa a se registrar torna-se automaticamente um admin. Depois disso, o cadastro passa a ser controlado pela configuração `allowRegistration`.

Em produção essa janela fica fechada, porque um host com nome público fica acessível antes de seu operador se registrar, e quem chegasse primeiro assumiria o controle. Uma implantação em produção define seu primeiro admin pelas variáveis de ambiente — `CORABASE_ADMIN_EMAIL` e `CORABASE_ADMIN_PASSWORD`, criados na inicialização enquanto a tabela ainda estiver vazia — ou atribui a role com a chave de serviço. Com a janela fechada, uma tabela vazia recusa o registro de bootstrap com `SETUP_REQUIRED` (e informa isso explicitamente), uma primeira conta criada via cadastro aberto é uma conta comum, `GET /api/auth/config` nunca reporta `needsSetup`, `POST /api/admin/bootstrap` recusa a requisição e o log de inicialização avisa quando a tabela está vazia e nenhum admin foi especificado.

Em um laptop, isso significa que você sempre pode inicializar um banco de dados limpo sem precisar alimentá-lo (seed) manualmente. Para evitar execuções concorrentes e condições de corrida na geração do schema durante hot reloading (HMR) ou na inicialização, as operações de bootstrap são sincronizadas usando um advisory lock do Postgres:
```sql
SELECT pg_advisory_xact_lock(hashtext('rebase_auth_functions_init'));
```

## A tabela de usuários

Os usuários são armazenados na tabela declarada com `defineAuthTable` em `backend/schema`. É uma tabela comum com as colunas que a autenticação precisa adicionadas, uma política que permite que cada usuário leia sua própria linha e um controle exclusivo de admin na coluna `roles`. Seu bloco `auth` declara as roles, os escopos da aplicação, chaves de API pessoais e os hooks executados quando um admin cria um usuário ou redefine uma senha:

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

[A tabela de usuários](/docs/schema/auth-table/) aborda as colunas, as políticas injetadas, `onCreateUser` e `onResetPassword`; [Roles e escopos](/docs/backend/roles-and-scopes/) aborda o que cada role e escopo concede.

## Próximos passos

- **[Endpoints and tokens](/docs/backend/auth-endpoints/)** — todas as rotas que essa configuração monta
- **[Roles and scopes](/docs/backend/roles-and-scopes/)** — o que cada role pode fazer e como chaves e tokens a restringem
- **[Custom auth adapters](/docs/backend/auth-adapters/)** — integrando seu próprio provedor de identidade
- **[Frontend Authentication](/docs/frontend/authentication/)** — interface de login, controller de autenticação, gerenciamento de usuários
- **[Row-level security](/docs/collections/security-rules/)** — controle de acesso em nível de linha
- **[Typed SDK Authentication](/docs/sdk/authentication/)** — métodos de autenticação no SDK tipado
