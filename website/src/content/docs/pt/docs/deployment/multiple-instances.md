---
sourceHash: 82c2508b43a8a072
title: Executando mais de uma instância
sidebar_label: Mais de uma instância
description: Cada parte do estado que um processo do Corabase mantém para si e a configuração que a compartilha — o que configurar antes que uma segunda réplica, um rolling deploy ou uma implantação dividida receba tráfego.
---

## Visão Geral

A maior parte de uma implantação do Corabase já reside no banco de dados: linhas, usuários e sessões, chaves de API, a fila de jobs, reivindicações de cron, chaves de idempotência, histórico de registros, os tokens do servidor OAuth MCP. Um segundo processo apontado para o mesmo banco de dados vê tudo isso.

Algumas coisas não. Cada uma delas é mantida por processo por padrão, porque um processo é a implantação padrão e o compartilhamento tem um custo — uma tabela, uma gravação em bucket, uma conexão de banco de dados. Executar dois processos atrás de um balanceador de carga, escalar automaticamente além de um ou um rolling deploy que executa brevemente o antigo e o novo lado a lado colocam você nesta página. O mesmo vale para uma [implantação dividida](/docs/deployment/split-processes/), que é composta por vários processos por definição.

Analise a lista abaixo antes que o segundo receba tráfego. Nada nela falha de forma ruidosa: cada item se manifesta como um limite aplicado três vezes mais, um evento que alguns clientes nunca veem ou uma página que mostra logs diferentes a cada atualização.

## A lista de verificação

| O que | Por processo por padrão | O que compartilha |
| --- | --- | --- |
| Segredos de assinatura | Gerados por processo em desenvolvimento | `JWT_SECRET` e `CORABASE_SERVICE_KEY`, definidos explicitamente e **idênticos** em todos os lugares |
| Contadores de limite de taxa | Na memória | `CORABASE_RATE_LIMIT_STORE=sql` |
| Endereço do cliente atrás de um proxy | `TRUSTED_PROXY_HOPS=0` | O número de proxies à frente, o mesmo em todos os lugares |
| Inscrições em tabelas | Compartilhadas através do banco de dados quando o CDC está ativo | `REALTIME_CDC=auto` (o padrão) |
| Canais de transmissão e presença | Na memória | `REALTIME_CHANNEL_BUS=postgres` |
| Arquivos enviados, `STORAGE_TYPE=local` | O próprio disco da instância | S3 ou GCS, ou um volume compartilhado no diretório pai de `STORAGE_PATH` |
| Uploads retomáveis (TUS) em andamento | O disco da instância, em `STORAGE_PATH/.tus-uploads` | Um volume compartilhado em `STORAGE_PATH` ou sessões persistentes |
| Transformações de imagem | Um cache no próprio processo | `STORAGE_RENDITION_CACHE=true` |
| Visualização de logs do Studio | Um buffer circular das últimas 10.000 linhas | Nada — envie o stdout para um agregador de logs |
| Agendadores cron | Todo processo que executa o agendador | Reivindicado no banco de dados: uma execução por slot. `CORABASE_CRON_SCHEDULER` define onde os agendadores residem |
| Auditoria agendada de RLS | Todo processo que a possui | `CORABASE_RLS_AUDIT=false` em todos, exceto um |
| O `index.html` de um app estático | Lido uma vez por processo | Reinicie todas as instâncias quando a build for alterada |
| `/metrics` | Cada processo conta o seu próprio | Colete métricas (scrape) de cada instância |

As seções abaixo explicam o que cada um faz quando deixado por processo.

## Segredos de assinatura

`JWT_SECRET` assina cada sessão e `CORABASE_SERVICE_KEY` autentica chamadas entre servidores. No desenvolvimento, cada processo gera os seus próprios quando não estão definidos, portanto, um token emitido por um processo é recusado pelo próximo. A produção já se recusa a inicializar sem `JWT_SECRET` (sem `CORABASE_SERVICE_KEY` ela inicializa sem nenhuma chave de serviço); o que importa com vários processos é que cada um receba os **mesmos** valores — a partir de um segredo compartilhado, não um por réplica.

## Limites de taxa e o endereço do cliente

Os limitadores de taxa — o limite por chamador nas APIs de dados, armazenamento e funções, e os limitadores de autenticação em login, redefinição de senha, códigos de uso único e tentativas de MFA — contam na memória por padrão. Um processo não pode ver quantos pares ele tem, portanto, três réplicas no padrão aplicam cada limite três vezes. Defina `CORABASE_RATE_LIMIT_STORE=sql` e os contadores passarão a residir no banco de dados. Até que sua tabela exista (um backend com `CORABASE_PROVISION=false` antes de uma execução de provisionamento, ou uma role do banco de dados que não pode criá-la), ou quando uma contagem não puder ser lida, cada processo contará em sua própria memória, como no padrão, e registrará isso nos logs.

