---
sourceHash: 2770d83ffa857f4d
title: Chaves de API
sidebar_label: Chaves de API
description: "Chaves de longa duração para scripts, CI, agentes e integrações: chaves de serviço e chaves pessoais, os escopos que elas possuem, como elas se compõem com a segurança em nível de linha (RLS) e as rotas que as gerenciam."
---

## Chaves de API

Uma chave de API é uma credencial bearer de longa duração, `rk_live_…`, para
um chamador que não é uma pessoa em um navegador: um script, um job de CI, um
agente, um cliente MCP, outro serviço. O que uma chave pode fazer é definido
por uma lista de [escopos](/docs/backend/roles-and-scopes/), como
`data:read:orders` ou `cron:write`.

Existem dois tipos:

- Uma **chave de serviço** é a identidade de máquina do próprio projeto. Ela
  atua como `api-key:<id>`, não como uma pessoa. Qualquer pessoa que possua
  `keys:write` as gerencia, em `/api/admin/api-keys`.
- Uma **chave pessoal** atua como a conta que a criou. Cada conta gerencia as
  suas próprias, em `/api/auth/keys`, quando o aplicativo as habilita.

### Usando uma chave

Envie-a como um token bearer, como um token de acesso. `$API_URL` é o endereço do
seu backend: o que quer que o `corabase dev` tenha exibido, ou a URL do seu deploy.

```bash
curl "$API_URL/api/data/orders" \
  -H "Authorization: Bearer rk_live_abc123..."
```

A mesma chave funciona na API REST, no storage, em funções customizadas, nas
interfaces administrativas que seus escopos alcançam, no WebSocket de tempo real
e no [endpoint `/mcp`](/docs/ai/remote-mcp/).

## Chaves de serviço

### Criando uma

Uma chave de serviço precisa de um nome e de pelo menos um escopo.

```bash
# CLI: talks to the backend with the service key from .env
corabase api-keys create --name "Order sync" --scopes data:read:orders,data:write:orders

# REST: needs keys:write
curl -X POST "$API_URL/api/admin/api-keys" \
  -H "Authorization: Bearer $CORABASE_SERVICE_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Order sync",
    "scopes": ["data:read:orders", "data:write:orders"]
  }'
```

Ou com o SDK do cliente:

```ts
const { key } = await client.apiKeys.createKey({
    name: "Order sync",
    scopes: ["data:read:orders", "data:write:orders"],
    expires_at: "2027-01-01T00:00:00.000Z"
});
console.log(key.key); // the only time the plaintext is returned
```

A resposta inclui a chave completa em texto puro (`rk_live_...`) **exatamente uma vez**.
Armazene-a imediatamente.

