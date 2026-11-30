---
sourceHash: c054f617fa4530cc
title: Códigos de erro
sidebar_label: Códigos de erro
description: Todos os códigos de erro que um backend Corabase pode retornar, com seu status HTTP, o que significa e o que fazer a respeito — além do envelope de resposta, X-Request-ID e as regras de details.
---

Toda falha retornada por um backend Corabase usa um único envelope e carrega um
`code` estável. O código é o ponto no qual você deve basear sua lógica condicional: a mensagem é escrita para uma pessoa
e pode ser reformulada, o status é compartilhado por dezenas de problemas diferentes, e o
código não é nenhum dos dois.

## O envelope

```json
{
  "error": {
    "message": "Schema drift: table \"posts\" does not exist.",
    "code": "SCHEMA_DRIFT",
    "details": { "dbCode": "42P01" },
    "requestId": "6f1b2f3e-8a0c-4d1b-9c3e-2a5b7c9d1e0f"
  }
}
```

- **`message`** — legível por humanos. Para um `4xx`, é a mensagem do próprio servidor; para
  um `5xx`, é deliberadamente genérica, pois o texto subjacente pode citar um
  host, uma role ou o nome de uma coluna.
- **`code`** — um dos valores abaixo. Estável entre versões secundárias (minor versions).
- **`details`** — opcional e nunca garantido. Veja as regras abaixo.
- **`requestId`** — presente sempre que a requisição passou pelo middleware de request-ID,
  o que abrange todas as rotas sob `basePath`.

### `X-Request-ID`

Toda requisição sob `basePath` recebe um ID: o cabeçalho `X-Request-ID` do chamador
quando este for um UUID, caso contrário, um novo. Ele é retornado na
resposta como `X-Request-ID`, incluído no envelope de erro como `requestId` e
anexado à linha de log do servidor para aquela requisição.

Essa é a chave de cruzamento. Cite-a em um relatório de bug e um operador poderá encontrar a
linha de log exata que explica a falha, trazendo o motivo que nunca foi
exibido ao cliente.

Enviar o seu próprio é como um rastreamento (trace) sobrevive a um salto (hop): um gateway ou um executor de tarefas que
encaminha o cabeçalho obtém um único ID em todos os serviços que processaram a requisição.
Um valor inválido é ignorado em vez de rejeitado — não vale a pena falhar uma requisição por causa de um cabeçalho malformado
de um chamador — portanto, não presuma que o ID enviado é
o ID recebido. Leia o cabeçalho da resposta.

### O que há em `details`

`details` tem caráter de diagnóstico, não contratual. Três regras o regem:

1. **Qualquer coisa definida explicitamente por uma rota é sempre retornada.** São os
   erros do próprio chamador descritos com precisão: qual campo de filtro era desconhecido,
   qual relação não permite escrita, qual valor não correspondeu ao seu tipo.
2. **Diagnósticos de banco de dados são omitidos em produção.** Quando a falha tem origem
   no Postgres, `details.dbCode` — o SQLSTATE — está sempre presente: ele nomeia
   a classe do problema e não revela nada sobre os dados. `dbMessage`,
   `detail` e `hint` são adicionados apenas quando `NODE_ENV` não for `production`,
   pois o Postgres insere o conteúdo das linhas neles. `23505` relata
   `Key (email)=(a@b.c) already exists.`, o que responderia "esta pessoa está
   cadastrada?" para qualquer endereço que alguém tentasse verificar.
3. **Nunca crie lógica condicional baseada em `details`.** Baseie-se no `code`. O que está sob `details` é
   o que foi útil para uma pessoa naquele ponto de chamada, e isso pode mudar.

## Interpretando um status

| Status | O que diz sobre a requisição |
| --- | --- |
| `400` | Malformada, ou solicitando algo que não existe no schema. Corrija a requisição. |
| `401` | Não autenticado, ou a credencial expirou. Faça login ou renove o token. |
| `403` | Autenticado, mas não permitido. Tentar novamente com a mesma identidade não resolverá. |
| `404` | Rota, tabela ou linha inexistente — ou uma linha que o Row-Level Security oculta. |
| `409` | Um conflito com o estado existente: uma duplicata ou uma gravação concorrente. |
| `413` `415` `422` | O corpo é muito grande, o media type está incorreto ou foi semanticamente rejeitado. |
| `429` | Limite de taxa atingido (Rate limited). Aguarde; a mensagem indica por quanto tempo. |
| `500` | O erro está no servidor ou em seu banco de dados, não no chamador. Verifique os logs. |
| `501` | A rota existe, mas esta implantação não pode atendê-la — um recurso desativado ou não configurado. |
| `502` `503` `504` | Uma dependência estava inacessível, não configurada ou demorou demais para responder. |

