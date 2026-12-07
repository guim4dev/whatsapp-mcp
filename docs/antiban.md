# Antiban: proteção contra bloqueio da conta

Este servidor usa a parte defensiva do `baileys-antiban` 3.8.1. Ele reduz o risco de a conta do WhatsApp ser bloqueada.
Ele não contorna nenhuma regra do WhatsApp.

## Versão e instalação

- Versão exata: `baileys-antiban` 3.8.1 em `package.json`, sem `^`.
- `.npmrc` com `ignore-scripts=true`. Nenhum script de instalação de terceiros roda.
- Só `src/wa/antiban.ts` importa o pacote. Ele importa só cinco nomes. `test/antiban-boundary.test.ts` confere isso.

## O que está ligado

| Classe | Uso neste servidor |
|---|---|
| `HealthMonitor` | Pontuação de risco. Recebe desconexões, 403, 401, 463 e falhas de envio. |
| `PostReconnectThrottle` | Após cada abertura da conexão, rampa de 60 s. No início, 1 envio por minuto. Sobe até 8. |
| `RateLimiter` | Pausa entre envios. Chat novo e texto longo recebem pausa extra. |
| `WarmUp` | Aquecimento da conta. Ver a seção Aquecimento. |
| `TimelockGuard` | Depois de um 463, só chats já conhecidos recebem mensagem. |

## O que está desligado, e por quê

- **Proxy** (`proxyRotator`): o servidor não usa proxy. A saída é direta.
- **Webhooks** (`fetch`): o servidor não envia dados para fora.
- **Outros módulos do pacote**: não são importados. O servidor tem o próprio banco, as próprias credenciais e a própria recuperação de mensagens.
- **CLI do pacote**: nunca roda. Ele altera arquivos.
- **`classifyDisconnect` do pacote**: não decide a ação. Ele marca 515, 405, 409 e 428 como `fatal`. A ação de reconexão vem do `classifyDisconnect` de `src/wa/connection.ts`, sem mudança. O antiban só recebe o código.

## Risco

A pontuação segue a fórmula do `health.js` 3.8.1:

- 403: 40 pontos por evento.
- 401: 60 pontos, uma vez.
- 463: 25 pontos, uma vez.
- Três ou mais desconexões: 30 pontos.
- Cinco ou mais falhas de envio: 20 pontos.
- Janela de 1 hora. Teto de 100.
- Decaimento desde o evento ruim mais recente: 2 pontos por minuto após 403 ou 401. 5 pontos por minuto nos demais.

Níveis: baixo abaixo de 15. Médio de 15. Alto de 40. Crítico de 80.

515 e 428 não contam como desconexão ruim. 515 é o reinício após o pareamento. 428 é o fechamento normal.

## Reconexão retida

Com risco alto ou crítico, a reconexão automática espera. Ela confere o risco de novo a cada 300 s.

Não são retidos:

- a janela de vínculo aberta;
- o reinício 515;
- o relink (401) e o stop (440).

Dica de atraso mínimo: 412 espera 30 s. 429 espera 300 s. 503 espera 60 s. O atraso usado é o maior entre o backoff e a dica.

Enquanto a reconexão é retida, `whatsapp_status` mostra `reconnect_held: true`.

### Limitação conhecida: um 403 isolado

Um 403 vale 40 pontos. Isso é risco alto, mas só por cerca de 30 s. Depois disso, o risco fica médio.
A conferência de 300 s vê o risco médio e reconecta. Assim, um 403 isolado segura a reconexão só até a primeira conferência.
Esta versão não muda isso. Decisão pendente.

## Envio

Ordem em `send_message`:

1. Política do servidor: `ALLOW_SEND`, lista de permitidos e formato do número. Uma recusa aqui não toca o antiban.
2. Vínculo aberto.
3. Antiban: risco, throttle, timelock, aquecimento e pausa. Um bloqueio aqui não gasta a cota diária.
4. Cota do servidor (`SEND_RATE_PER_MIN`, `SEND_RATE_PER_HOUR`, `SEND_RATE_PER_DAY`). A pausa usada é o maior valor entre a pausa humana (1 a 4 s) e a do antiban.
5. Envio. Com sucesso, o antiban registra o envio. Com falha do próprio envio, conta como falha. Um 463 marca timelock. Recusa de política não conta como falha.

Uma pausa do antiban acima de 15 s não é esperada. Ela é uma janela de taxa cheia. O envio é bloqueado com a mensagem "try again later".

Os limites do antiban (8 por minuto, 200 por hora e 1500 por dia) são mais altos que os padrões do servidor (5, 20 e 50). Por isso a cota do servidor limita primeiro.

## Estado salvo: `antiban.json`

- Caminho: `DATA_DIR/antiban.json`, no volume de dados.
- Na reversão local (`rm -rf ~/.local/share/whatsapp-mcp`), este arquivo é apagado, além da sessão e do banco. Os tokens ficam em `~/.config/whatsapp-mcp`. Apague essa pasta também se quiser zerar tudo.
- Guarda: o risco, `held_until`, os eventos ruins da última hora (tipo e timestamp original), o estado do aquecimento e os chats conhecidos (JIDs).
- Os JIDs não aparecem em status nem em log.
- Lido só depois de adquirir o lease e antes de a conexão começar.
- Escrito só com o lease. Escrita atômica, modo 600.
- Arquivo ausente: risco zero, sem log. Arquivo inválido ou truncado: risco zero e log `antiban_state_invalid`. O processo não cai.
- Evento com timestamp mais de 2 min no futuro é descartado. `held_until` não passa de 1 hora à frente.

