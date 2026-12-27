# Arquitetura do moodle-isep-mcp

Este documento explica, em linguagem simples, como o projeto está organizado, porque é que cada decisão foi tomada e como responder às perguntas mais prováveis numa entrevista.

## 1. A ideia em duas frases

O Claude não consegue entrar no Moodle sozinho. Este projeto é um pequeno programa que corre no meu computador, fala com o Moodle do ISEP pela API oficial e oferece ao Claude onze "ferramentas" para consultar cadeiras, prazos, materiais e fóruns e para descarregar ficheiros.

## 2. O que é o MCP

O **Model Context Protocol (MCP)** é um protocolo aberto que define como um assistente (o "cliente", aqui o Claude Code ou o Claude Desktop) descobre e usa ferramentas oferecidas por um programa externo (o "servidor").

- O cliente arranca o servidor como um processo filho e falam por **stdio**: o cliente escreve pedidos JSON-RPC no `stdin` do servidor e lê as respostas no `stdout`.
- O servidor anuncia as ferramentas com um nome, uma descrição e um schema de entrada. O modelo lê as descrições e decide quando chamar cada uma.
- Cada resposta tem um texto curto para o modelo ler e um `structuredContent` com os mesmos dados em JSON.

**Consequência importante:** como o `stdout` é o canal do protocolo, um único `console.log` parte a ligação. Por isso todos os logs vão para `stderr`, e o ESLint proíbe `console.log`.

## 3. O caminho de um pedido

Exemplo: "o que tenho para entregar esta semana?"

1. O Claude escolhe a ferramenta `prazos` com `{ dias: 7 }`.
2. O SDK do MCP valida o input com o schema `zod` da ferramenta (por exemplo, `dias` entre 1 e 90).
3. A ferramenta pede ao `CourseService` a lista de cadeiras visíveis (vem da cache, se tiver menos de 5 minutos).
4. A ferramenta chama `mod_assign_get_assignments` e `core_calendar_get_action_events_by_timesort` através do `MoodleClient`.
5. O `MoodleClient` verifica a allowlist, espera pela sua vez no rate limiter, faz o `POST`, deteta erros do Moodle e valida a resposta com `zod`.
6. `mergeDeadlines` junta entregas e eventos, remove duplicados, ordena por data e converte para a hora de Lisboa.
7. A ferramenta devolve o texto e o JSON. Todo o output passa por `redact()` antes de sair.

## 4. As peças, uma a uma

### `src/index.ts` e `src/server.ts`: arranque

O `index.ts` lê o `.env` a partir da pasta do projeto (e não da pasta onde o Claude arrancou o processo), valida a configuração e liga o servidor ao transporte stdio. Se faltar alguma variável, termina com uma mensagem clara.

O `server.ts` cria o "contexto" (cliente, serviços, configuração) e regista as ferramentas. Separei os dois para os testes poderem criar o servidor completo sem stdio.

### `src/config.ts`: configuração

Lê as variáveis `MOODLE_*` e valida-as com `zod`: o URL tem de ser `https`, o token tem de existir e ter o formato certo, e os números têm limites. Os valores por defeito estão num único sítio. Quando o token é lido, fica registado no módulo de redação.

**Porquê:** um erro de configuração deve aparecer no arranque, com uma mensagem útil, e não a meio de uma conversa.

### `src/moodle/client.ts`: o porteiro

É a única peça que fala com o Moodle. Faz cinco coisas:

1. **Allowlist:** só aceita doze funções da API, todas de leitura. Qualquer outra lança um erro **antes** de o pedido sair. É isto que garante, no código, que o servidor é só de leitura.
2. **Token fora dos URLs:** os pedidos são `POST` com o token no corpo. Nos downloads, o token só é acrescentado a URLs do próprio Moodle, no caminho `/webservice/pluginfile.php/`.
3. **Erros com HTTP 200:** o Moodle responde a erros com sucesso HTTP e um corpo `{exception, errorcode, message}`. O cliente procura esse formato em todas as respostas e converte-o em erros tipados (`invalidtoken` → `TokenInvalidError`).
4. **Novas tentativas com critério:** até 2 tentativas com espera exponencial (500 ms, 1 s), só para falhas de rede, timeouts e HTTP 5xx. Um erro do Moodle nunca é repetido, porque repetir não o resolve.
5. **Validação com `zod`:** campos desconhecidos são ignorados (o Moodle acrescenta campos novos entre versões), mas um campo obrigatório em falta dá um erro claro.