| Campo | Tipo | Descrição |
|---|---|---|
| `name` | `string` | Um rótulo legível para pessoas |
| `scopes` | `string[]` | O que a chave pode fazer. Pelo menos um |
| `roles` | `string[]` | Papéis de RLS sob os quais a chave opera, além de `service`. Opcional |
| `rate_limit` | `number \| null` | Requisições por janela de 15 minutos. `null` ou ausente utiliza o padrão do servidor para chaves de API, 1000. Consulte [Limite de taxa](#limite-de-taxa-rate-limit) |
| `expires_at` | `string \| null` | Expiração em formato ISO-8601. Ausente significa que ela nunca expira |

### Escopos e RLS: duas etapas de validação independentes

Uma requisição feita com uma chave passa por duas verificações, e ambas devem permitir:

1. **Os escopos da chave**, verificados pela rota: `data:write:orders` permite
   que a chave escreva em `orders` e nada mais.
2. **Segurança em nível de linha (RLS)**, verificada pelo banco de dados. Uma
   chave nunca a ignora. Uma chave de serviço é executada como
   `uid: "api-key:<id>"` com o papel `service`, além de quaisquer `roles`
   atribuídas a ela. Regras no estilo de proprietário (`owner_id = rebase.uid()`)
   nunca corresponderão a ela.

Portanto, uma chave que possui `data:read` ainda pode obter resultados vazios.
Isso é o RLS funcionando, não um bug. Conceda o papel `service` nas regras de
`rls` da tabela ou dê à chave o papel `admin`.

#### Uma chave de serviço lê zero linhas até que uma regra conceda `service`

Este é o detalhe que faz uma chave com os escopos corretos parecer não estar
funcionando. A política de RLS que o Corabase adiciona a cada tabela por padrão é
compilada para:

```sql
(SELECT (rebase.uid() IS NULL) OR (string_to_array(rebase.roles(), ',') && ARRAY['admin']))
```

Esse é o contexto do servidor ou um administrador. Uma chave de serviço sem o
papel `admin` não corresponde a nenhuma das duas condições. Em uma tabela cujo
`rls` é `"admin-only"`, a requisição é bem-sucedida com um resultado vazio e
nenhum erro explicando o motivo. Conceda o papel explicitamente, no `rls` da
tabela:

```ts
rls: [
    { operation: "select", roles: ["service"], using: "true" }
]
```

Como `rebase.uid()` contém o ID da chave, uma regra também pode delimitar o escopo
das linhas para uma chave específica:

```ts
rls: [
    {
        operation: "select",
        condition: policy.compare(policy.authUid(), "eq", policy.literal("api-key:<id>"))
    }
]
```

#### O papel `admin`

`roles: ["admin"]` (`--roles admin` na CLI) faz com que a chave também seja
executada com o papel de RLS `admin`, liberando as políticas de administração
padrão de cada tabela que as mantém. Essas políticas cobrem `SELECT`, `INSERT`,
`UPDATE` e `DELETE`, de modo que a segurança em nível de linha não limita as
leituras, gravações ou exclusões da chave: ela pode ler, alterar e excluir todas
as linhas que seus escopos alcançam. O papel também passa nas verificações de
administrador fora do banco de dados: `requireAdmin` em
[funções customizadas](/docs/backend/custom-functions/) e as gravações que o
storage reserva para administradores. Ele não concede nenhum escopo: a chave
ainda alcança apenas o que sua lista de `scopes` contém.

Um criador só pode conceder a uma chave os papéis que ele mesmo possui, a menos
que seja um administrador.

### Acesso total, para CI e migrações

O parâmetro `--full-access` concede à chave todos os escopos que seu criador possui,
exceto `keys:read` e `keys:write`, que nenhuma chave pode ter. Através da CLI, que
utiliza a chave de serviço, isso inclui todos os escopos do plano de dados e do
plano de administração. Adicione `--roles admin` e a segurança em nível de linha
não limitará mais quais linhas ela pode ler, alterar ou excluir:

```bash
corabase api-keys create -n "CI" --full-access --roles admin --expires-in 90
```

Essa é a configuração ideal para CI, migrações e ferramentas próprias confiáveis.
Não é o formato adequado para um agente.

### Limite de taxa (Rate limit)

O `rate_limit` de uma chave define quantas requisições ela pode fazer em uma janela
de 15 minutos, e todos os pontos de entrada contam contra ela em um único bucket,
`api-key:<id>`:

- suas requisições HTTP para as APIs de dados, storage e funções;
- seus frames de dados no socket em tempo real: buscas, contagens, salvamentos e
  exclusões, além de inscrições e requisições de histórico de canal que excedam
  a [cota](/docs/backend/realtime/#what-a-write-costs-and-the-limits) de cada socket;
- suas requisições para [`/mcp`](/docs/ai/remote-mcp/).

Sem um `rate_limit`, o bucket utiliza o padrão do servidor para chaves de API,
que é 1000. Uma chave pessoal não possui um `rate_limit` próprio e conta em seu
próprio bucket usando esse padrão. Ao ultrapassar o limite, uma requisição HTTP
retorna `429` e um frame de socket retorna `RATE_LIMITED`.

As rotas de administração em `/api/admin` e as mensagens de administração do socket,
como as do editor SQL, não têm limite de taxa.

Um administrador que simula uma chave ("Simulate access", `x-rebase-simulate-api-key-id`)
consome sua própria cota, não a da chave: a integração executada com essa chave
mantém todo o seu orçamento de requisições. A simulação ou personificação de um
usuário é cobrada do administrador da mesma forma.

## Chaves pessoais

Uma chave pessoal atua **como seu proprietário**: seu uid e seus papéis conforme
estiverem no momento de cada requisição. Regras de estilo de proprietário
correspondem a ela, então ela lê exatamente o que seu proprietário leria,
delimitada por seus escopos. Ela é ideal para scripts pessoais, uma CLI em seu
próprio computador ou uma ferramenta conectada à sua própria conta.

Elas vêm desativadas por padrão, pois cada uma é uma credencial de longa duração
para uma conta. Ative-as no bloco `auth` da [tabela de usuários](/docs/schema/auth-table/):

```typescript
// backend/schema/users.ts
import { defineAuthTable, col } from "@corabase/server/schema";

export const users = defineAuthTable("users", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        email: col.text().notNull().unique()
    },
    rls: "admin-only",
    auth: { personalKeys: true }
});
```

Em seguida, uma conta autenticada gerencia suas próprias chaves:

```ts
const { key } = await client.personalKeys.createKey({
    name: "My laptop",
    scopes: ["data:read", "functions:invoke:export"]
});
console.log(key.key); // shown once

const { keys } = await client.personalKeys.listKeys();
await client.personalKeys.revokeKey(keys[0].id);
```

O mesmo via REST. `$ACCESS_TOKEN` é o token de acesso da própria conta, obtido no
login:

```bash
curl -X POST "$API_URL/api/auth/keys" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "My laptop", "scopes": ["data:read"] }'
```

Uma chave pessoal aceita `name`, `scopes` e `expires_at`. Ela não recebe `roles`,
pois é executada com os papéis de seu proprietário, e nenhum `rate_limit`.
Enviar qualquer um desses gera um erro `400 INVALID_INPUT`.

O que uma chave pessoal possui são seus escopos, restritos ao que seu proprietário
possui **no momento**. Se você remover um papel do proprietário, todas as chaves
que ele criou serão restringidas de acordo. Exclua a conta e suas chaves deixarão
de funcionar. Desative `personalKeys` e todas as chaves pessoais também pararão de
funcionar. E em uma conta cujo endereço de e-mail ainda não foi verificado, a
primeira comprovação do endereço (um magic link, um código por e-mail, uma
redefinição de senha ou um provedor que o valide) revoga todas as chaves criadas
antes disso: outra pessoa pode ter registrado o endereço. Consulte
[Vinculação de contas](/docs/backend/authentication/#account-linking-across-sign-in-methods).

Apenas uma conta pode ter chaves pessoais. Uma chave de API, a chave de serviço
e uma sessão de convidado são recusadas: `403 API_KEY_SELF_MANAGEMENT_FORBIDDEN`
para uma chave, `403 PERSONAL_KEY_NEEDS_ACCOUNT` para as outras duas. Com o
recurso desativado, todas as rotas respondem com `403 PERSONAL_KEYS_DISABLED`.

## O que cada escopo alcança

### Dados

`data:read`, `data:write` e `data:delete`, genéricos ou restritos a uma tabela
(`data:read:posts`). A operação é determinada pelo método HTTP: `GET`, `HEAD`
e `OPTIONS` leem, `POST`, `PUT` e `PATCH` escrevem, `DELETE` exclui.
`POST /api/data/:slug/bulk/delete` conta como uma exclusão, embora seja um `POST`.

Em um caminho aninhado, a operação é verificada em relação à tabela final do
caminho, e cada tabela intermediária precisa de `data:read`. Uma chave que possui
apenas `data:read:posts` tem o acesso recusado a `/api/data/authors/1/posts` até
que ela também possa ler `authors`.

### Storage

`storage:read` lista e faz download. `storage:write` faz upload e cria pastas,
cobrindo cada etapa de um upload retomável (TUS), incluindo a verificação de
deslocamento (offset) e o cancelamento. `storage:delete` exclui. O alvo é o ID
de uma fonte de storage. O ID da fonte padrão é `(default)`, portanto,
`storage:read:(default)` lê apenas a fonte padrão, e `storage:write:avatars`
grava em uma fonte chamada `avatars`. Após a verificação de escopo,
[`storageAuthorize`](/docs/backend/storage-authorization/) ainda é executado,
com a identidade da chave.

### Funções

`functions:invoke` chama todas as funções customizadas. `functions:invoke:<name>`
chama uma função específica. Listar as funções em `GET /api/functions` requer o
escopo genérico.

Não atribua `functions:invoke` a uma chave que você deseja que seja somente
leitura. Uma função é código e pode realizar gravações. Dentro de uma função,
`getScopes(c)` e `hasScope(c, …)` leem o que a chave possui, e uma aplicação
pode declarar seus próprios escopos para uma função verificar. Consulte
[Funções Customizadas](/docs/backend/custom-functions/#scopes-and-app-scopes).

### Interfaces de administração

Um escopo do plano de administração em uma chave acessa essa interface. Um
agendador que dispara cron jobs precisa de `cron:write`. Um coletor de logs
precisa de `logs:read`. Um job de backup precisa de `backups:read`. O
[índice de endpoints](/docs/backend/endpoints/#admin) lista o escopo necessário
para cada rota.

`keys:read` e `keys:write` nunca podem ser concedidos a uma chave. Uma chave que
pudesse gerenciar chaves poderia emitir seu próprio sucessor ou ampliar seus
próprios privilégios. Qualquer requisição às rotas de chaves feita com uma chave
é recusada com `403 API_KEY_SELF_MANAGEMENT_FORBIDDEN`. Gerencie chaves como
uma pessoa que possui `keys:write` ou utilizando a chave de serviço.

### Tempo real (Realtime)

Uma chave também autentica o WebSocket: envie-a na mensagem `AUTHENTICATE`.
Buscas e inscrições precisam de `data:read` em sua tabela, salvamentos de
`data:write`, exclusões de `data:delete`. Uma inscrição para um caminho
aninhado precisa do escopo genérico. Canais (broadcast e presença) são recusados
para chaves. As mensagens do editor SQL e de branches precisam de `database:read`
ou `database:write`.

## Agentes e servidores MCP

Um agente precisa da chave *mais restrita* possível para realizar sua tarefa.
Comece delimitando os escopos e defina uma data de expiração:

```bash
corabase api-keys create -n "My Agent" --scopes data:read:articles --expires-in 30
```

Omita `data:delete` quando o agente puder editar, mas não deva remover dados.
O escopo `delete` é separado de `write` exatamente por esse motivo.

## Regras de emissão

Cada chave é verificada em relação a quem a cria, da mesma forma em ambas as rotas:

| Recusa | Quando |
|---|---|
| `400 INVALID_SCOPES` | Um escopo está malformado, é desconhecido ou contém um alvo que não aceita. `details.validScopes` lista os escopos que uma chave pode possuir. Ela exclui `keys:*`, que nenhuma chave pode ter |
| `400 UNKNOWN_SCOPE_TARGET` | Um alvo especifica uma tabela, fonte de storage ou função que este backend não fornece |
| `400 KEY_MANAGEMENT_SCOPE` | `keys:read` ou `keys:write` foi solicitado |
| `403 SCOPE_EXCEEDS_CREATOR` | Um escopo que o criador não possui. Uma chave nunca possui mais privilégios do que a conta que a criou |
| `403 ROLE_EXCEEDS_CREATOR` | Um papel de chave de serviço que o criador não possui, quando o criador não é um administrador |
| `400 INVALID_ROLE` | O nome de um papel está vazio ou contém `,` `{` `}` `"` `\` ou um caractere de controle, o qual o RLS interpretaria como outros papéis |
| `403 KEY_OUTRANKS_CALLER` | Em uma alteração (`PUT`) ou revogação (`DELETE`): a chave já possui um papel ou escopo que o chamador não tem, e o chamador não é um administrador |

Uma requisição para a qual a própria chave não possui escopo suficiente responde com
`403 SCOPE_MISSING`, com o escopo indicado em `details.requiredScope`. Consulte
[Códigos de erro](/docs/backend/errors/#authentication-and-accounts).

## Gerenciando chaves

| Método | Caminho | Requer |
|---|---|---|
| `GET` | `/api/admin/api-keys` | `keys:read` |
| `GET` | `/api/admin/api-keys/:id` | `keys:read` |
| `POST` | `/api/admin/api-keys` | `keys:write` |
| `PUT` | `/api/admin/api-keys/:id` | `keys:write`. Altera `name`, `scopes`, `roles`, `rate_limit` ou `expires_at`, sob as mesmas regras de criação |
| `DELETE` | `/api/admin/api-keys/:id` | `keys:write`. Revoga |
| `GET` | `/api/auth/keys` | Uma conta: suas próprias chaves pessoais |
| `POST` | `/api/auth/keys` | Uma conta, com `personalKeys` ativado |
| `DELETE` | `/api/auth/keys/:id` | Uma conta: revoga uma de suas próprias chaves |

Todas as rotas retornam as chaves mascaradas: `key_prefix`, nunca o hash. Cada chave
informa seu tipo (`kind`: `service` ou `personal`), seus `scopes`, suas `roles` e,
para uma chave pessoal, seu `owner_uid`.

A CLI abrange chaves de serviço: `corabase api-keys list`, `get`, `create`, `revoke`
e `scopes`, que lista todos os escopos conhecidos pelo backend. Consulte a
[referência da CLI](/docs/cli/#corabase-api-keys). Ela se autentica com
`CORABASE_SERVICE_KEY` do arquivo `.env` e a envia apenas para o servidor que o
`corabase dev` está executando para este projeto, portanto, se esse servidor estiver
parado, nada será enviado. Para um servidor executado de outra forma, como
`corabase start` ou em um contêiner, defina `CORABASE_BASE_URL` com seu endereço
([o próprio ambiente da CLI](/docs/getting-started/configuration/#the-clis-own-environment)).

## Chaves criadas antes dos escopos

Chaves criadas antes da existência de escopos continham uma lista `permissions` e
uma flag `admin`. Na inicialização, a camada de persistência atribui a cada uma delas
os escopos que agora possui. Nada tem seu escopo expandido; onde uma concessão
antiga não tem correspondência exata, ela é restringida:

| Concessão antiga | Escopos atuais |
|---|---|
| `{ "collection": "posts", "operations": ["read", "write"] }` | `data:read:posts`, `data:write:posts` |
| `"*"` | `data:<op>` e `storage:<op>` para cada operação, além de `functions:invoke` se possuía `write` |
| `"storage"` | `storage:<op>` para cada operação |
| `"functions"` | `functions:invoke`, apenas se possuía `write` |
| `"functions/<name>"` | `functions:invoke:<name>`, apenas se possuía `write` |
| `admin: true` | o papel `admin`, além de `users:read`, `users:write`, `schema:read`, `schema:write`, `backups:read`, `cron:read`, `cron:write`, `logs:read` |

O segredo não muda, permitindo que as integrações continuem funcionando. Duas
concessões são restringidas:

- Uma concessão de função sem `write` torna-se nada. Um `GET` costumava contar como
  uma leitura, mas uma função é código, e executá-la não é uma simples leitura.
- Uma chave de administrador não recebe `database:*`, que ela nunca pôde acessar
  antes, e nenhum `keys:*`, que nenhuma chave pode possuir.

As colunas antigas `permissions` e `admin` permanecem no lugar, permitindo que
um rollback para um runtime anterior ainda leia suas chaves. Uma requisição que
envie `permissions` ou `admin` em vez de `scopes` é recusada com `400 INVALID_INPUT`.

## Próximos passos

- [Papéis e escopos](/docs/backend/roles-and-scopes/): todos os escopos e como os papéis os contêm
- [Índice de endpoints](/docs/backend/endpoints/): o escopo necessário para cada rota
- [Regras de Segurança (RLS)](/docs/collections/security-rules/): o que o banco de dados aplica além dos escopos de uma chave