Um reinício não zera o risco. Um reinício 30 minutos depois dá o mesmo risco que não reiniciar.

## Status e logs

`whatsapp_status.antiban` traz: `risk`, `score`, `disconnects_last_hour`, `failed_last_hour`, `reconnect_held`, `send_throttled`, `timelocked` e `warmup` (`phase`, `day`, `total_days`, `today_limit`, `today_sent`).
Não traz número, JID, texto nem motivo.

`scripts/status_local.sh` imprime esses campos numa linha `antiban: ...`.

Eventos de log novos: `reconnect_held`, `antiban_state_invalid` e `antiban_state_failed`.

## Aquecimento

O `WarmUp` conta 7 dias. No dia 1 cabem 20 envios. Cada dia seguinte aceita cerca de 1,8 vez o dia anterior.
Esse teto vale também para a conta antiga do dono.

O estado do aquecimento só é gravado em `antiban.json` quando há evento ruim ou envio. Com o envio desligado, só um evento ruim grava o estado.
Sem estado gravado, cada boot começa no dia 1. O dia 1 começa na hora do boot, não no primeiro envio.
Quando o estado está gravado, o próximo boot continua a contagem.

Decisão: manter o aquecimento. Ele só afeta o envio, que está desligado. Mais estrito é mais seguro.

## Dependências transitivas

O `baileys-antiban` 3.8.1 declara três dependências: `http-proxy-agent`, `https-proxy-agent` e `socks-proxy-agent`. Elas trazem o restante.

| Pacote | Vem de | Novo no lock |
|---|---|---|
| `http-proxy-agent` 9.1.0 | antiban | sim |
| `https-proxy-agent` 9.1.0 | antiban | sim |
| `socks-proxy-agent` 10.1.0 | antiban | sim |
| `agent-base` | os três agentes | sim |
| `proxy-agent-negotiate` | http-proxy-agent e https-proxy-agent | sim |
| `socks` | socks-proxy-agent | sim |
| `smart-buffer` | socks | sim |
| `debug` | vários pacotes | não (já existia) |
| `ms` | debug | não (já existia) |
| `ip-address` | socks e outros pacotes | não (já existia) |

Nenhum deles é carregado pelo antiban sem o proxyRotator. Só `proxyRotator.js` referencia os três agentes, e só dentro de `require` lazy.
O teste `test/antiban-egress.test.ts` prova que o pacote carrega com os três agentes recusados por nome.

## Auditoria

```bash
bash scripts/auditar_antiban.sh
```

Precisa de rede. A auditoria confere:

- versão exata, no `package.json` e no lock;
- sha512 do tgz do registro contra o integrity do lock;
- assinatura do registro (`npm audit signatures`);
- ausência de scripts de instalação;
- padrões em `dist/*.js`: `child_process`, `eval`, `new Function`, imports de rede, `fetch`, `process.env`, escrita e leitura de arquivo, e `createRequire`.

Um achado fora da lista de permitidos sai com exit 1 e lista `arquivo:linha`.

Lista de permitidos: `webhooks.js` (fetch); `proxyRotator.js` (createRequire); `persist.js`, `stateAdapter.js`, `messageRecovery.js`, `credsSnapshot.js`, `lidFirstResolver.js` e `cli.js` (leitura e escrita de arquivo).

Resultado de 2026-12-07:

```text
versão: baileys-antiban@3.8.1
integrity do tgz:  sha512-UV5tdY+DAiqdQPzvZDvOado0pl+JRAJE9h0JfhH4o1Pq3eAajzTUZ/0f6zUKdatmNFhBCtuUXTZtBQolUtsAwA==
integrity do lock: sha512-UV5tdY+DAiqdQPzvZDvOado0pl+JRAJE9h0JfhH4o1Pq3eAajzTUZ/0f6zUKdatmNFhBCtuUXTZtBQolUtsAwA==
integridade: ok
audited 241 packages in 3s
241 packages have verified registry signatures
57 packages have verified attestations
scripts de instalação: nenhum
padrão child_process: 0 permitido(s), 0 fora da lista
padrão eval: 0 permitido(s), 0 fora da lista
padrão new-Function: 0 permitido(s), 0 fora da lista
padrão net-modules: 0 permitido(s), 0 fora da lista
padrão fetch: 1 permitido(s), 0 fora da lista
padrão process-env: 0 permitido(s), 0 fora da lista
padrão fs-write: 15 permitido(s), 0 fora da lista
padrão fs-read: 4 permitido(s), 0 fora da lista
padrão createRequire: 2 permitido(s), 0 fora da lista
auditoria: OK (baileys-antiban@3.8.1)
```

## Trocar a versão

Só assim:

1. Mude a versão exata em `package.json`. Sem `^`.
2. Rode `npm install --ignore-scripts --save-exact baileys-antiban@<versão>`.
3. Rode `bash scripts/auditar_antiban.sh`. Ele tem de passar.
4. Leia o diff do pacote e a lista de achados.
5. Rode a suíte. Peça revisão antes do merge.

## Testes

- `test/antiban.test.ts`: fórmula, decaimento, reinício, relógio, arquivo e envio no adaptador.
- `test/antiban-connection.test.ts`: retenção, janela de vínculo, relink, stop e dicas de atraso.
- `test/antiban-tools.test.ts`: envio pelo MCP, status e leitura sem sinal de saída.
- `test/antiban-egress.test.ts`: processo filho sem rede, com controle.
- `test/antiban-boundary.test.ts`: só um arquivo importa o pacote.
- `test/antiban-audit-script.test.ts`: sintaxe do script de auditoria.