### `src/moodle/rateLimiter.ts`: token bucket

Um "balde" com capacidade para 2 pedidos que se enche a 2 pedidos por segundo. Cada pedido gasta uma ficha; se o balde estiver vazio, espera. Os pedidos à API e os downloads partilham o mesmo balde, e as esperas são servidas por ordem de chegada.

**Porquê:** o servidor age em meu nome. Não quero sobrecarregar o Moodle do ISEP nem parecer um bot agressivo.

### `src/moodle/cache.ts`: cache com validade

Guarda em memória, durante 5 minutos, a informação do site, a lista de cadeiras e os materiais de cada cadeira. Se duas ferramentas pedirem a mesma coisa ao mesmo tempo, fazem um único pedido. Falhas não ficam em cache.

**Porquê:** `ficheiros_recentes` lê todas as cadeiras (32 na minha conta). Sem cache, cada pergunta seguida custava cerca de 17 segundos (medido).

### `src/moodle/courses.ts`, `deadlines.ts`, `materials.ts`: a lógica

- **`courses.ts`** transforma o que eu escrevo ("arqcp", "física", "102") numa cadeira. Tenta por ordem: id exato, nome exato, nome curto sem o código (`ARQCP(85515)` → `arqcp`) e, por fim, parte do nome, sem distinguir maiúsculas nem acentos. Se encontrar várias, devolve um erro com a lista. Se não encontrar nenhuma, sugere as mais parecidas (distância de Levenshtein).
- **`academic.ts`** verifica as funções autorizadas para o token e consulta entregas, notas publicadas e tentativas de questionários. O atraso é independente do estado da entrega. Os filtros de `prazos` mantêm os estados desconhecidos com um aviso.
- **`deadlines.ts`** junta as datas de entrega (e a data limite, se for diferente) com os eventos do calendário. Remove um evento quando ele corresponde a uma entrega que já tenho (mesma cadeira, trabalho, tipo de evento e data). O calendário devolve no máximo 50 eventos de cada vez, por isso faço paginação.
- **`materials.ts`** transforma a resposta de `core_course_get_contents` em secções → módulos → ficheiros e esconde o que não é visível para mim.

- **`forums.ts`** lê fóruns, discussões e mensagens. As discussões vêm ordenadas pela última mensagem, mas as discussões afixadas (_pinned_) aparecem sempre primeiro, mesmo que sejam antigas. Por isso a paginação salta as afixadas antigas e só para na primeira discussão antiga que não esteja afixada.

Estas funções são "puras" sempre que possível (recebem dados e devolvem dados), o que as torna fáceis de testar.

### `src/sync/`: sincronização de ficheiros

- **`paths.ts`** limpa cada nome vindo do Moodle: tira `..`, separadores, caracteres de controlo e caracteres proibidos no macOS ou no Windows, evita nomes reservados do Windows (`CON`, `NUL`…) e limita o tamanho em bytes sem partir emojis. No fim, `safeJoin` confirma que o caminho final fica **dentro** da pasta de sincronização.
- **`downloads.ts`** guarda o estado em `materials`. A chave é `courseid:contextid:filepath:filename`, nunca o URL (que teria o token). Um ficheiro é descarregado se é novo, se o `timemodified` mudou ou se a cópia local desapareceu.
- **`downloader.ts`** descarrega em streaming para um ficheiro temporário na mesma pasta e só no fim faz `rename` (uma operação atómica). Aplica o limite de tamanho durante o stream e põe a data do ficheiro igual à do Moodle.
- **`sync.ts`** orquestra tudo: para cada cadeira, lê os materiais (sem cache), decide o que descarregar, descarrega no máximo 2 de cada vez, marca o que desapareceu do Moodle e guarda o estado no SQLite.

**Decisões importantes da sincronização:**

- **Nunca apago nada.** Se um ficheiro desaparece do Moodle, fica marcado como `removido_no_moodle`. Perder materiais por um erro do professor seria pior do que ter ficheiros a mais.
- **Escrita atómica.** Uma interrupção (falha de rede, Ctrl+C, fecho do portátil) nunca deixa ficheiros meio escritos, e o estado é guardado no SQLite no fim de cada cadeira. A sincronização seguinte continua de onde parou.
- **Caminhos estáveis.** Se dois ficheiros têm o mesmo nome na mesma secção, o segundo fica `nome (m<id do módulo>).pdf`. O caminho é guardado no SQLite e reutilizado, por isso não muda se o Moodle reordenar os módulos. As colisões contam maiúsculas e minúsculas como iguais, porque o macOS e o Windows também o fazem.