Atrás de um balanceador de carga, o limitador também precisa do endereço real do cliente, que chega em `X-Forwarded-For`. `TRUSTED_PROXY_HOPS` indica quantos proxies devem ser considerados; no padrão `0`, cada requisição parece vir do balanceador de carga e todos os clientes compartilham o mesmo bucket de limite. Veja [Configuração](/docs/getting-started/configuration/#runtime-behaviour).

## Realtime

**Inscrições em tabelas** funcionam entre instâncias quando a captura de alterações no nível do banco de dados (CDC) está ativa, o que é o padrão (`REALTIME_CDC=auto`): o write-ahead log (onde o banco de dados permite decodificação lógica) ou um gatilho anuncia cada gravação confirmada, e o listener de cada instância busca novamente os dados para seus próprios assinantes. Instâncias na captura por WAL deixam os gatilhos em vigor enquanto qualquer instância ainda os estiver escutando, de modo que uma réplica que fez fallback para gatilhos nunca fique sem receber atualizações. Se o CDC estiver desativado, ou se `auto` não puder provisioná-lo (o log de inicialização informa o motivo), uma inscrição verá apenas as gravações feitas através da instância à qual seu socket está conectado. Veja [Realtime](/docs/backend/realtime-cdc/).

**Canais de transmissão e presença** ocorrem no próprio processo, a menos que um barramento (bus) os transporte: dois clientes em instâncias diferentes no mesmo canal não se comunicam entre si, e cada instância responde "quem está aqui?" com a sua própria metade. Defina `REALTIME_CHANNEL_BUS=postgres`. O barramento escuta no banco de dados, o que requer uma conexão direta em vez de um pooler de transações — defina `DATABASE_DIRECT_URL` quando `DATABASE_URL` passar pelo pgBouncer. Veja [Canais e presença entre instâncias](/docs/backend/realtime-transports/#channels-and-presence-across-instances).

## Arquivos

Com `STORAGE_TYPE=local`, os uploads são arquivos no disco da instância que os recebeu, e outra instância responderá com 404 por eles. Use S3 ou GCS, ou monte um volume em cada instância, no diretório pai de `STORAGE_PATH` para que ele também contenha o diretório `<STORAGE_PATH>__<key>` de cada bucket local nomeado. Veja [Auto-hospedagem: armazenamento de arquivos](/docs/deployment/self-hosting/#file-storage).

**Uploads retomáveis** (o endpoint TUS) mantêm o arquivo parcial de cada upload, juntamente com o registro do upload, no disco da instância que o criou, sob `STORAGE_PATH/.tus-uploads` — mesmo quando os arquivos finalizados vão para o S3 ou GCS. Monte um volume em `STORAGE_PATH` em todas as instâncias e qualquer instância atenderá a qualquer upload; uma reinicialização ou um rolling deploy retoma o upload de onde parou. Sem um volume compartilhado, um chunk que chega a outra instância recebe a resposta 404: direcione as requisições de upload de um cliente para uma única instância (sessões persistentes / sticky sessions no balanceador de carga). O SDK e o painel de administração, que usam esse endpoint para arquivos com mais de 8 MiB, enviam o arquivo através de `POST /upload` nesses casos e continuam fazendo isso pelo restante da sessão. Uploads comuns através de `POST /upload` consistem em uma única requisição e não são afetados.

**Transformações de imagem** (`?width=400&format=webp`) são armazenadas em cache na memória, portanto, cada instância calcula cada variante uma vez, e uma nova instância inicia vazia (cold). Defina `STORAGE_RENDITION_CACHE=true` para gravar cada renderização de volta no bucket de onde veio, onde qualquer instância pode encontrá-la. Isso faz com que um `GET` grave no seu bucket, razão pela qual permanece desativado a menos que solicitado. Veja [Armazenamento](/docs/backend/storage/).

## Visualização de logs do Studio

A visualização de logs do Studio lê um buffer circular das últimas 10.000 linhas de log mantidas pelo processo que atende à requisição. Atrás de um balanceador de carga, cada atualização pode exibir as linhas de uma instância diferente, e nenhuma delas mostra a implantação completa. O explorer indica o nome da instância que está exibindo. Não há configuração para compartilhar esse buffer circular: o runtime grava uma linha JSON por evento no stdout em produção, e é isso que deve ser coletado — pelo serviço de logs da sua plataforma, Loki ou qualquer ferramenta que leia a saída do contêiner.

## Cron e a fila de jobs

Cada processo que executa o agendador cron arma seus próprios temporizadores, e a execução é reivindicada primeiro no banco de dados, para que um slot seja executado **uma única vez**, independentemente de quantos processos sejam acionados para ele. Pausar um job e a concessão (lease) que impede que um acionamento manual interfira em uma execução em andamento são compartilhados da mesma maneira. Não há nada a configurar, desde que o banco de dados seja o Postgres. `CORABASE_CRON_SCHEDULER` e `CORABASE_JOB_WORKERS` definem quais processos executam temporizadores e workers — veja [Processos divididos](/docs/deployment/split-processes/).

A auditoria agendada de RLS é a exceção: ela não é reivindicada, portanto, cada processo que a possui executa a varredura em seu próprio temporizador. Isso é redundante em vez de inseguro; defina `CORABASE_RLS_AUDIT=false` em todas as instâncias, exceto uma.

## Apps estáticos

Um processo que atende ao frontend ou ao CMS (`CORABASE_SERVE_STATIC`, ativado por padrão) lê o `index.html` de cada app uma vez e o mantém em memória. Substituir a build em um volume compartilhado não afeta um processo em execução: ele continua servindo o documento antigo, que faz referência a chunks que podem não existir mais. Disponibilize uma nova build reiniciando ou fazendo rolling deploy de todas as instâncias — o que uma nova imagem ou bundle já faz por padrão. Com uma CDN à frente e `CORABASE_SERVE_STATIC=false`, isso não se aplica.

## Métricas

O endpoint `/metrics` reporta os dados do processo que responde à requisição. Colete métricas (scrape) de cada instância — um job de service-discovery do Prometheus por pod, e não um único alvo atrás do balanceador de carga — e faça a soma na consulta.

## Provisionamento na inicialização

Toda instância executa a etapa aditiva de esquema na inicialização (`CORABASE_MIGRATE_ON_BOOT=ensure`). Instâncias com a mesma função (role) podem executá-la ao mesmo tempo: ela foi desenvolvida para tolerar que um par crie a mesma tabela um instante antes. Em uma implantação dividida, exatamente uma role faz o provisionamento e todas as outras definem `none` — veja [Processos divididos](/docs/deployment/split-processes/).