## Autenticação e contas

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `AAL2_REQUIRED` | 403 | A rota requer um segundo fator e a sessão possui apenas um. | Complete o desafio de MFA e tente novamente. |
| `ALREADY_VERIFIED` | 400 | O endereço ou fator já foi verificado. | Nada — o estado desejado já é verdadeiro. |
| `ACCOUNT_OUTRANKS_CALLER` | 403 | A conta que está sendo editada, redefinida ou excluída possui uma role ou escopo que o chamador não possui. `details.beyond` os nomeia. | Peça a alguém que os possua para fazer a alteração. |
| `ANONYMOUS_AUTH_DISABLED` | 403 | O login anônimo está desativado neste servidor. | Ative-o ou faça login com uma identidade real. |
| `ANONYMOUS_NOT_ALLOWED` | 403 | Uma sessão de convidado tentou aprovar o login de um dispositivo. Um convidado não tem conta para vincular a um dispositivo. | Faça login com uma conta e depois aprove-o. |
| `API_KEY_SELF_MANAGEMENT_FORBIDDEN` | 403 | Uma chave de API tentou listar, criar, alterar ou revogar chaves de API, sejam do seu próprio tipo ou pessoais. | Gerencie chaves como uma pessoa que possua `keys:write` ou utilizando a service key. |
| `AUTH_MIDDLEWARE_MISSING` | 500 | Uma rota protegida foi executada sem nenhum middleware de autenticação do Corabase antes dela, portanto a credencial do chamador nunca foi inspecionada. | Monte a aplicação por meio do roteador de funções em vez de montá-la diretamente no seu próprio servidor. |
| `BOOTSTRAP_ANONYMOUS` | 403 | O bootstrap do primeiro administrador foi tentado por um chamador anônimo. | Faça login primeiro. |
| `BOOTSTRAP_COMPLETED` | 403 | O primeiro administrador já existe. | Peça a um administrador existente para conceder a role. |
| `BOOTSTRAP_NOT_FIRST_USER` | 403 | O bootstrap é apenas para o primeiríssimo usuário, e este não é ele. | Peça a um administrador existente para conceder a role. |
| `CAPTCHA_FAILED` | 400 | O provedor rejeitou o token de CAPTCHA. | Resolva um novo desafio. |
| `CAPTCHA_REQUIRED` | 400 | A rota requer um token de CAPTCHA e nenhum foi enviado. | Inclua o token. |
| `CHALLENGE_EXHAUSTED` | 401 | Muitas tentativas incorretas para um mesmo desafio de MFA. | Inicie um novo desafio. |
| `CONFIRMATION_REQUIRED` | 400 | Uma operação DDL destrutiva (`DELETE /api/admin/db/tables/:table` ou `DELETE …/columns/:column`) foi chamada sem `{ confirm: "<name>" }`. | Reenvie com o nome exato do destino em `confirm`, ou passe `dryRun: true` para visualizar o SQL. |
| `DDL_REJECTED` | 400, ou 409 quando o objeto já existe | O PostgreSQL recusou uma instrução executada por `/api/admin/db/*` — um tipo, um valor padrão, uma condição de política, um nome já em uso. A mensagem é a do próprio Postgres, e `details.dbCode` é o seu SQLSTATE. | Altere o que a mensagem aponta e reenvie a requisição; `dryRun: true` exibe o SQL previamente. |
| `EXTENSION_NOT_FOUND` | 404 | Tentativa de remover uma extensão que não está instalada (`DELETE /api/admin/db/catalog/extensions/:name`). | Liste as extensões instaladas com `GET /api/admin/db/catalog/extensions`. |
| `NOT_INSTALLED` | 400 | `POST /api/admin/db/insights/queries/reset` em um banco de dados sem a extensão `pg_stat_statements`. | Instale-a a partir de Extensions na visualização do Banco de Dados, ou com `CREATE EXTENSION pg_stat_statements`. |
| `NOT_PRELOADED` | 400 | `pg_stat_statements` está instalado, mas o servidor não o carregou, portanto suas estatísticas não podem ser redefinidas. | Adicione-o a `shared_preload_libraries` e reinicie o Postgres. |
| `SESSION_NOT_FOUND` | 404 | Nenhuma sessão do banco de dados possui esse ID de processo (`POST /api/admin/db/insights/activity/:pid/cancel` ou `/terminate`). Ela pode já ter sido encerrada. | Consulte `GET /api/admin/db/insights/activity` novamente. |
| `SOURCE_NOT_FOUND` | 404 | `?source=` em uma rota `/api/admin/db/insights` ou `/api/admin/db/catalog` indica um banco de dados SQL que este backend não atende. | Escolha um em `GET /api/admin/db/insights/sources`. |
| `TYPE_NOT_FOUND` | 404 | Nenhum tipo enum possui esse schema e nome (`POST /api/admin/db/catalog/types/:schema/:name/values`). | Liste os tipos com `GET /api/admin/db/catalog/types`. |
| `UNAVAILABLE` | 400 | Estatísticas de consulta foram solicitadas ao banco de dados de desenvolvimento em processo, que não as coleta. | Execute contra um servidor Postgres dedicado. |
| `DEVICE_LOGIN_DECIDED` | 409 | O login do dispositivo já foi aprovado ou negado. Um login é decidido apenas uma vez. | Inicie um novo no dispositivo. |
| `DEVICE_LOGIN_EXPIRED` | 410 | O login do dispositivo ultrapassou seus dez minutos antes de ser decidido. | Inicie um novo no dispositivo. |
| `DEVICE_LOGIN_NOT_FOUND` | 404 | Nenhum login de dispositivo possui esse código de usuário. A própria sondagem (poll) do dispositivo responde com os códigos em minúsculas da RFC 8628: `authorization_pending`, `slow_down`, `access_denied`, `expired_token`, `invalid_grant`. | Verifique o código comparando com o exibido no dispositivo. |
| `EMAIL_EXISTS` | 409 | Uma conta com esse endereço já existe — no registro, na alteração de endereço e ao seguir um link de alteração de endereço quando outra conta assumiu o endereço enquanto aguardava. | Faça login ou inicie a redefinição de senha; para alteração de endereço, escolha outro endereço. |
| `EMAIL_NOT_CONFIGURED` | 503 | Magic links ou OTP foram solicitados e o servidor não possui transporte de e-mail. | Configure o SMTP ou use outro método de login. |
| `EMAIL_NOT_VERIFIED` | 403 | Um login OAuth encontrou uma conta com o mesmo endereço, e o provedor não verificou esse endereço, portanto ela não foi vinculada. | Faça login com o método existente e execute `POST /auth/link/<provider>`. |
| `CSRF_REFUSED` | 403 | A proteção CSRF está ativada (`csrf: { origin }`) e uma requisição sem o cabeçalho `Authorization` veio de uma origem fora da lista: um formulário autenticado por cookie postado de outro site, ou uma requisição sem corpo e sem `Origin`. | Envie-a de uma origem permitida, com um corpo JSON ou com um cabeçalho `Authorization`. |
| `FACTOR_NOT_VERIFIED` | 400 | O fator MFA foi cadastrado, mas nunca confirmado. | Confirme o fator. |
| `ID_EXISTS` | 409 | Uma conta já possui o ID mantido por uma importação de contas (`POST /api/admin/users/import`). A importação o relata como `skipped` e mantém a conta como está. | Nada, se a conta já foi importada antes. Caso contrário, omita o `id` ou escolha outro. |
| `IDENTITY_ALREADY_LINKED` | 409 | Essa identidade OAuth pertence a outra conta. | Faça login com ela ou desvincule-a de lá primeiro. |
| `IMPERSONATION_FORBIDDEN` | 403 | Uma requisição enviou `x-rebase-impersonate` e seu chamador não tem permissão para executar uma requisição como outro usuário. Apenas a sessão do próprio administrador conectado pode fazê-lo, nunca uma chave de API ou a service key. | Envie com a sessão de um administrador ou omita o cabeçalho. |
| `IMPERSONATION_INVALID` | 400 | `x-rebase-impersonate` foi enviado vazio. | Envie o UID do usuário que deseja personificar ou omita o cabeçalho. |
| `IMPERSONATION_TARGET_NOT_FOUND` | 404 | `x-rebase-impersonate` não identifica nenhum usuário ativo: nenhuma conta tem esse UID ou ela está desativada. | Verifique o UID. |
| `IMPERSONATION_UNAVAILABLE` | 501 | O módulo de autenticação deste backend não pode executar uma requisição como outro usuário porque seu `AuthAdapter` não possui `resolveUser`. | Implemente `resolveUser` no adapter ou omita o cabeçalho. |
| `IMPERSONATION_UNSUPPORTED` | 400 | `x-rebase-impersonate` foi enviado para uma rota que não oferece suporte à personificação. Apenas a API de dados e funções personalizadas o respeitam, e o socket realtime respeita `impersonate` no `AUTHENTICATE`. | Envie a requisição sem o cabeçalho. |
| `SIMULATION_FORBIDDEN` | 403 | Uma requisição enviou um cabeçalho `x-rebase-simulate-*` (o simulador de RLS) ou consultou `/api/admin/rls-simulator`, e seu chamador não pode simular acesso. Apenas a sessão do próprio administrador conectado pode, nunca uma chave de API ou a service key. | Envie com a sessão de um administrador ou omita os cabeçalhos. |
| `SIMULATION_INVALID` | 400 | A simulação estava malformada: um cabeçalho enviado vazio, `x-rebase-simulate-api-key-id` combinado com uma role ou ID de usuário, ou simulação combinada com `x-rebase-impersonate`. | Especifique uma role (opcionalmente com um UID), um ID de usuário ou um ID de chave de API. |
| `SIMULATION_READ_ONLY` | 403 | Uma escrita, exclusão, `_batch`, reversão de histórico ou uma função personalizada chamada por qualquer verbo que não seja `GET`/`HEAD`/`OPTIONS` continha um cabeçalho `x-rebase-simulate-*`. O acesso simulado é somente leitura: a escrita seria executada como a identidade simulada, não como o administrador. Leituras, incluindo `POST …/query` e `…/count`, continuam funcionando. | Interrompa a simulação para fazer alterações. |
| `SIMULATION_TARGET_NOT_FOUND` | 404 | A simulação aponta para nenhum usuário ativo (um ID de usuário enviado sem role) ou nenhuma chave de API válida. | Verifique o ID ou envie uma role com o UID para simular um UID que não possui conta. |
| `SIMULATION_UNAVAILABLE` | 501 | Este backend não pode simular acesso: seu `AuthAdapter` não possui `resolveUser` para confirmar um administrador, ou uma chave foi especificada em um backend sem chaves de API. | Implemente `resolveUser` ou omita os cabeçalhos. |
| `SIMULATION_UNSUPPORTED` | 400 | Um cabeçalho `x-rebase-simulate-*` foi enviado para uma rota que não oferece suporte a acesso simulado. Apenas a API de dados e funções personalizadas os honram. | Envie a requisição sem os cabeçalhos. |
| `GUEST_REFERENCED` | 409 | Um convidado não pôde ser excluído porque uma linha do próprio projeto o exige, por meio de uma chave estrangeira com `ON DELETE RESTRICT` ou `NO ACTION`. `DELETE /api/admin/guests` relata isso por convidado em `skipped` e continua a execução. | Exclua a linha ou mantenha o convidado. |
| `INVALID_ACCOUNT` | 400 | A conta está em um estado sobre o qual esta operação não pode atuar. | Veja a mensagem. |
| `INVALID_CHALLENGE` | 400 | O desafio de MFA é desconhecido ou expirou. | Inicie um novo. |
| `INVALID_CODE` | 400 / 401 | O código OTP ou MFA está incorreto: 400 para login por código de e-mail (`/auth/otp/verify`), 401 para cadastro ou desafio de MFA. | Tente novamente com o código atual. |
| `INVALID_CREDENTIALS` | 401 | E-mail ou senha incorretos — deliberadamente sem especificar qual deles. | Tente novamente ou redefina a senha. |
| `INVALID_PLATFORM_TOKEN` | 401 | Um token de plataforma `rpt_` foi recusado: assinatura inválida, audience incorreto, expirado ou com tempo de vida além do limite. A mensagem diz qual o motivo. | Solicite à plataforma a geração de um novo token — no Corabase Cloud, execute o comando novamente. |
| `INVALID_SCOPES` | 400 | Uma chave foi solicitada com algo que não é um escopo: malformado, desconhecido ou com um destino não aceito pelo escopo. `details.problems` aponta quais e por quê; `details.validScopes` lista os escopos que uma chave pode conter. Ele omite `keys:read` e `keys:write`, que nenhuma chave pode ter. | Use um nome da lista. Veja [Roles and scopes](/docs/backend/roles-and-scopes/). |
| `INVALID_TOKEN` | 400 / 401 | Um token de verificação, redefinição, magic link ou alteração de endereço está malformado, é desconhecido, já foi utilizado ou expirou (400). Uma credencial de provedor OAuth ou um token de atualização que falha na validação retorna 401. | Solicite um novo link ou faça login novamente. |
| `INVALID_USER_CODE` | 400 | O que foi enviado como código de login do dispositivo não é válido: deve ter oito letras, como `BCDF-GHJK`. | Copie o código exibido no dispositivo. |
| `INVALID_PASSWORD_HASH` | 400 | O `passwordHash` de uma conta importada não é um hash no formato indicado pelo `passwordHashAlgorithm` da requisição: para `bcrypt`, `$2a$`, `$2b$` ou `$2y$`, um custo de 04 a 31, seguido de 53 caracteres. Uma senha em texto puro nessa coluna é a causa comum. | Exporte a coluna na qual o outro sistema armazena o hash (Supabase: `auth.users.encrypted_password`), ou omita-o para que a conta faça login via magic link ou redefinição. |
| `INVALID_ID` | 400 | O `id` de uma conta importada não é permitido para uma conta: vazio, mais de 128 caracteres, caractere fora de letras, dígitos e `_ - . : \|`, um ID reservado (`service`, `anonymous`), ou um valor incompatível com a coluna id da tabela de usuários (não ser um UUID em uma coluna `uuid`). | Corrija o ID ou omita-o para permitir que a tabela gere um. |
| `INVALID_ROLE` | 400 | O nome da role sendo gravada não é uma string, está vazio ou contém `,` `{` `}` `"` `\` ou um caractere de controle. Esses caracteres seriam lidos de volta como outras roles: uma role trafega em um `text[]` do Postgres e na lista separada por vírgulas dividida pelas políticas de RLS, logo `"support,admin"` retornaria como `admin`. `details.problems` nomeia cada uma. | Renomeie a role. Qualquer outro nome é aceito. |
| `KEY_MANAGEMENT_SCOPE` | 400 | Foi solicitado a uma chave o escopo `keys:read` ou `keys:write`. Nenhuma chave pode gerenciar chaves. `details.scopes` os nomeia. | Remova-os da solicitação. |
| `KEY_OUTRANKS_CALLER` | 403 | Um detentor de `keys:write` tentou alterar ou revogar uma service key que possui uma role ou escopo que ele não possui. Apenas um admin gerencia qualquer chave. `details.roles` e `details.scopes` listam o que a chave possui além do chamador. | Peça a um administrador, ou a alguém que os possua, para alterar a chave. |
| `LAST_ADMIN` | 403 | A alteração deixaria o projeto sem nenhum administrador. | Promova outra pessoa primeiro. |
| `MFA_REQUIRED` | 401 | A senha estava correta e a conta tem um segundo fator verificado, portanto o login está apenas pela metade. `details` traz um token de curta duração com escopo para o desafio de MFA — não é uma sessão. | Abra um desafio e responda-o; a resposta ao desafio emite a sessão. |
| `NO_SESSION` | 401 | Nenhum cookie de sessão ou token de atualização foi apresentado. Normal no primeiro carregamento de página. | Faça login. |
| `NOT_ANONYMOUS` | 400 | Uma rota de upgrade de anônimo foi chamada por uma conta real, ou `DELETE /api/admin/guests/:uid` identificou uma. | Nada a atualizar. Para excluir uma conta, use `DELETE /api/admin/users/:uid`. |
| `OAUTH_ERROR` | 401 | O provedor OAuth recusou ou retornou um erro. | Tente novamente o fluxo; a mensagem traz o motivo do provedor. |
| `PERSONAL_KEYS_DISABLED` | 403 | Chaves de API pessoais estão desativadas neste backend. | Defina `personalKeys: true` nas opções `auth` da tabela de autenticação (`defineAuthTable`). |
| `PERSONAL_KEY_NEEDS_ACCOUNT` | 403 | A service key ou uma sessão de convidado tentou usar as rotas de chave pessoal. Nenhuma das duas tem uma conta para a chave representar. | Faça login em uma conta ou crie uma service key sob `/api/admin/api-keys`. |
| `PLATFORM_TOKENS_OFF` | 401 | Um token de plataforma `rpt_` chegou a um servidor que não os aceita: `CORABASE_PLATFORM_TOKEN_KEY` e `CORABASE_PLATFORM_TOKEN_AUDIENCE` não estão definidos. | A plataforma que hospeda o app define ambos durante o deploy; faça um novo deploy ou entre no aplicativo por outro método. |
| `RATE_LIMITED` | 429 | Muitas tentativas feitas por este chamador. | Reduza a frequência; a mensagem informa por quanto tempo esperar. |
| `REDIRECT_URI_NOT_ALLOWED` | 400 | O destino do redirecionamento não está na lista de permissões. | Adicione-o à configuração do provedor. |
| `REGISTRATION_DISABLED` | 403 | O autocadastro está desativado. | Peça a um administrador para criar a conta. |
| `ROLE_EXCEEDS_CALLER` | 403 | As roles sendo concedidas contêm um escopo, ou `admin`, que o chamador não possui. `details.beyond` os nomeia. | Peça a alguém que os possua para conceder a role. |
| `ROLE_EXCEEDS_CREATOR` | 403 | Uma service key recebeu uma role de RLS que seu criador não possui. Apenas um admin pode conceder qualquer role. `details.roles` as nomeia. | Remova a role ou peça a um admin para criar a chave. |
| `ROLE_EXISTS` | 409 | Esse nome de role já está em uso. | Escolha outro nome. |
| `ROLE_LOOKUP_FAILED` | 503 | Não foi possível consultar as roles do chamador — em uma rota de admin ou em uma requisição de dados em um backend com `config.auth`. Fecha o acesso preventivamente em vez de confiar nas roles contidas no token. Um token cujo UID não identifica nenhuma conta, incluindo um UID que a tabela de usuários não suporta, resulta em 401, não neste erro. Um banco de dados inacessível resulta em `DATABASE_UNAVAILABLE`. | Tente novamente; verifique o banco de dados. |
| `SCOPE_EXCEEDS_CREATOR` | 403 | Foi solicitado para uma chave um escopo que seu criador não possui. Uma chave nunca possui mais privilégios do que a conta que a cria. `details.scopes` os nomeia. | Remova-os ou peça a alguém que os possua para criar a chave. |
| `SCOPE_MISSING` | 403 | A credencial não possui o escopo necessário para esta rota, tabela, storage source ou função. `details.requiredScope` o nomeia, destino incluído. | Para uma pessoa, obtenha uma role que declare o escopo. Para uma chave, use uma chave que o contenha. Veja [Roles and scopes](/docs/backend/roles-and-scopes/). |
| `SCOPE_NOT_DECLARED` | 500 | Uma rota protegida com `requireScope` especifica um escopo de aplicativo que este backend não declara, portanto ninguém o possui, nem mesmo um administrador. Um nome que sequer é um escopo, ou um nativo com erro de digitação como `data:raed`, nunca chega a este ponto: `requireScope` lança exceção no momento em que a rota é registrada. | Declare o escopo sob `auth.scopes` na tabela de autenticação ou corrija o nome. Veja [Roles and scopes](/docs/backend/roles-and-scopes/). |
| `SELF_DELETE` | 400 | Um administrador tentou excluir sua própria conta. | Peça a outro administrador para fazê-lo. |
| `SESSION_REVOKED` | 401 | A sessão foi encerrada em outro lugar, todas as sessões foram revogadas ou a conta foi excluída. Todas as portas de entrada que aceitam sessão respondem com este erro para tal access token: a API de dados, storage, funções customizadas e as rotas de admin. O socket realtime recusa o `AUTHENTICATE` com um frame `AUTH_ERROR` trazendo o mesmo código. O SDK tenta renovar, a renovação é recusada e ele encerra a sessão. | Faça login novamente. |
| `ACCOUNT_DISABLED` | 401/403 | Um administrador desativou a conta: login (403), refresh e todos os tokens associados (401) são recusados em todas as portas que aceitam sessão. O socket realtime recusa o `AUTHENTICATE` com um frame `AUTH_ERROR` contendo o mesmo código. | Contate um administrador. |
| `EMAIL_NOT_CONFIRMED` | 403 | `requireEmailVerification` está ativado e o endereço ainda não foi verificado. Respondido apenas se a senha estiver correta; um novo link é enviado por e-mail. | Siga o link enviado por e-mail. |
| `PROOF_REQUIRED` | 409 | `POST /auth/verify-email`: a conta possui uma senha ou identidade que ninguém comprovou, e a requisição não comprova nenhuma das duas. O token não é consumido. | Envie `password` para mantê-la, ou `removeUnproven: true` para verificar sem ela. |
| `UNDELIVERABLE_ADDRESS` | 400 / 409 | Foi solicitada a verificação para um endereço que não pode receber mensagens — o de um convidado, ou o placeholder do X (400) — ou uma conta solicitou alteração para tal endereço (409, `POST /auth/change-email`). | Defina um endereço real primeiro. |
| `EMAIL_UNCHANGED` | 400 | `POST /auth/change-email` informou o endereço atual da conta. | Nada a alterar. |
| `ANONYMOUS_USER` | 403 | Um convidado solicitou a alteração de seu endereço de e-mail; um convidado não possui endereço próprio. | Converta-o em uma conta primeiro (`POST /auth/anonymous/link`). |
| `MFA_NOT_ENROLLED` | 400 | Códigos de recuperação foram solicitados para uma conta sem nenhum segundo fator verificado. | Cadastre um fator primeiro. |
| `HOOK_REJECTED` | 400 | Um hook `beforeUserCreate`, `beforeLogin`, `beforeUserDelete` ou `beforeEmailChange` disparou um erro. A mensagem é a do hook; um hook que selecionou um status 4xx responde com ele. | Veja a mensagem. |
| `INVALID_JSON` | 400 | O corpo da requisição não é um JSON válido. | Envie um corpo no formato JSON. |
| `SELF_DISABLE` | 400 | Um administrador tentou desativar sua própria conta. | Peça a outro administrador. |
| `NOT_SUPPORTED` | 501 | O repositório de autenticação deste backend não suporta a operação solicitada (desativar contas, alterar um endereço). | Reinicie o servidor para que a coluna seja adicionada ou use um repositório compatível. |
| `UNKNOWN_SCOPE_TARGET` | 400 | O alvo de um escopo faz referência a uma tabela, storage source ou função que este backend não atende. `details` lista os destinos válidos. | Corrija o destino. |
| `UNVERIFIED_IDENTITIES` | 409 | Um magic link, código por e-mail ou redefinição de senha confirmou o endereço de uma conta não verificada, e a conta possui uma identidade de login cujo provedor nunca verificou esse endereço. O repositório de autenticação não consegue removê-la (não possui `unlinkUserIdentity`), então a comprovação é recusada em vez de manter essa brecha aberta em uma conta verificada. | Implemente `unlinkUserIdentity` no repositório de autenticação personalizado ou solicite que um administrador revise a conta. |
| `SETUP_REQUIRED` | 403 | O projeto ainda não possui administrador, portanto esta rota não está disponível. | Conclua a configuração do primeiro administrador. |
| `TOKEN_ALREADY_USED` | 401 | Um token de uso único foi reutilizado, ou um refresh token que sofreu rotação há mais tempo do que `refreshTokenReuseIntervalSeconds`. | Solicite um novo ou faça login novamente. |
| `TOKEN_EXPIRED` | 401 | O token ultrapassou seu tempo de validade. | Solicite um novo. |
| `TOO_MANY_USERS` | 400 | Uma chamada a `POST /api/admin/users/import` continha mais de 100 contas. `details.max` indica o limite. | Envie em requisições de até 100; o comando `corabase users import` faz isso por padrão. |
| `USER_NOT_FOUND` | 404 | Nenhuma conta encontrada com esse ID. | Verifique o ID. |
| `WEAK_PASSWORD` | 400 | A senha não atende à [política de senhas](/docs/backend/auth-endpoints/#password-policy) (por padrão 8+ caracteres com uma letra maiúscula, uma minúscula e um dígito) — no cadastro, em uma redefinição ou alteração, ou na definição de senha por um administrador: `POST /api/admin/users`, uma criação na tabela de autenticação via API de dados, `PUT /api/admin/users/:id` ou `POST /api/admin/users/:id/reset-password`. | Escolha uma senha mais forte. Um administrador importando contas pode enviar `skipPasswordPolicy: true` na criação. |

## Dados, consultas e gravações

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `AGGREGATE_MASKED_BY_AFTER_READ` | 400 | Uma agregação que não seja `count()` sem `groupBy` em uma tabela reescrita por um hook `afterRead` (global, de tabela ou o `.transform()` de uma coluna). Uma agregação lê os valores armazenados e nunca executa o hook, portanto uma soma, mínimo, máximo, contagem de campo ou agrupamento revelaria o que o hook oculta. | Use `count()` sem `groupBy`, ou leia as linhas, que passam normalmente pelo hook. |
| `AGGREGATE_NOT_SUPPORTED` | 501 | Este driver não é capaz de computar a agregação solicitada. | Use um driver compatível ou faça o cálculo no cliente. |
| `BRANCHING_UNSUPPORTED` | — | Uma branch do banco de dados foi solicitada pelo WebSocket do Studio no banco de dados de desenvolvimento gerenciado (PGlite), onde a branch *é* o próprio pai e nada seria isolado. A recusa é a mesma emitida por `corabase db branch`. | Aponte `DATABASE_URL` para um Postgres próprio (`corabase dev --docker` inicia um) e crie a branch lá. |
| `BATCH_TOO_LARGE` | 400 | `POST /api/data/_batch` transporta mais operações do que o limite por lote (1000 por padrão). Um lote constitui uma única transação e mantém seus locks por toda a duração. | Envie em partes menores; a mensagem informa o limite e a sua contagem. |
| `BATCH_UNSUPPORTED` | 400 | O driver deste backend não consegue realizar gravações atômicas entre múltiplas tabelas, e uma iteração de gravações individuais não seria atômica nem custaria apenas uma viagem de ida e volta (round-trip). | Envie as gravações como requisições separadas ou como chamadas `/bulk` por tabela. |
| `BULK_TOO_LARGE` | 400 | O corpo da operação em massa (bulk) excede o limite configurado de itens. | Divida a requisição. |
| `BULK_UNSUPPORTED` | 400 | Esta tabela ou driver não oferece suporte a gravações em massa. | Grave as linhas individualmente. |
| `CALLBACK_REJECTED` | 400 / 403 | Um hook de tabela recusou a gravação. Um `throw` em `beforeSave`/`beforeDelete`/`after*` resulta em 400 trazendo a mensagem definida pelo autor; um `beforeDelete` que retorna `false` resulta em 403. `details.stage` informa qual hook, `details.path` a tabela. | Leia a mensagem — ela foi escrita por este projeto, não pelo Corabase. |
| `CALLBACK_RECURSION` | 500 | Gravações disparadas por hooks aninharam-se a mais de 16 níveis de profundidade: uma gravação `context.data` de um hook executa novamente os hooks daquela tabela, e nada na cadeia interrompe o ciclo — geralmente um `afterSave` atualizando sua própria linha incondicionalmente. Toda a gravação sofreu rollback. A mensagem nomeia o hook e a tabela; `details.chain` lista cada etapa de hook → gravação. | Torne a gravação do hook condicional: atue apenas em `status === "new"` ou ignore-a quando `values` já contiverem o que seria gravado. |
| `COMPOSITE_KEY_ADDRESS` | 400 | A tabela possui uma chave composta e o endereço na URL possui uma quantidade diferente de componentes. | Enderece a linha como `<part1>:::<part2>`, com cada parte codificada para URL (URL-encoded), na ordem da chave; `details.primaryKey` lista as colunas. |
| `TABLE_READ_ONLY` | 405 | Uma operação de escrita atingiu uma view (`defineView`). Uma view é somente leitura. Anteriormente `COLLECTION_READ_ONLY`. | Escreva nas tabelas das quais a view lê. Veja [Views](/docs/collections/views/). |
| `TABLE_WITHHELD` | 503 | A tabela está declarada, mas o banco de dados não a protege: o Row-Level Security está desativado, nenhuma das políticas declaradas está presente ou uma política restritiva declarada está ausente. (Uma política permissiva ausente é atendida, com um aviso de boot apontando-a.) Isso ocorre quando o servidor não provisiona suas tabelas (`CORABASE_PROVISION=false`, `provisionSchema: false`, `provision.tables: false`, `CORABASE_MIGRATE_ON_BOOT=none`), e o servidor retém a tabela em vez de expor todas as linhas a qualquer chamador. Uma tabela de junção muitos-para-muitos segue a mesma regra: se ela falhar, as tabelas cujas relações a utilizam são retidas e a mensagem cita a junção; o mesmo vale para tabelas cujo `via` passa por uma tabela retida. Uma leitura ou filtro de relação que passe por uma tabela retida também retorna este código. As demais tabelas continuam sendo servidas. O log de inicialização informa os comandos para protegê-la. | Aplique os comandos apontados no log de inicialização (`corabase db push` faz isso) e reinicie. Ou, se a própria aplicação gerencia o acesso a essa tabela, declare `rlsRequired: false` nela (ou `database({ rls: { required: false } })`) e reinicie. |
| `SQL_NOT_ALLOWED` | 400 | O SQL executado como o chamador (`getSql(c)`, `withAuth(user).sql`) não era uma única instrução pura `SELECT`, `WITH`, `VALUES`, `TABLE`, `INSERT`, `UPDATE`, `DELETE` ou `MERGE`, ou invocou `set_config` ou referenciou `pg_settings`. A identidade do chamador reside nas configurações de sessão, logo qualquer instrução capaz de alterá-las é recusada. | Mantenha o texto da consulta próprio, com uma única instrução e todos os valores parametrizados em `params`. Veja [Custom functions](/docs/backend/custom-functions/#3-getsqlc--sql-as-the-caller). |
| `CURSOR_WITH_OFFSET` | 400 | `?after=` foi combinado com `?offset=` ou `?page=`. Um cursor já especifica onde a página começa, de modo que aplicar um offset sobre ele ignora silenciosamente aquela quantidade de linhas além do cursor — uma lacuna que o chamador não percebe na resposta. | Use um ou o outro. |
| `DISTINCT_NOT_APPLICABLE` | 400 | `?distinct=true` foi combinado com uma busca textual ou consulta vetorial. Ambas atribuem uma pontuação (score) a cada linha, portanto duas linhas nunca são iguais e o `DISTINCT` não agruparia nada — pareceria ter funcionado, mas nada mudaria. | Remova um dos dois parâmetros. |
| `DISTINCT_ORDER_BY_NOT_SELECTED` | 400 | Uma leitura com `distinct` está ordenada por uma coluna que ela não retorna. Um `SELECT DISTINCT` só pode ser ordenado por colunas presentes em sua lista de seleção, caso contrário as linhas agrupadas não têm uma ordem definida. `details.fields` as nomeia. | Adicione esses campos a `?fields=` ou remova-os de `?orderBy=`. |
| `DATABASE_UNAVAILABLE` | 503 | Não foi possível conectar ao banco de dados: a conexão foi recusada ou perdida, o host não foi resolvido, o servidor está iniciando/desligando, ou o banco está fechado para novas conexões (`ALLOW_CONNECTIONS false`, deixado ativo em sua origem caso um `corabase db branch create --force` seja interrompido pela metade; o log do servidor indica o banco, e `corabase db branch list` o reabre). Todas as interfaces retornam este erro, incluindo login, rotas administrativas e o socket realtime (via frame `ERROR`). Enviado com o cabeçalho `Retry-After: 5`. | Tente novamente; o SDK faz isso de forma automática. Verifique se o banco de dados está em execução e acessível pelo servidor. |
| `DB_CONNECTIONS_EXHAUSTED` | 503 | O servidor de banco de dados recusou uma nova conexão por esgotamento de conexões disponíveis (`53300` excesso de clientes, `53400` limite de conexão da role ou do banco atingido). Cada instância do servidor compartilha o `max_connections` do banco, portanto isso ocorre com múltiplas instâncias usando pools grandes sem um pooler. É uma questão de sobrecarga, não de falha; enviado com `Retry-After: 2`. O servidor registra a solução no log uma vez por minuto. | Tente novamente; o SDK faz isso automaticamente. Reduza `DB_POOL_MAX` (ou limite-o com `CORABASE_DB_POOL_MAX`) entre as instâncias, coloque um pooler na frente do banco (`DATABASE_POOLED`) ou aumente `max_connections`. |
| `DB_CONNECT_TIMEOUT` | 503 | Abrir uma nova conexão com o banco de dados demorou mais que `DB_POOL_CONNECT_TIMEOUT`: o banco está lento para aceitar conexões ou há alta latência de rede. Enviado com `Retry-After`. | Tente novamente; o SDK faz isso automaticamente. Verifique a carga do banco de dados e a conectividade de rede com ele. |
| `DB_PERMISSION_DENIED` | 500 | O Postgres recusou a instrução (`42501`): seja por uma política de Row-Level Security negando esta role ou por falta de um `GRANT`. | Veja [Troubleshooting](/docs/troubleshooting/). |
| `DB_POOL_EXHAUSTED` | 503 | Todas as conexões do pool do banco de dados permaneceram ocupadas durante `DB_POOL_CONNECT_TIMEOUT`, impedindo que esta requisição chegasse ao banco. É uma questão de sobrecarga, não de falha; enviado com `Retry-After`. O servidor registra a solução no log uma vez por minuto. | Tente novamente; o SDK faz isso automaticamente. Aumente `DB_POOL_MAX` ou localize as consultas lentas ou transações longas que estão retendo as conexões. |
| `FIELD_NOT_READABLE` | 400 | Um filtro, `orderBy`, `fields`, `select` de agregação ou `groupBy` referencia um campo que as roles deste chamador não têm permissão para ler (`access.read`), ou um caminho aninhado/ordenação agregada aponta para uma relação que ele não pode ler — ou uma operação de campo (`$inc`, `$push`, …) tem como alvo um desses campos, onde uma validação recusada revelaria o valor armazenado. Um campo que não pode ser retornado em nenhuma resposta não pode ser consultado por nenhuma expressão, caso contrário o valor poderia ser deduzido predicado por predicado. Um filtro por relação (`author.salary`) e uma ordenação agregada sobre o campo de uma relação (`max(staff.salary)`) são julgados pela regra do destino. `details.violations` cita cada campo. O driver aplica a mesma regra para leituras feitas no mesmo processo em nome do chamador (`context.data` sob o escopo do chamador) e para buscas vetoriais, includes ou checagens de unicidade. Uma coluna marcada como `.private()` responde como se não existisse: qualquer filtro, `orderBy`, `fields`, `include`, `select` de agregação, `groupBy` ou `vector_search` que a mencione recebe a mesma resposta dada a um campo inexistente (`UNKNOWN_FILTER_FIELD`, `UNKNOWN_ORDER_BY_FIELD`, `UNKNOWN_FIELD`, `UNKNOWN_RELATION`, `UNKNOWN_AGGREGATE_FIELD` ou `UNKNOWN_VECTOR_PROPERTY`), e nenhuma resposta de campo desconhecido a incluirá na lista. | Remova o campo da consulta ou obtenha a role necessária. Veja [Field access](/docs/collections/field-access/). |
| `FIELD_NOT_WRITABLE` | 400 / 403 | O corpo define um campo que as roles deste chamador não têm permissão para gravar (`access.write`). A operação é recusada em vez de ignorar o campo: descartar um campo retornaria sucesso para uma edição que na realidade não ocorreu. O mesmo código recusa gravações via elemento-pai que definam relações não permitidas para o chamador, bem como updates que definam um valor para o campo de `softDelete` — apenas a exclusão pode marcá-lo. O socket realtime responde 403 com este código para gravações através de caminhos aninhados cuja tabela-pai, relação ou tabela de destino não seja atendida ali, em vez de repassar a instrução ao driver sem validação. `details.violations` lista cada campo. | Remova o campo ou obtenha a role necessária. Um campo que ninguém pode gravar retorna `VALIDATION_EXCLUDED_FIELDS`. |
| `FILTERED_USER_WRITE` | 400 | Uma atualização ou exclusão filtrada foi enviada para a tabela de autenticação via HTTP, cujas alterações são avaliadas usuário por usuário antes da execução. | Leia os usuários e execute `updateMany`/`deleteMany` filtrando por ID. |
| `FILTER_REQUIRED` | 400 | Uma gravação filtrada (update ou delete por `where`/`logical`, vinda do SDK ou das rotas bulk) não possui nenhuma condição, o que afetaria todas as linhas da tabela. A operação é recusada antes da execução. | Adicione uma condição. Para alterar todas as linhas intencionalmente, defina uma condição que corresponda a todas elas. |
| `HISTORY_UNAVAILABLE` | 503 | Uma gravação em uma tabela com `history: true` foi recusada porque o registro de histórico não pôde ser gravado: o banco não possui a tabela `rebase.entity_history` ou, no caso do `openRebase` e `corabase console`, a função `rebase.record_history`. Nenhum backend com histórico habilitado foi inicializado neste banco de dados. Nada foi executado, incluindo hooks; leituras não são afetadas. Lançado por `openRebase` e retornado por backends criados com `provision: false`. | Inicialize o backend uma vez com o histórico ativo e `provision: true` (`corabase dev` faz isso) e tente novamente. |
| `HISTORY_UNSERVABLE` | 501 | O driver de dados da tabela não consegue aplicar as regras de leitura e os hooks `afterRead` sobre as linhas armazenadas (`DataDriver.serveStoredRows`), e o histórico nunca é servido sem tratamento de permissões. O driver Postgres integrado oferece suporte. | Implemente `serveStoredRows` no driver personalizado. Veja [History](/docs/backend/history/). |
| `IDEMPOTENCY_KEY_IN_PROGRESS` | 409 | Uma requisição anterior com a mesma `Idempotency-Key` ainda está em execução. | Tente novamente assim que ela for concluída. |
| `IDEMPOTENCY_KEY_REUSED` | 422 | A mesma `Idempotency-Key` foi enviada em uma requisição diferente: outro método, rota, parâmetros de query ou corpo. | Use uma nova chave ou repita a requisição original. |
| `INVALID_AGGREGATE_FUNCTION` | 400 | `?select=` indicou uma função que não é de agregação (`count`, `sum`, `avg`, `min`, `max`, `countDistinct`, `mode`, `percentile`, `distinct`, `fingerprint`). | Use uma dessas opções; a mensagem lista as disponíveis. |
| `INVALID_AGGREGATE_GROUP` | 400 | Uma transformação de `groupBy` é desconhecida ou incompatível com a coluna: `year`/`month`/`day` em coluna que não seja data, `unnest` em coluna que não seja array. | Use `lower`, `upper`, `year`, `month`, `day` ou `unnest` em uma coluna do tipo apropriado. |
| `INVALID_AGGREGATE_SELECT` | 400 | Uma entrada em `?select=` não segue o padrão `fn(field)`; uma função que não seja `count()` ou `fingerprint()` foi chamada sem indicar campo; `percentile` não possui uma fração entre 0 e 1; ou `fingerprint()` foi solicitado em uma view comum, que não armazena linhas. | Escreva `sum(total)`, `count()`, `percentile(price,0.95)`. |
| `INVALID_AGGREGATE_WINDOW` | 400 | `offset`, `page` ou `orderBy` aplicados em agregação sem `groupBy`, ou cursor em qualquer agregação. Uma agregação sem agrupamento retorna uma única linha, e um grupo não é uma linha que um cursor possa usar como referência. | Adicione `groupBy` ou remova esses parâmetros; pagine grupos usando `offset` ou `page`. Veja [Aggregates](/docs/sdk/aggregates-and-search/#aggregates). |
| `INVALID_BATCH_BODY` | 400 | Uma operação em `/_batch` está sem `op`, `table`, `values` ou `id`, referencia uma tabela que este backend não atende ou reutiliza um nome de `ref`. | Veja a mensagem; ela indica a operação pelo seu índice. |
| `INVALID_BATCH_REF` | 400 | Um `{ "$ref": "<name>.<field>" }` aponta para nenhuma operação anterior, faz referência a uma operação futura ou solicita um campo inexistente na linha referenciada. Apenas referências retroativas são resolvidas. | Defina a operação com `ref` *antes* de referenciá-la. |
| `INVALID_BULK_BODY` | 400 | O corpo da requisição bulk não possui o formato esperado. | Envie o array esperado pela rota: `{ "rows": [...] }` para `POST /bulk`, `{ "updates": [{ "id", "data" }] }` para `PATCH /bulk`, `{ "ids": [...] }` para `POST /bulk/delete`. |
| `INVALID_CONFLICT_RULE` | 400 | A regra de conflito de um upsert (manter duplicatas ou substituir apenas com base em um `where`) foi enviada sem `upsert: true`, ou ambas as regras foram fornecidas juntas. | Envie `upsert: true` acompanhado de apenas uma das duas regras. |
| `INVALID_CONFLICT_TARGET` | 400 | O `on_conflict` / `onConflict` de um upsert referencia colunas sem garantia de unicidade, é enviado sem `upsert: true` ou foi usado em uma criação aninhada, onde uma linha correspondente mudaria para o novo pai. Caso contrário, o Postgres retornaria 42P10 dentro de uma transação que já realizou alterações. Ocorre também com qualquer upsert na tabela de autenticação, onde criação e atualização seguem regras distintas. | Declare `.unique()` na coluna ou um índice `unique`; a mensagem lista os destinos válidos existentes. Na tabela de usuários, envie `POST` para criar e `PATCH` para atualizar. |
| `INVALID_COUNT` | 400 | `?count=` não é `exact` nem `none`. A requisição é rejeitada em vez de adotar o valor padrão: um erro de digitação como `?count=nnone` pagaria pelo processamento da contagem que pretendia ignorar. | Envie `exact` (o padrão) ou `none`. Veja [Skipping the count](/docs/backend/api/#skipping-the-count). |
| `INVALID_CURSOR` | 400 | O cursor `after` não pôde ser lido ou contém um ID incompatível com as colunas-chave da tabela: foi truncado, recodificado ou montado manualmente. Um cursor legível enviado com um `orderBy` diferente daquele em que foi gerado retorna `CURSOR_ORDER_MISMATCH`, também um 400. | Reenvie o `meta.nextCursor` da página anterior sem alterações, mantendo o mesmo `orderBy` ou nenhum. Veja [Pagination](/docs/sdk/pagination/). |
| `INVALID_DELETED_PARAM` | 400 | `?deleted=` não é `include` nem `only`. Rejeitado em vez de ignorado: um `?deleted=true` digitado errado que ocultasse silenciosamente linhas excluídas pareceria funcionar, mas responderia à pergunta oposta. | Envie `include` (ativas e excluídas) ou `only` (apenas excluídas). Omita o parâmetro para retornar apenas linhas ativas. |
| `INVALID_DISTINCT` | 400 | `?distinct=` não é `true` nem `false`. | Envie um desses valores; `1` e `0` também são aceitos. |
| `INVALID_FIELD_OPERATION` | 400 | Um operador `$inc` / `$push` / `$pull` / `$merge` foi usado em um tipo de coluna incompatível, com operando no formato incorreto, com dois operadores no mesmo campo, com erro de digitação ou em uma operação de criação — onde não há valor prévio armazenado sobre o qual operar. | Veja [Writing over REST](/docs/backend/writes/#field-operations); a mensagem indica o campo. |
| `INVALID_FILTERED_WRITE` | 400 | Uma gravação filtrada indicou um caminho por relação (`posts/1/comments`) ou nenhuma tabela. | Grave diretamente na tabela relacionada aplicando um filtro em sua chave de ligação. |
| `INVALID_FILTER_FIELD` | 400 | O filtro referencia uma coluna que não existe nesta tabela. | Verifique a grafia em relação à tabela. |
| `INVALID_FILTER_OPERATOR` | 400 | O operador não é suportado pelo tipo desta coluna — por exemplo, `like` em números ou datas. | Veja [Querying data](/docs/sdk/querying/). |
| `INVALID_FILTER_VALUE` | 400 | O valor do filtro não pôde ser convertido para o tipo da coluna comparada: `?id=eq.abc` em chave inteira, valor fora dos permitidos em um enum, timestamp inválido ou número fora dos limites do tipo. `details.dbCode` traz o SQLSTATE. Também ocorre em condições sem valor, como um nó `logical` sem a chave `value` ou `["!=", undefined]` vindo de um hook ou de `rebase.data`. Isso é recusado em vez de interpretado como teste nulo; `details` informa `field` e `operator`. | Envie um valor compatível com o tipo da coluna. Para ignorar a condição, simplesmente omita-a. Para comparar com SQL NULL, use `null` ou o operador `is-null`. |
| `INVALID_HARD_PARAM` | 400 | `?hard=` não é `true` nem `false`. Qualquer outro valor é recusado em vez de tratado como "não" — um erro de digitação que aplicasse exclusão lógica (soft delete) quando o chamador pretendia expurgar os dados o levaria a acreditar falsamente que os dados foram apagados. | Envie `true` ou `false`. |
| `INVALID_INCLUDE` | 400 | `?include=` está malformado: lista de caminhos inválida ou objeto de opções por relação no formato incorreto. Caminhos aninhados com mais de três níveis retornam `INCLUDE_TOO_DEEP`, também um 400. Rejeitado na borda da API para evitar erro 500 no driver. | Veja a mensagem; ela indica o caminho problemático. |
| `INVALID_INPUT` | 400 | O corpo da requisição falhou na validação. | Veja a mensagem. |
| `INVALID_LIMIT` | 400 | `?limit=` não é um número inteiro entre 1 e o valor máximo (1000 por padrão); limites maiores são recusados, não ajustados. Inscrições realtime solicitando limites fora dessa faixa recebem o mesmo código em um frame `ERROR` via WebSocket. | Reduza o limite e pagine os registros restantes. |
| `INVALID_LOGICAL_GROUP` | 400 | Um agrupador `?or=` / `?and=` / `?not=` está malformado ou aninhado além da profundidade máxima permitida. | Veja a mensagem; ela detalha as regras de simplificação (flattening). |
| `INVALID_OFFSET` | 400 | `?offset=` não é um número inteiro maior ou igual a 0. | Envie um inteiro não negativo. |
| `INVALID_ORDER_BY` | 400 | `?orderBy=` não corresponde a `field`, `field:desc`, `field:desc:last`, ou a um array JSON de `{ field, direction, nulls }` — ou indica direção diferente de `asc`/`desc`, ou posicionamento de NULL diferente de `first`/`last`. | Veja a mensagem; ela lista todas as sintaxes aceitas. |
| `INVALID_PAGE` | 400 | `?page=` não é um número inteiro maior ou igual a 1. A paginação é baseada em 1, logo `?page=0` é considerado um erro e não a primeira página. | Envie `1` ou superior, ou utilize `?offset=`. |
| `INVALID_PARAM` | 400 | Um parâmetro de consulta está malformado. | Veja a mensagem. |
| `INVALID_QUERY_BODY` | 400 | O corpo de `POST …/query` contém um valor não suportado via URL: uma lista para parâmetro de leitura única (`fields`, `limit`, …), um objeto como filtro, ou parâmetros duplicados na URL — `POST …/query` lê todos os parâmetros do corpo. | Especifique cada valor conforme a sintaxe de URL — string, ou lista para filtros repetidos; `where`, `include`, `orderBy` e `vector` aceitam JSON. Veja [Queries too long for a URL](/docs/backend/vector-search/#queries-too-long-for-a-url). |
| `INVALID_VECTOR` | 400 | `?vector=` não é um array JSON de números. | Envie no formato `[0.1,0.2,0.3]`. |
| `INVALID_VECTOR_DISTANCE` | 400 | `?vector_distance=` não é `cosine`, `l2` ou `inner_product`. | Use uma dessas três opções. |
| `INVALID_VECTOR_THRESHOLD` | 400 | `?vector_threshold=` não é um número. | Envie um número válido. |
| `INVALID_WHERE` | 400 | `?where=` não é um objeto JSON mapeando campos para condições. | Envie no formato `{"status":["==","active"]}`. |
| `KEY_IMMUTABLE` | 400 | Uma atualização altera a chave da linha para um valor diferente do endereço atual — seja no corpo ou via `beforeSave`. Uma linha não pode ter sua chave alterada: todos os passos pós-gravação (releitura, `afterSave`, histórico, realtime) a endereçam pela chave original. Operação rejeitada antes da execução de qualquer hook, sem gravações, em todas as interfaces. `details.violations` cita o campo. | Crie a linha com a nova chave e exclua a antiga. Enviar a chave que a linha já possui é permitido. |
| `MISSING_AGGREGATE_SELECT` | 400 | A rota de agregação foi invocada sem `?select=`. | Adicione o parâmetro, por exemplo `?select=count()`. |
| `NOT_A_MATERIALIZED_VIEW` | 400 | `refresh()` foi executado em uma tabela que não é uma view materializada. | Atualize somente views definidas com `defineView(…, { materialized: true })`. |
| `NO_TABLES` | 404 | O projeto não possui tabelas disponíveis: nenhuma declarada em `backend/schema` e nenhuma identificada no banco via introspecção. Se houver tabelas mas o Row-Level Security estiver inativo, a mensagem as lista com o SQL para ativá-lo, e `details.unprotectedTables` as enumera. Anteriormente `NO_COLLECTIONS`. | Crie tabelas — via migration, SQL ou arquivo `defineTable` acompanhado de `corabase db push` — e reinicie. |
| `NOT_FOUND` | 404 | Nenhuma linha com esse ID encontrada na tabela — ou ela está oculta para este chamador pelas regras de Row-Level Security. | Verifique o ID e em seguida as regras de `rls` da tabela. |
| `UNKNOWN_RELATION` | 400 / 404 | `?include=` referencia uma relação inexistente na tabela. O mesmo código retorna **404** quando for o *caminho da URL* que referencia a relação inválida (ex.: `/api/data/authors/1/posts` onde `authors` não declara essa relação) — nesse caso a URL aponta para o vazio, sendo tratada como não encontrada e não requisição inválida. | Verifique o nome da relação — a mensagem lista as disponíveis na tabela. Uma relação inversa precisa estar declarada no pai para permitir navegação. |
| `ORDER_BY_FIELD_NOT_SORTABLE` | 400 | A ordenação referencia um campo que não permite ordenação. | Ordene por uma coluna válida. |
| `PAGE_WITH_OFFSET` | 400 | `?page=` foi combinado com `?offset=` — ou `page` junto de `offset` em um `find()`, rejeitado com o mesmo código pelo client SDK, pelo `rebase.data` em processo e pelo offline client antes do envio da requisição. Ambos descrevem a mesma janela, e antigamente `page` sobrescrevia silenciosamente o `offset`, que nunca era aplicado. | Envie apenas um deles. |
| `PAYLOAD_TOO_LARGE` | 413 | O corpo da requisição excede o limite configurado. | Reduza o tamanho do payload ou aumente o limite permitido. |
| `READ_ONLY_TRANSACTION` | 409 | Um hook `afterRead` tentou realizar uma gravação. Consultas no escopo da requisição rodam em transações `READ ONLY`, portanto nem o hook nem nada chamado por ele pode realizar gravações. | Mova a gravação para fora do ciclo de leitura: execute em uma tarefa em segundo plano, ou via `rebase.dataAsAdmin` em um cron job ou função personalizada. |
| `REFRESH_NOT_SUPPORTED` | 501 | `POST /api/data/<slug>/refresh` foi direcionado a um driver de dados sem suporte a views materializadas. | Não há o que atualizar neste backend. |
| `RELATION_HAS_NO_PIVOT` | 400 | A gravação continha dados de relacionamento (link payload), mas o caminho não alcança seu destino por uma relação `manyToMany` que declare `pivot` — inexistindo linha na junção para armazená-los. | Declare as colunas de `pivot` na relação ou remova o payload da gravação. Veja [Relations](/docs/collections/relations/). |
| `RELATION_MISCONFIGURED` | 500 | Uma relação não pôde ser resolvida no schema registrado. A operação é recusada para evitar inconsistências: omiti-la reportaria sucesso para uma gravação não executada, ou resultado vazio para registros que de fato existem. | Execute `corabase schema generate` se o schema gerado estiver defasado em relação ao banco de dados. |
| `RELATION_NOT_UNLINKABLE` | 400 | A relação não permite desvinculação a partir deste lado. | Execute a gravação a partir do lado proprietário (owning side). |
| `RELATION_NOT_WRITABLE` | 400 | O caminho aninhado não é uma relação que permita gravação, ou uma criação/atualização faz referência a uma relação `via` de múltiplos saltos — somente relações `via` de salto único permitem gravação. `details.fields` lista as chaves `via`. Nada foi gravado. | Grave diretamente nas tabelas intermediárias unidas pela cadeia. Veja [Relations](/docs/collections/relations/#via--an-explicit-join-chain). |
| `RELATION_PIVOT_UNSUPPORTED` | 400 | A relação define colunas de junção, mas esta fonte de dados não suporta gravação nelas. | O vínculo em si é criado com sucesso; apenas o payload associado não é suportado. Verifique as capacidades do driver. |
| `RELATION_SOURCE_KEY_EMPTY` | 400 | A gravação da relação não possui uma chave de origem à qual vincular a associação. | Salve a linha-pai primeiro. |
| `RESULT_TOO_LARGE` | — | Uma instrução executada via `EXECUTE_SQL` no socket realtime — `admin.executeSql` a partir do cliente, consultas de catálogo no painel admin — retornou mais de 128 MB de linhas, impedindo seu envio. Entregue como frame `ERROR` de WebSocket. As execuções no console SQL comum não são recusadas: elas exibem apenas as primeiras linhas. | Adicione `LIMIT`, selecione menos colunas e leia o resultado de forma paginada. |
| `ROW_IN_TRASH` | 409 | A chave informada no upsert pertence a um registro na lixeira (uma linha excluída com soft delete ainda retém sua chave). Um upsert não sobrescreve linhas excluídas, em nenhuma interface: REST `?on_conflict=`, `/bulk`, `/_batch`, no SDK e no socket realtime. Nada foi gravado. | Restaure a linha antes (atualizando o campo de soft delete para `null`) ou expurgue-a com `?hard=true` e repita o upsert. Veja [Soft delete](/docs/collections/soft-delete/). |
| `SCHEMA_DRIFT` | 500 | Uma tabela ou coluna esperada pelo código não existe no banco de dados. | Execute `corabase db push` em desenvolvimento; faça um novo deploy em ambientes gerenciados. |
| `SCORE_CURSOR_UNSUPPORTED` | 400 | `startAfter` foi usado em conjunto com `orderBy: "_score"`. A relevância é calculada dinamicamente por consulta e não armazenada, não podendo servir como chave de cursor. | Pagine os resultados por relevância usando `limit`/`offset`, ou ordene por uma coluna. |
| `SQL_ERROR` | 400 | O banco de dados recusou o SQL escrito manualmente. No socket realtime via `EXECUTE_SQL` isso gera um frame `ERROR` com a mensagem do banco. `POST /api/admin/sql/csv` retorna este erro antes de iniciar o envio do arquivo: erro de sintaxe, tentativa de escrita (o download é somente leitura), múltiplas instruções ou role não permitida para a conexão. | Corrija o SQL. Downloads aceitam uma única instrução `SELECT`, `WITH … SELECT`, `TABLE` ou `VALUES`. |
| `VIEW_NOT_READABLE` | 403 | Um chamador sem nenhuma das roles definidas em `view.roles` tentou ler ou atualizar uma view materializada. Views materializadas não contam com Row-Level Security, sendo servidas integralmente e apenas para essas roles autorizadas. | Consulte utilizando uma das roles permitidas ou adicione a role do chamador a `view.roles`. |
| `TENANT_IMMUTABLE` | 400 | Uma operação moveria uma linha de um tenant para outro. Uma linha não pode mudar de tenant. `details.violations` indica o campo. Uma trigger aplica a mesma regra no banco de dados, logo SQLs executados com a identidade do chamador falham com erro Postgres `42501` e mensagem iniciando com `TENANT_IMMUTABLE`. | Crie a linha no outro tenant e exclua a atual, ou grave utilizando uma role presente em `tenant.bypassRoles`. |
| `TENANT_MISMATCH` | 400 | A gravação especifica um tenant ao qual este chamador não pertence; o banco de dados também a rejeitaria. | Grave em um tenant pertencente ao chamador ou autentique-se com credenciais vinculadas a ele. |
| `TENANT_REQUIRED` | 400 | A tabela possui escopo de tenant e o tenant não pôde ser inferido: a requisição não informa nenhum ou o chamador pertence a múltiplos tenants. | Envie o campo de tenant explicitamente ou autentique-se como chamador associado a exatamente um tenant. |
| `TRANSACTION_ABORTED` | 500 | Uma instrução na transação de escrita falhou e um hook capturou o erro. Como o Postgres já havia abortado a transação, a gravação sofreu rollback e nada foi persistido. Apenas criações, atualizações ou exclusões via `context.data` rejeitadas pelo banco são desfeitas individualmente e podem ser capturadas com segurança. | Permita que a falha lance o erro ou valide os dados antes de rodar a instrução. Veja [Transaction Semantics](/docs/collections/context-data-api/#transaction-semantics). |
| `UNKNOWN_FIELD` | 400 | `?fields=` referencia um campo que a tabela não possui. | Verifique a grafia; a mensagem lista os campos aceitos. |
| `UNKNOWN_AGGREGATE_FIELD` | 400 | Uma agregação ou `groupBy` referencia um campo inexistente na tabela. | Verifique a grafia; a mensagem lista os campos aceitos. |
| `UNKNOWN_FILTER_FIELD` | 400 | O filtro referencia um campo que esta tabela — ou o destino de uma relação — não possui, ou uma coluna `.private()`. | Verifique a grafia; a mensagem lista os campos aceitos. |
| `UNKNOWN_FILTER_OPERATOR` | 400 | O filtro referencia um operador inexistente. | A mensagem lista todos os operadores válidos. |
| `UNKNOWN_MESSAGE_TYPE` | 400 | Um frame do socket realtime possui um `type` desconhecido pelo servidor. Respondido como um frame `ERROR` contendo o `requestId` da requisição para resolução sem estourar timeout. | Verifique o `type` do frame; a mensagem traz o valor recebido. |
| `UNKNOWN_ORDER_BY_FIELD` | 400 | A ordenação referencia um campo inexistente na tabela. | Verifique a grafia; a mensagem lista os campos aceitos. |
| `PRECONDITION_FAILED` | 412 | Um cabeçalho `If-Match` referenciou uma versão da linha que não é mais atual: houve gravação concorrente entre a leitura e esta escrita. Nada foi gravado. | Leia a linha novamente, reaplique as modificações e reenvie com a nova `ETag`. |
| `UNKNOWN_RESPONSE_FIELD` | 400 | `?fields=` solicita um campo que a tabela não possui. | Verifique a grafia; a mensagem lista os campos conhecidos. |
| `UNKNOWN_VECTOR_PROPERTY` | 400 | Uma busca vetorial apontou para uma coluna que não é `col.vector()` nesta tabela. | A mensagem lista as colunas vetoriais da tabela. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | O `Content-Type` não é aceito por esta rota. | Envie o formato especificado na documentação da rota. |
| `UNSUPPORTED_OPTION` | — | Lançado como exceção, não retornado como resposta HTTP: uma gravação via acessador em processo (`context.data` em hook, `rebase.data` em função ou cron) recebeu `ifMatch` ou `idempotencyKey`. Esse mecanismo não suporta checagem de pré-condições nem armazenamento de idempotência, então a opção é rejeitada antes da escrita em vez de ser ignorada. | Remova a opção nesse contexto ou faça a gravação via cliente HTTP, que suporta ambas. |
| `UNSUPPORTED_RELATION_FILTER` | 400 | O filtro percorre uma relação `via`, cujo caminho de junção é configurado em sentido único, impossibilitando correlacionar a subconsulta de volta. | Filtre a partir do lado proprietário. |
| `UNSUPPORTED_RELATION_FILTER_OPERATOR` | 400 | O operador não é compatível com esse campo: relações sem coluna direta na linha corrente são filtradas por associação/pertencimento, e busca por padrão (`like`, `ilike` e negações) aplica-se apenas a texto. | Veja a mensagem; ela indica o que o campo aceita. |
| `VALIDATION_CONSTRAINT` | 400 | Um valor violou uma regra declarada na coluna (`.validate()`, `.notNull()`, `.oneOf()`) — tamanho, intervalo, padrão regex, campo obrigatório, valor fora da lista. Cada item em `details.violations` traz um `code`: `required`, `min_length`, `max_length`, `length`, `min`, `max`, `less_than`, `more_than`, `positive`, `negative`, `integer`, `pattern`, `email`, `url`, `enum`, `min_items`, `max_items`, `unique_items` (array com itens duplicados, incluindo via `$push`), `unique_by` (dois itens de array JSON compartilham o mesmo valor no campo indicado em `uniqueBy`), `date_min`, `date_max`, `geopoint_range`. | Veja a mensagem; ela informa a tabela, a coluna e cada violação. |
| `VALIDATION_EXCLUDED_FIELDS` | 400 | O corpo tenta gravar em coluna marcada como `.private()` ou `.access({ write: [] })` — a mesma regra expressa de duas formas. São campos definidos exclusivamente pelo servidor: hash de senha, token de verificação. Diferente de `FIELD_NOT_WRITABLE`, a resposta é idêntica para qualquer chamador, incluindo `admin`. | Remova o campo. Veja [Field access](/docs/collections/field-access/). |
| `VALIDATION_INVALID_VALUE` | 400 | O valor não corresponde ao tipo da coluna. | Veja a mensagem; ela indica a coluna. |
| `VALIDATION_UNKNOWN_FIELDS` | 400 | O corpo referencia um campo inexistente na tabela — incluindo argumento `id` em tabela cuja chave primária é outro campo. | Verifique a grafia; a mensagem ("Table 'x' has no column 'f'. Known columns: …") lista as colunas válidas. |
| `VECTOR_CURSOR_UNSUPPORTED` | 400 | Um cursor (`after` / `startAfter`) foi associado a uma busca vetorial. Os registros são ordenados por distância calculada dinamicamente a cada consulta, o que inviabiliza seu uso como chave de cursor; listagens vetoriais não retornam `nextCursor`. | Pagine os resultados mais próximos utilizando `limit`/`offset`. |
| `WRITE_DENIED` | 403 | Uma regra de segurança ou política de Row-Level Security recusou a gravação. | Verifique as configurações de `rls` da tabela. |

## `PG_<SQLSTATE>` — uma constraint recusada pelo banco de dados

Uma gravação que o Postgres rejeita por um motivo relacionado aos *dados enviados pelo chamador* responde
com o SQLSTATE embutido no código: `PG_23505`, `PG_23503`, e assim por diante. Trata-se de uma
família de erros, não de uma lista estática — o Postgres possui centenas de SQLSTATEs —, mas apenas duas
classes chegam a esse ponto, pois somente essas decorrem de erro do chamador:

- **classe 23**, violação de integridade de constraint: duplicata, chave estrangeira que
  aponta para registro inexistente, coluna NOT NULL enviada vazia;
- **classe 22**, exceção de dados: valor incompatível com o tipo da coluna.

Todas as demais situações — queda de conexão, coluna ausente, problemas de permissão —
são atribuídas ao servidor e retornam `500`. Portanto, `code.startsWith("PG_")` é uma verificação segura
para "o registro enviado continha dados inválidos", sendo os quatro abaixo os que um cliente
costuma de fato encontrar. `details.dbCode` traz o mesmo SQLSTATE para todos eles, e
a mensagem identifica a constraint violada.

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `PG_22P02` | 400 | O valor não pôde ser interpretado como o tipo da coluna — equivalente de escrita do `INVALID_FILTER_VALUE`. | Envie um valor compatível com o tipo da coluna. |
| `PG_23502` | 400 | Uma coluna `NOT NULL` foi deixada em branco. | Envie o campo ou configure um valor padrão na coluna. |
| `PG_23503` | 400 / 409 | Ao salvar, uma chave estrangeira aponta para registro inexistente (400). Ao excluir, outras linhas continuam referenciando esta (409; chave com `RESTRICT` emite `PG_23001`, também 409). | Crie a linha de destino primeiro ou corrija o ID; para exclusão, remova ou altere o vínculo das linhas que a referenciam. |
| `PG_23505` | 409 | Violação de constraint de unicidade (unique constraint). A mensagem identifica a constraint. | Use um valor diferente ou atualize o registro existente. |

## Armazenamento (Storage)

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `INVALID_LIST_OPTIONS` | 400 | O `maxResults` da listagem de storage não é um inteiro maior ou igual a 1, ou seu `pageToken` não foi gerado pela fonte. Um tamanho de página inferior a 1 costumava retornar página vazia com o mesmo token, travando loops `while (pageToken)`. | Envie um `maxResults` positivo e repasse `nextPageToken` sem alterações. |
| `INVALID_STORAGE_BUCKET` | 400 | Nome de bucket malformado. | Verifique o nome. |
| `INVALID_STORAGE_KEY` | 400 | A chave do objeto está malformada, tenta escapar do prefixo ou está sob um prefixo reservado (`_rebase/renditions/`, `_rebase/maintenance/`). | Verifique a chave. |
| `INVALID_TRANSFORM_OPTIONS` | 400 | Parâmetros de transformação de imagem fora do intervalo ou conflitantes. | Veja [Storage](/docs/backend/storage/). |
| `STORAGE_BROKER_REFUSED` | 502 | O storage da plataforma (`STORAGE_TYPE=platform`) solicitou a assinatura de requisição ao broker de storage da plataforma, que a recusou por motivo não reconhecido por este servidor. A mensagem traz o código e o motivo do broker. | Verifique o status da plataforma; se o problema persistir, informe o código. |
| `STORAGE_FILE_TOO_LARGE` | 413 | O upload excede o `maxBytes` declarado na coluna `col.storage()`. Validado no servidor, não apenas no navegador. `details` traz a coluna, o limite e o tamanho real. | Envie um arquivo menor ou aumente `maxBytes` na coluna. |
| `STORAGE_FILE_TYPE_REFUSED` | 400 | O tipo do upload não consta na lista `accept` da coluna nem nos `allowedMimeTypes` da própria fonte de storage. `details` informa a coluna (ou lista da fonte), a lista permitida e o Content-Type recebido. | Envie um tipo aceito ou expanda `accept` / `allowedMimeTypes`. |
| `STORAGE_MISCONFIGURED` | 502 | O bucket S3 ou GCS configurado para esta fonte não existe ou o provedor rejeitou as credenciais desta implantação. A mensagem identifica o bucket; `details.reason` traz `NoSuchBucket` ou a recusa do provedor. Um bucket ausente costumava retornar "arquivo não encontrado" para qualquer arquivo. | Corrija o nome do bucket (`S3_BUCKET` / `GCS_BUCKET`, `__<KEY>` para fonte nomeada) ou as permissões das credenciais. |
| `STORAGE_NOT_CONFIGURED` | 501 / 503 | Nenhum backend de storage configurado neste servidor, ou nenhum definido como padrão e a requisição não especifica fonte; a mensagem lista as fontes atendidas (501). Upload resumível cuja fonte deixou de existir antes do término retorna 503. | Configure S3, GCS ou armazenamento local, ou informe uma fonte com `?storageId=`. |
| `STORAGE_OBJECT_TOO_LARGE` | 413 | Upload no storage da plataforma requer mais partes do que o object store aceita para um único objeto. | Envie um arquivo menor. |
| `STORAGE_PROVIDER_ERROR` | 502 | O object store recusou uma transferência do storage da plataforma previamente assinada pelo broker, ou respondeu sem os dados necessários para a transferência (upload ID, ETag de uma parte). `details.status` traz o status HTTP do store. | Tente novamente; persistindo, verifique o status da plataforma. |
| `STORAGE_QUOTA_EXCEEDED` | 413 | A cota de storage da plataforma do projeto foi atingida, impedindo o broker de assinar novos uploads. | Remova arquivos ou aumente o limite de armazenamento do projeto. |
| `STORAGE_RATE_LIMITED` | 429 | O broker de storage da plataforma está aplicando rate limit às requisições deste projeto. | Aguarde e tente novamente. |
| `STORAGE_SAME_LOCATION` | 400 | Chamada a `POST /api/admin/storage/move` com `deleteSource` (`corabase storage move --delete-source`) entre duas fontes apontando para o mesmo bucket ou diretório. Cada arquivo seria considerado já existente no destino por ser o mesmo arquivo, e apagar a cópia de origem excluiria a única versão disponível. Nenhuma movimentação ou exclusão foi feita. | Aponte a coluna para a outra fonte; os arquivos já residem lá. |
| `STORAGE_SCAN_INCOMPLETE` | 409 | `DELETE /api/admin/storage/orphans` (`corabase storage orphans --delete`) não conseguiu ler todas as tabelas, o que faria arquivos referenciados por elas parecerem órfãos. Com `?scan=`, a varredura citada foi a que falhou na leitura das tabelas. Nada foi excluído; `details.unscanned` lista cada tabela e a razão da falha. | Corrija os impedimentos de leitura dessas tabelas e execute novamente. |
| `STORAGE_SCAN_NOT_FOUND` | 404 | `GET /api/admin/storage/orphans/scans/:id` ou `DELETE /api/admin/storage/orphans?scan=:id` referencia uma varredura que a fonte não possui. Varreduras são mantidas por 7 dias na fonte em que foram executadas, logo um `storageId` diferente da varredura original também não a encontrará. | Passe o `storageId` correto da varredura ou inicie uma nova varredura. |
| `STORAGE_SCAN_NOT_COMPLETE` | 409 | `DELETE /api/admin/storage/orphans?scan=:id` referencia varredura ainda em estado `queued` ou `running`, ou com status `failed`. Nada foi excluído; `details.status` indica o estado. | Aguarde o término da varredura ou inicie outra. |
| `STORAGE_SCAN_EXPIRED` | 409 | `DELETE /api/admin/storage/orphans?scan=:id` referencia varredura concluída há mais de 15 minutos. Nada foi excluído. | Inicie nova varredura e proceda à exclusão a partir dela. |
| `STORAGE_SCAN_DELETION_STARTED` | 409 | `DELETE /api/admin/storage/orphans?scan=:id` referencia uma varredura cujos órfãos já se encontram em processo de exclusão. | Acompanhe a exclusão via `GET /api/admin/storage/orphans/scans/:id` no campo `deletion`. |
| `STORAGE_SOURCE_NOT_CONFIGURED` | 501 | A fonte de storage está declarada, mas não possui credenciais configuradas neste ambiente. | Configure as variáveis de ambiente necessárias para essa fonte. |
| `STORAGE_UNAVAILABLE` | 503 | O broker de storage da plataforma está inacessível ou momentaneamente impossibilitado de computar os uploads contra a cota. Leituras de arquivos acessados na última hora permanecem ativas durante a indisponibilidade. | Tente novamente em breve. |
| `STORAGE_WRITE_FAILED` | 502 | O backend de storage recusou ou interrompeu a gravação. | Verifique os logs e credenciais do próprio storage. |
| `TRANSFORM_OVERLOADED` | 503 | Volume excessivo de transformações de imagem em processamento simultâneo. | Tente novamente; avalie adotar uma CDN na camada frontal. |
| `UNKNOWN_STORAGE_SOURCE` | 400 / 404 | A requisição informou uma fonte de storage (`?storageId=`) não declarada neste projeto. Um `bucket` não atendido por esta implantação retorna o mesmo código sob status **404** (em listagem, upload, diretório ou upload resumível para S3/GCS) — a ausência está no storage em si, e `details` lista os buckets e fontes existentes. Anteriormente ambos retornavam "arquivo não encontrado", indiferenciável de uma chave simplesmente inexistente. | Declare a fonte em `config/resources.ts` ou consulte `GET /api/storage/sources`. |
| `UPLOAD_LOCKED` | 423 | O `PATCH` de um upload resumível chegou enquanto outro bloco do mesmo upload ainda estava em trânsito — frequentemente causado por um cliente reenviando o bloco em processamento. É recusado em vez de enfileirado, seguindo o padrão do tusd. | Consulte o offset com `HEAD /api/storage/tus/:id` e retome dali; a biblioteca tus-js-client implementa retry e recuo automático. Veja [Resumable uploads (TUS)](/docs/backend/storage-resumable-uploads/). |

## Funções personalizadas

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `FUNCTION_NOT_FOUND` | 404 | Nenhuma função atende a esse nome — ou ela existe, mas suas rotas internas não contemplam o caminho subsequente. Chamadores autenticados recebem a lista do que *está* disponível; chamadores anônimos não, pois tal lista representaria o inventário de endpoints personalizados. Caso o arquivo da função tenha falhado ao carregar, a mensagem informa o chamador autenticado citando o arquivo: permitindo diferenciar erro de digitação de deploy quebrado. Chamadores anônimos recebem resposta padrão de nome desconhecido. | Verifique o nome em `GET /api/functions` ou confira nos logs de inicialização se algum arquivo falhou ao ser carregado. |
| `FUNCTION_TIMEOUT` | 504 | O handler ultrapassou seu tempo limite (timeout). Ele continua em execução; não é possível cancelá-lo a partir daqui. A mensagem e `details` (`{ timeoutMs, source }`) indicam o limite aplicado e onde foi configurado. | Passe um `AbortSignal` nas chamadas externas, declare `timeoutMs` na própria função (`defineFunction(…, { timeoutMs })`, até o teto de `CORABASE_FUNCTIONS_MAX_TIMEOUT_MS`) ou aumente `CORABASE_FUNCTIONS_TIMEOUT_MS`. |
| `FUNCTIONS_UPSTREAM_UNREACHABLE` | 502 | Este processo atua como proxy de funções para outro processo, que não respondeu. | Verifique se o serviço/unidade de funções está em execução. |

## Funções SQL como RPC

`POST /api/rpc/<name>` — veja [SQL functions as RPC](/docs/backend/rpc/). Um argumento inválido gera `VALIDATION_CONSTRAINT` (400), com `details.violations` listando cada campo, similar à API de dados; credencial sem `data:read` retorna `SCOPE_MISSING` (403); RPC pública acima do limite retorna `RATE_LIMITED` (429).

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `RPC_NOT_FOUND` | 404 | Nenhuma função `defineRpc` com esse nome foi exportada de `backend/schema/index.ts`. Apenas funções declaradas podem ser invocadas, logo funções presentes no banco mas não declaradas também retornam este código. | Declare-a com `defineRpc` ou confirme o nome. |
| `METHOD_NOT_ALLOWED` | 405 | A RPC existe, mas foi chamada com método diferente de `POST`. A resposta inclui o cabeçalho `Allow: POST`. | Realize um `POST` com o corpo JSON contendo os argumentos nomeados. |
| `INVALID_RPC_BODY` | 400 | O corpo é um JSON válido, mas não é um objeto de argumentos nomeados (foi enviado array, string, etc.). | Envie `{ "argument": value }`, ou deixe o corpo vazio para funções sem parâmetros. |
| `RPC_ARGUMENTS_MISMATCH` | 400 | Nenhuma assinatura (overload) da função SQL aceita os argumentos enviados: um parâmetro sem valor padrão (`DEFAULT`) foi omitido, ou um parâmetro inexistente foi informado. A mensagem lista os argumentos aceitos. | Envie os parâmetros esperados pela função e marque-os como `.required()` em `args`. |
| `RPC_INVALID_ARGUMENT` | 400 | O Postgres rejeitou o valor para o tipo do parâmetro da função (SQLSTATE classe 22): `"abc"` para um `uuid`, valor fora do enum. | Envie um valor compatível com o tipo do parâmetro. |
| `RPC_EXCEPTION` | 400, ou o status indicado por um SQLSTATE `PTnnn` | A função lançou uma exceção: `RAISE EXCEPTION '…'` responde 400 com sua mensagem, trazendo em `details` os campos `sqlState`, `detail` e `hint`; `RAISE SQLSTATE 'PT404'` responde 404, seguindo o comportamento do PostgREST. | A mensagem reflete o que foi definido na própria função SQL. |
| `RPC_READ_ONLY` | 500 | A função realizou escrita, e RPCs rodam em transação somente leitura por padrão a menos que configuradas com `write: true`. | Adicione `write: true` na declaração `defineRpc`. |
| `RPC_FUNCTION_MISSING` | 500 | A RPC está declarada, mas o banco de dados não possui uma função com esse schema e nome. O Postgres registra nomes sem aspas em letras minúsculas. | Crie a função no banco ou corrija o nome ou `schema` no `defineRpc`. |
| `RPC_AMBIGUOUS` | 500 | Múltiplas sobrecargas (overloads) da função aceitam os argumentos informados. | Remova as sobrecargas que a RPC não deve alcançar ou renomeie-as. |

## Notificações push

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `PUSH_ENDPOINT_REFUSED` | 400 | O endpoint da assinatura não pertence a serviços de push utilizados por navegadores (FCM, Mozilla, Apple, Windows) via `https`. Como o servidor realiza requisições para esse endereço em todo envio, nenhum outro destino é aceito. | Envie o resultado de `PushSubscription.toJSON()` conforme gerado pelo navegador, ou adicione serviços de teste em `push.allowedHosts`. Veja [Push notifications](/docs/backend/push-notifications/#routes). |
| `PUSH_NEEDS_A_USER` | 403 | Uma chave de API ou a service key chamou uma rota de push. Uma inscrição de push representa o navegador de um usuário conectado. | Execute a chamada utilizando a sessão dessa pessoa. |
| `PUSH_NOT_CONFIGURED` | 503 | Notificações push estão ativadas, mas indisponíveis para envio: chaves VAPID ausentes em produção ou tabela de armazenamento não inicializada. A mensagem detalha o motivo. | Configure `CORABASE_VAPID_PUBLIC_KEY`, `CORABASE_VAPID_PRIVATE_KEY` e `CORABASE_VAPID_SUBJECT`. Veja [Push notifications](/docs/backend/push-notifications/#keys). |

## Tarefas cron (Cron jobs)

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `CRON_JOB_ALREADY_EXECUTING` | 409 | Acionamento manual de um cron job que já se encontra em execução — no processo atual ou em outra instância detentora do bloqueio de execução (lease), como um worker executando atrás do processo `api`. Nenhuma nova execução ocorreu. A tentativa ignorada é registrada no histórico da tarefa, com essa entrada constando em `details.log`; a linha informa o processo que está executando a tarefa. | Tente novamente após o término da execução em andamento. Veja [Cron Jobs](/docs/backend/cron-across-instances/#concurrency-guarding). |

## Painéis administrativos e edição de schema

Estes erros indicam que um recurso está desligado ou não configurado, e não que a
requisição continha dados inválidos. Cada um deles também é relatado na respectiva rota `/status` com código `200`,
permitindo ao painel desabilitar o recurso visualmente em vez de exibir um erro.

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `ADMIN_SURFACE_UNAVAILABLE` | 501 | Interface exclusiva de administração acessada em servidor sem autenticação configurada, inviabilizando a distinção entre um administrador e um usuário não identificado. | Configure `auth.jwtSecret` ou forneça um `AuthAdapter`. |
| `BRANCH_DIFF_STALE` | 409 | `POST /api/admin/branches/:name/merge` recebeu o fingerprint de um diff que não corresponde mais ao estado real: a branch ou seu pai sofreram alterações no intervalo. Nenhuma alteração foi persistida. | Obtenha o diff novamente, revise as alterações e execute o merge informando o novo `fingerprint`. |
| `BRANCH_DIFF_UNSUPPORTED` | 501 | A fonte de dados não suporta comparação entre branches: não possui SQL ou suporte a branches (sem conexão admin). | Utilize um backend Postgres com `adminConnectionString` configurado. |
| `BRANCH_MERGE_BLOCKED` | 409 | Uma tabela modificada não pode ser mesclada — criada ou removida pela branch, divergência de colunas ou de chave primária, inexistência de chave primária, volume de linhas acima do limite de pareamento, ou reescrita após a criação da branch (`TABLE_REWRITTEN`). Tabelas cujas linhas não puderam ser pareadas bloqueiam o merge mesmo se sua contagem registrar 0: o total é desconhecido, não zero. `details.tables` lista cada tabela e a razão. Nada foi gravado. | Aplique o schema via migrations primeiro, ou execute o merge com `skipBlocked: true` para ignorar tais tabelas. |
| `BRANCH_MERGE_CONFLICT` | 409 | Linhas foram modificadas simultaneamente na branch e no pai, estando configurado `onConflict: "abort"` (padrão); ou o pai rejeitou parte do merge — linha alterada no meio-tempo, trigger que a ignorou ou política que a ocultou. Nada foi gravado. | Defina a preferência de resolução com `onConflict: "branch"` ou `"target"`, ou gere o diff novamente. |
| `BRANCH_MERGE_FAILED` | 409 | O ambiente pai recusou as linhas da branch durante a instrução de merge — quebra de constraint, valor de enum ou chave estrangeira existente no pai, geralmente decorrente de schemas desiguais. `details` inclui `sqlState`, `table`, `constraint` e `detail`. Nada foi gravado. | Analise as alterações de schema no diff, alinhe o schema pai via migrations ou corrija as linhas na branch antes de repetir o merge. |
| `BRANCH_NOT_FOUND` | 404 | Nenhuma branch encontrada com esse nome no registro. | Consulte `corabase db branch list` ou a aba Branches para verificar as disponíveis. |
| `CONTRACT_UNAVAILABLE` | 404 | O contrato do projeto é exposto apenas quando a autenticação está configurada — ele detalha tabelas e relacionamentos. | Configure a autenticação. A rota `/meta/schema-version` permanece sempre acessível. |
| `DEV_MAILBOX_UNAVAILABLE` | 501 | Nenhuma caixa postal de desenvolvimento ativa. O envio de e-mails só é interceptado localmente quando `SMTP_HOST` não estiver definido e `NODE_ENV` for diferente de production. | Remova `SMTP_HOST` em desenvolvimento ou consulte a caixa postal real. |
| `DOCS_UNAVAILABLE` | 404 | `GET /api/docs` é disponibilizado aos chamadores para os quais `GET /api/schema/tables` descreve tabelas; sem autenticação configurada neste servidor, não há para quem exibi-las. | Configure a autenticação, ou exponha o documento publicamente ativando `enableSwagger: true` (`CORABASE_ENABLE_SWAGGER=true`). |
| `INVALID_CHANGE` | 400 | A alteração de schema proposta está malformada. | Veja a mensagem. |
| `SCHEMA_CHANGE_FAILED` | 400 | A aplicação de uma mudança planejada no schema falhou por razão não coberta por códigos mais específicos. | Veja a mensagem; ela traz o erro original na íntegra. |
| `SCHEMA_CHANGE_UNAPPLICABLE` | 400 | A modificação é válida, porém inaplicável ao schema no estado em que se encontra. | Veja a mensagem. |
| `SCHEMA_EDIT_DIRTY_TREE` | 409 | O repositório contém alterações não commitadas, impedindo a aplicação segura da edição. | Faça commit ou execute stash das alterações e tente novamente. |
| `SCHEMA_EDIT_REFUSED` | 400 | O editor de schema recusou a alteração: o trecho modificado utiliza construções não suportadas para reescrita automática (spreads, funções auxiliares, chaves computadas), ou a operação não é realizada automaticamente (renomear tabela, excluir a última regra). `details.problems` lista as ocorrências. Nada foi modificado. | Veja a mensagem. Aplique a modificação manualmente em `backend/schema`. |
| `SCHEMA_EDIT_DOES_NOT_COMPILE` | 400 | A modificação pode ser aplicada, mas resultaria em um schema que não compila — relação apontando para tabela excluída, regra referenciando coluna inexistente. `details.problems` lista os erros apontados pelo compilador por tabela e coluna. Nada foi gravado. | Modifique as tabelas dependentes primeiro ou faça a alteração manualmente em `backend/schema`. |
| `SCHEMA_EDIT_STALE_FILE` | 409 | Um arquivo a ser reescrito pela edição sofreu alteração em disco após o planejamento da alteração (salvamento em IDE, outro processo). Nada foi modificado. | Recarregue o editor e reaplique as modificações sobre a versão atual do arquivo. |
| `SCHEMA_EDIT_REQUIRES_A_PERSON` | 403 | Uma chave de API ou outro processo automatizado tentou aplicar alterações de schema. | Autentique-se como usuário real ou configure `liveSchema.allowMachineApply`. |
| `SCHEMA_EDITING_NO_COLLECTIONS_DIR` | 501 | A edição de schema em tempo de execução requer `schemaDir` (o diretório `backend/schema`) ou `liveSchema.repository`, e o servidor iniciou sem nenhum dos dois. O código preserva o nome histórico. | Configure um dos dois parâmetros. |
| `SCHEMA_EDITING_NO_REPOSITORY` | 503 | O planejamento funciona, mas não há repositório para commitar as alterações — comum em execuções de bundles compilados ou servidores cujo `backend/schema` não pertence a um repositório git (aplicações de schema exigem commit). | Execute `git init` no projeto e reinicie o servidor (o repositório é detectado no boot) ou configure `liveSchema.repository`. |
| `SCHEMA_EDITING_PROVISIONING_OFF` | 409 | Esta implantação não executa alterações diretas no banco de dados (`CORABASE_PROVISION=false`), impossibilitando a aplicação de alterações pelo painel. | Faça o commit apenas no código-fonte e permita que o processo encarregado da infraestrutura aplique as mudanças ao banco. |
| `SCHEMA_EDITING_UNSUPPORTED` | 503 | Este driver não oferece suporte a planejamento de alterações de schema. | A edição de schema em tempo de execução está disponível para Postgres. |
| `SCHEMA_EDITOR_BAAS_MODE` | 501 | As tabelas são inferidas via introspecção direta do banco de dados, inexistindo arquivos-fonte locais para edição. | Altere o schema através de migrations. |
| `SCHEMA_EDITOR_DISABLED` | 501 | O editor de schema está desativado para este servidor. Bundles compilados sempre retornam este código. | Ative-o configurando `schemaEditor`. Em bundles, defina `CORABASE_LIVE_SCHEMA_REPOSITORY` para editar `backend/schema` via repositório — veja [Live schema editing](/docs/backend/live-schema-editing#from-a-built-bundle). |
| `SCHEMA_EDITOR_MISSING_DEPENDENCY` | 501 | O editor de schema necessita do pacote `ts-morph`, que não se encontra instalado. | Instale-o no pacote que executa o backend e reinicie: `pnpm --dir backend add -D ts-morph@28.0.0` da raiz do projeto, ou `pnpm add -D ts-morph@28.0.0` caso o backend seja a raiz. A mensagem indica o comando exato. |
| `SCHEMA_EDITOR_NO_COLLECTIONS_DIR` | 501 | O servidor não possui `schemaDir` definido, deixando o editor sem destino para escrita. O código preserva o nome histórico. | Defina `schemaDir`. |
| `SCHEMA_EDITOR_PRODUCTION` | 501 | O editor fica desativado sob `NODE_ENV=production`: servidores em produção recompilam os arquivos a partir do repositório a cada deploy, descartando edições manuais feitas localmente. | Edite `backend/schema` em ambiente de desenvolvimento e faça o deploy, ou configure `liveSchema.repository` para versionar as edições diretamente lá. |
| `SCHEMA_UNAVAILABLE` | 404 | Chamada a `GET /api/schema/tables` em um backend sem autenticação configurada: não há chamador para calcular a redução de privilégios das tabelas, e `auth.requireAuth: false` não altera isso. | Configure um adapter de autenticação ou `auth.jwtSecret`. Veja [Endpoints](/docs/backend/endpoints/#schema). |
| `TABLE_NOT_FOUND` | 404 | `GET /api/schema/tables/:slug` referencia uma tabela não servida para este chamador — slug inexistente ou escopos da credencial não abrangem a tabela. | Verifique o slug e os escopos `data:*` da credencial. |
| `UI_PREFERENCES_NEED_A_PERSON` | 403 | `/api/admin/ui-config` foi chamado por chave de API, token de plataforma ou service key. Preferências de interface pertencem a um usuário autenticado. | Autentique-se como um usuário comum. |
| `UI_PREFERENCES_TOO_LARGE` | 413 | As preferências de interface de uma tabela ultrapassam 64 KB. | Reduza o conteúdo salvo: preferências devem armazenar configurações visuais, não dados de aplicação. |
| `UI_PREFERENCES_UNSUPPORTED` | 501 | O driver deste backend não suporta execução de SQL, não persistindo preferências de interface; o painel as armazena no próprio navegador. | Nada a corrigir: configurações permanecem salvas localmente no navegador. |
| `UI_CONFIG_FILE_INVALID` | 500 | O arquivo `frontend/src/cms/ui-config.json`, no qual as preferências de interface do workspace são salvas em desenvolvimento, não é um JSON válido. | Corrija a sintaxe ou delete o arquivo; o painel o recriará no próximo salvamento. |
| `SQL_EXPORT_UNSUPPORTED` | 501 | `POST /api/admin/sql/csv` não consegue realizar o streaming de resultados aqui: o banco em processo de desenvolvimento (PGlite) possui conexão única, e reter um cursor durante o download bloquearia todas as outras consultas; ou a fonte não suporta cursores SQL. | Aponte `DATABASE_URL` para uma instância dedicada do Postgres (`corabase dev --docker` inicia uma) ou inclua `LIMIT` e exporte as linhas visíveis na tela. |
| `SQL_SNIPPETS_NEED_A_USER` | 403 | `/api/admin/sql/snippets` foi acionado com credencial sem usuário associado (service key). Snippets SQL salvos pertencem a uma pessoa conectada. | Autentique-se como um usuário. |
| `SQL_SNIPPETS_UNSUPPORTED` | 501 | A fonte de dados não suporta SQL, inexistindo local para armazenamento de trechos; o console SQL os mantém no armazenamento do navegador. | Nada a corrigir: snippets permanecem salvos localmente por navegador. |

### Reconciliação de schema (Schema reconcile)

O comando [`corabase schema reconcile`](/docs/cli/schema/#corabase-schema-reconcile) gera o plano
via `POST /api/admin/schema/reconcile/plan` e aplica modificações por
`/reconcile/apply`. Uma rejeição inicial não altera nada; apenas `SCHEMA_RECONCILE_FAILED`
pode deixar partes de um plano aplicadas no banco.

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `INVALID_RECONCILE` | 400 | O corpo não é um objeto JSON ou `drop` não corresponde a uma lista de strings `"<table>.<column>"`. | Envie `{ "drop": ["voice_cache.wav"] }` ou omita o atributo `drop`. |
| `SCHEMA_RECONCILE_FAILED` | 400 | Uma das instruções falhou no meio do processo. As instruções anteriores foram executadas e permanecem aplicadas; `details.applied` traz essa lista. | Corrija o ponto apontado na mensagem e gere novo planejamento: o novo plano ignorará o que já foi aplicado. |
| `SCHEMA_RECONCILE_INVALID` | 400 | O plano não pode ser aplicado, e a mensagem indica as razões: `drop` fora do formato `<table>.<column>`, referência a tabela ou coluna inexistente, ou referência a coluna ainda declarada pela tabela. `details.plan` expõe o plano. | Corrija a lista em `drop`. Para remover uma coluna declarada, remova-a do `defineTable`, realize deploy e execute a reconciliação. |
| `SCHEMA_RECONCILE_STALE` | 409 | O banco de dados ou as tabelas mudaram após o plano que você confirmou. `details.plan` contém o plano atualizado. | Revise o novo plano e confirme utilizando seu `digest`. |
| `SCHEMA_RECONCILE_UNCONFIRMED` | 400 | `/reconcile/apply` foi chamado sem o campo `confirm`. | Crie o plano primeiro e passe o `digest` do plano no atributo `confirm`. A CLI automatiza essa etapa ao digitar `yes`. |
| `SCHEMA_RECONCILE_UNSUPPORTED` | 503 | O driver deste backend não suporta planejamento de reconciliação ou não suporta execução de SQL. | A reconciliação requer ambiente Postgres. |

### Por que a tabela de uma branch não pode ser mesclada

`BRANCH_MERGE_BLOCKED` cita cada tabela rejeitada no atributo `details.tables`, usando um
dos seguintes códigos. Esse mesmo código figura na propriedade `blocked` da tabela dentro do diff,
permitindo ao Studio sinalizar o bloqueio antes do clique em **Merge**. Nenhum desses códigos
constitui uma resposta HTTP independente.

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `COLUMNS_DIFFER` | — | As colunas da tabela divergem entre a branch e o pai. Linhas são comparadas apenas com base nas colunas compartilhadas. | Adicione as colunas faltantes no pai via migrations (`corabase db push`) antes de mesclar. Migrations que reescrevem tabelas (mudanças de tipo de coluna) alteram o status para `TABLE_REWRITTEN`: faça o merge antes de tal mudança ou recrie a branch após aplicá-la. |
| `NO_PRIMARY_KEY` | — | A tabela não tem chave primária, inviabilizando o pareamento de linhas individuais; o diff retorna apenas a contagem total de registros. | Defina uma chave primária para a tabela ou transfira as linhas manualmente. |
| `PRIMARY_KEY_DIFFERS` | — | As colunas da chave primária, ou os tipos dessas colunas, diferem entre os ambientes. | Aplique o schema no pai antes de realizar o merge. |
| `TABLE_ADDED` | — | A branch criou esta tabela. Operações de merge nunca criam tabelas novas. | Crie a tabela no ambiente pai via migrations e proceda à mesclagem de suas linhas. |
| `TABLE_DROPPED` | — | A branch removeu a tabela. O merge nunca remove tabelas. | Remova a tabela no pai através de migrations. |
| `TABLE_REWRITTEN` | — | Um dos lados reescreveu todas as linhas da tabela após a criação da branch — alteração no tipo de coluna, `ADD COLUMN` com default volátil, `VACUUM FULL`, `CLUSTER` — fazendo com que todas constem como gravadas recentemente e inviabilizando determinar quem alterou o quê. | Faça o merge da branch antes de executar tais migrations, ou recrie a branch a partir do pai após a migração. |
| `TOO_LARGE` | — | A tabela possui mais linhas em um dos lados do que o limite permitido para pareamento linha a linha do diff (100.000 por padrão, `maxRowsPerTable`). | Aumente `maxRowsPerTable` no diff e no merge, ou transfira os dados por outro mecanismo. |

## Códigos genéricos

Uma rota utiliza um destes códigos quando nenhum outro mais específico se aplicar.

| Código | Status | Significado | O que fazer |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | Requisição malformada, sem erro mais específico correspondente. | Veja a mensagem. |
| `UNAUTHORIZED` | 401 | Não autenticado ou credencial rejeitada. | Faça login ou renove o token. |
| `FORBIDDEN` | 403 | Autenticado, mas sem permissão de acesso. | Tentar novamente com a mesma identidade não resolverá. |
| `CONFLICT` | 409 | Conflito com o estado atual dos dados. | Veja a mensagem. |
| `INTERNAL_ERROR` | 500 | Falha interna no servidor. A mensagem é intencionalmente genérica. | Forneça o `requestId`; o detalhamento consta nos logs. |
| `NOT_CONFIGURED` | 503 | Uma dependência exigida por esta rota não se encontra configurada neste servidor. | Veja a mensagem. |
| `SERVICE_UNAVAILABLE` | 503 | Um serviço essencial para a requisição está inacessível: bucket S3/MinIO ou host consultado via `fetch()` por função que recusa a conexão ou falha no DNS. O log do servidor aponta o host; a resposta HTTP não. Se o banco de dados for o serviço inacessível, o erro é `DATABASE_UNAVAILABLE`. Falhas de conexão com esses serviços respondem com este código. | Tente novamente; consulte os logs do servidor. |

## Mantendo esta página fiel

O comando `pnpm verify:docs` falha se um código gerado pelo servidor estiver ausente
destas tabelas, se uma tabela listar código que o código-fonte não é capaz de gerar, se os status de uma linha
não corresponderem com exatidão aos emitidos pelo código, ou se uma família como `PG_<SQLSTATE>` não contiver
linha para um SQLSTATE com o qual os chamadores possam se deparar. O script responsável é
`tooling/scripts/docs-verify/check-error-codes.mjs`.

O processo valida sua própria integridade primeiro. A checagem analisa os códigos diretamente no TypeScript e não
a partir de um servidor em execução, logo pontos cegos seriam silenciosos por definição: em uma ocasião, o script
não detectava códigos repassados por wrappers de linha única ou definidos após mensagens contendo `)`,
afirmando que "todos os códigos do servidor estão documentados" em uma página que deixava de fora dezessete deles.
Por essa razão, a validação executa casos de teste com essas mesmas características sintáticas antes de inspecionar esta página,
recusando-se a validar caso não consiga identificá-los.