### `src/util/`: utilitários

- **`redact.ts`** substitui o token por `***` em qualquer texto, e também qualquer `token=`, `wstoken=` ou `privatetoken=`. É aplicado no logger e na construção dos erros e das respostas, não caso a caso.
- **`logger.ts`** escreve só para `stderr`.
- **`dates.ts`** formata datas em `Europe/Lisbon` e gera o texto "falta" ("hoje às 18:00", "amanhã às 23:59", "em 3 dias") contando dias de calendário em Lisboa, o que funciona bem na mudança da hora.
- **`html.ts`** converte o HTML das mensagens dos fóruns em texto simples: tira scripts, estilos, comentários, imagens e links (fica só o texto visível), transforma listas em traços e descodifica entidades. O resultado nunca é mostrado como HTML, por isso não é um sanitizador para _renderizar_. Serve para o modelo receber só texto, sem markup que possa esconder instruções.
- **`atomicWrite.ts`** gera nomes temporários para os downloads.

### `scripts/get-token.ts`: obter o token

Pede o número de aluno e a password (sem a mostrar), chama `POST /login/token.php` com `service=moodle_mobile_app` e guarda o token no gestor de credenciais do sistema, associado ao caminho da configuração e ao URL do Moodle. A password não é guardada nem escrita em lado nenhum, e o `privatetoken` é descartado.

**Porquê o número de aluno:** testei e o email institucional dá `invalidlogin`. A página "Chaves de segurança" não existe no Moodle do ISEP, por isso o `token.php` é a forma oficial de obter o token.

## 5. Testes

- **Unitários:** cada peça é testada isoladamente, com o `fetch` simulado e dados **inventados** (nenhum material real entra no repositório).
- **Integração MCP:** os testes arrancam o servidor verdadeiro e ligam-lhe um cliente MCP em memória, como se fosse o Claude, contra um "Moodle falso" (`test/helpers/fakeMoodle.ts`).
- **Casos de segurança:** a allowlist rejeita funções sem fazer pedidos; o token não aparece em erros, logs nem respostas; nomes como `../../etc/passwd` ficam dentro da pasta.
- **Teste ao vivo** (`npm run test:live`): usa o meu `.env`, só faz leituras e nunca corre na CI.
- **CI:** lint, formatação, typecheck, testes com cobertura mínima de 80% em `src/moodle` e `src/sync`, build em Node 20, 22 e 24, e gitleaks sobre todo o histórico do git.

Um bug real que só o teste ao vivo apanhou: um material `.json` chega com `content-type: application/json`, e o cliente tratava-o como um erro do Moodle. A correção foi espreitar no máximo 64 KB de uma cópia da resposta e só rejeitar se o conteúdo tiver mesmo o formato de erro. Ficou com um teste de regressão.

## 6. Perguntas prováveis numa entrevista

**1. Porque é que usaste a API de Web Services e não fizeste scraping das páginas?**
A API é oficial, devolve JSON estável e tipado e usa o mesmo token da app móvel do Moodle. Scraping depende do HTML, que muda com temas e versões, e obrigaria a guardar a sessão do browser. O preço é ficar limitada às funções que o serviço `moodle_mobile_app` disponibiliza, e por isso confirmei-as todas antes de começar.

**2. Como garantes que o servidor é mesmo só de leitura?**
No código, não só na documentação. O `MoodleClient` tem uma allowlist com doze funções de leitura, e qualquer outra lança `FunctionNotAllowedError` antes de o pedido sair. Há um teste que falha se a lista mudar e outro que confirma que funções como `mod_assign_save_submission` ou `mod_forum_add_discussion_post` são rejeitadas sem nenhum pedido de rede. Também deixei de fora `mod_forum_view_forum`: não escreve conteúdo, mas regista no Moodle que eu vi o fórum, e isso já é agir em meu nome. A única escrita é no disco local, na pasta de sincronização.

**3. Como proteges o token?**
Trato-o como uma password. Nunca vai num URL da API (vai no corpo do `POST`) e só é acrescentado aos URLs de download do próprio Moodle. A função `redact()` é aplicada centralmente no logger, nos erros e nas respostas. O `.env` está no `.gitignore` com permissões `600`, e a CI corre o gitleaks sobre todo o histórico. Também verifiquei que o token real não aparece no repositório nem no histórico.

**4. O Moodle devolve erros com HTTP 200. Como lidas com isso?**
Todas as respostas passam por uma verificação do formato `{exception, errorcode, message}` antes de serem validadas como dados. Se o formato aparecer, crio um erro tipado. `invalidtoken`, por exemplo, vira `TokenInvalidError` com a instrução para correr `npm run get-token`. Assim um erro nunca é confundido com uma lista vazia.

**5. Porque é que só repetes pedidos em erros de rede e 5xx?**
Porque são falhas temporárias que podem resolver-se sozinhas. Um erro do Moodle (token inválido, sem permissões) dá sempre o mesmo resultado, e repeti-lo só gasta pedidos. Uso espera exponencial (500 ms, depois 1 s) para não insistir num servidor que já está com dificuldades.

**6. Como funciona a sincronização incremental e o que acontece se for interrompida?**
O SQLite guarda, para cada ficheiro, o `timemodified`, o tamanho e o caminho local. Só descarrego o que é novo, o que mudou ou o que desapareceu do disco. Cada download vai para um ficheiro temporário e só é renomeado no fim, e o estado é guardado no SQLite de forma atómica no fim de cada cadeira. Por isso uma interrupção nunca deixa ficheiros meio escritos, e a sincronização seguinte continua de onde parou.

**7. Os nomes vêm do Moodle. Que riscos é que isso traz e como os tratas?**
Um nome como `../../.ssh/authorized_keys` poderia escrever fora da pasta (path traversal). Limpo cada segmento (separadores, `..`, caracteres de controlo, caracteres proibidos no Windows e macOS, nomes reservados, tamanho) e depois confirmo com `path.relative` que o caminho final fica dentro da pasta de destino. São duas camadas: se a primeira falhar, a segunda bloqueia. Há também o risco de _prompt injection_: os títulos são texto de terceiros, por isso as descrições das ferramentas dizem ao modelo para os tratar como dados, e não devolvo HTML nem URLs de download. Nos fóruns o risco é maior, porque qualquer aluno pode escrever: converto as mensagens para texto simples, corto as mais longas e há um teste com uma mensagem do tipo "ignore previous instructions" para garantir que chega ao modelo só como texto citado.

**8. Porquê stdio e não um servidor HTTP?**
O caso de uso é uma pessoa no próprio computador. Com stdio não abro nenhuma porta nem preciso de autenticação entre o Claude e o servidor, e o processo vive e morre com o cliente. Um servidor HTTP faria sentido para vários utilizadores, mas traria autenticação, TLS e gestão de tokens de várias pessoas, o que está fora do âmbito.

**9. Como testaste sem usar dados reais?**
Com fixtures inventadas e um `fetch` simulado nos testes unitários, e com um "Moodle falso" em memória nos testes de integração, que servem tanto a API como os downloads. Os testes de integração usam o SDK oficial do MCP com um transporte em memória, por isso exercitam o protocolo verdadeiro. O teste ao vivo é opcional, só faz leituras e nunca corre na CI.

**10. O que mudarias ou acrescentarias numa versão 2?**
Pesquisa semântica (RAG) sobre a pasta sincronizada, para perguntas como "onde é que os slides explicam a pilha em RISC-V?". E sincronização agendada com notificação de ficheiros novos. Também reveria o limite de 2 pedidos/s com dados reais de utilização, porque a primeira sincronização completa é lenta.

## Base de dados local

![Diagrama entidade-relação das nove tabelas](docs/modelo-relacional.svg)

O esquema em `src/database/schema.ts` cria uma base por servidor e aluno. O nome do ficheiro usa o domínio, a porta quando explícita e o identificador do Moodle. As credenciais ficam de fora. Para atualizar os dois diagramas, executar `npm run build` e `node scripts/diagram.mjs` com Node.js 24. O gerador lê as colunas, tipos, chaves e nulabilidade diretamente de uma base temporária em memória.

- A tabela `activities` usa um identificador local e distingue atividades importadas por cadeira, tipo e identificador do Moodle. A sincronização de trabalhos e questionários continua independente. Cada nota referencia uma atividade através de `activity_id`. A cadeira é determinada pela atividade. Os itens sem trabalho ou questionário associado recebem uma atividade do tipo `manual`, identificada pelo ID do item de avaliação. O esquema também aceita exames, testes e apresentações, sem os importar automaticamente.
- O campo `file_key` identifica cada material na base cifrada. Cada material tem uma cópia local associada a uma pasta. O catálogo pode atualizar `modified_at` sem alterar a versão descarregada (`downloaded_modified` em segundos Unix), a data do download, o caminho ou o SHA-256. A simulação abre a base apenas para leitura.
- A escrita usa uma transação por categoria e cadeira. Só altera os campos recebidos quando há diferenças. O campo `removed_at` assinala ausências em respostas completas, sem apagar os dados. Numa consulta parcial, os campos indisponíveis de entregas e questionários conservam os últimos valores conhecidos.
- `sync_status` mantém a última tentativa, o último sucesso, a duração em milissegundos e o número de alterações. Um índice parcial garante apenas um estado global por categoria. O modo automático verifica se passaram sete dias desde a última tentativa completa e repete as categorias em falta na próxima chamada. Cada fórum tem um limite de 1000 discussões por execução. Uma recolha truncada é parcial.
- `preferences` e `notifications` ficam disponíveis para o agente. O MCP gera notificações locais durante a sincronização. O agendamento e o envio externo ficam para uma fase posterior.

O esquema valida as datas de abertura e fecho e só permite contagens de tentativas nos questionários. Quando o Moodle fornece a última alteração do trabalho, a sincronização guarda-a em `activities.modified_at`. A chave única `event_key` impede notificações repetidas para o mesmo evento.

### Cifragem local

O módulo `cipher.ts` usa SQLCipher através de `@signalapp/sqlcipher` (AGPL-3.0-only). O módulo `keyring.ts` guarda uma chave aleatória de 32 bytes no gestor de credenciais do sistema através de `@napi-rs/keyring`. A entrada é identificada pelo hash do caminho absoluto. A aplicação só gera uma chave quando cria uma base ou converte uma base em claro.

O MCP recusa bases sem cifragem ou incompatíveis. A simulação não altera os dados. O token tem uma entrada própria no gestor de credenciais. A cifragem da base não abrange os documentos descarregados.

### Vistas SQLite

![Cinco vistas, respetivas colunas e fontes](docs/vistas.svg)

- `pending_activities` inclui atividades sem conclusão registada, mesmo com estado desconhecido. Exclui itens manuais de avaliação e registos removidos.
- `upcoming_deadlines` ordena os prazos futuros das atividades pendentes e dá prioridade à prorrogação.
- `course_grades` mostra as notas por cadeira e usa o nome da atividade quando a componente não tem um nome distinto.
- `unread_notifications` apresenta as notificações com `read_at` a NULL, das mais recentes para as mais antigas.

A vista `removed_items` reúne os registos com `removed_at` preenchido em seis tabelas através de `UNION ALL`. Cada par `(source, id)` identifica um registo. A ferramenta `listar_removidos` consulta a vista por categoria e cadeira, sem duplicar dados. Uma reposição retira o item da vista.

### Novidades e resumo académico

O esquema mantém as nove tabelas e as cinco vistas. Os triggers em `src/database/triggers.ts` gravam as novidades na tabela `notifications`, na mesma transação que altera o registo. A primeira recolha com sucesso por cadeira e categoria estabelece a referência. As condições dos triggers comparam o estado anterior e o novo para evitar repetições. Cada ocorrência tem uma chave local distinta, incluindo quando um prazo volta a um valor anterior. A data `created_at` corresponde à deteção em UTC.

- `activity_added`, `activity_removed`, `activity_restored` e `deadline_changed` acompanham trabalhos e questionários. O prazo efetivo dá prioridade à prorrogação.
- `grade_published` e `grade_updated` indicam a publicação e a alteração de uma classificação visível.
- `material_added` e `material_updated` acompanham ficheiros. Uma mudança do caminho local ou do hash por si só não cria um aviso.
- `announcement_added` identifica uma nova discussão num fórum de anúncios do tipo `news`. A caixa de notificações oficial do Moodle continua fora da recolha.

As consultas em `src/database/summary.ts` são independentes da apresentação MCP. As ferramentas identificam a conta através de `siteInfo`, que pode exigir ligação ao Moodle. Leem uma transação consistente, sem iniciar outra sincronização. A consulta de novidades permite marcar a página devolvida como lida mediante pedido explícito. O resumo mantém os avisos por ler e usa a hora de Lisboa nos prazos. As janelas são períodos de 24 horas. O resumo exclui dos atrasos as entregas sem estado conhecido e avisa quando a recolha é parcial ou tem mais de 24 horas.
