# Mutantes r3958

Branch: `fix/r3863-janela-e-prontidao`
HEAD inicial: `08345f5882030453759f93e9740ce5639dd5a0a1`

## TDD no HEAD inicial

Comando: `rtk proxy npx vitest run test/connection.test.ts -t 'T40|T41|T42|T43'`

Saída: `3 failed | 1 passed | 79 skipped (83)`. T40 e T41 lançaram `EROFS` pelo callback de close. T42 também lançou `EROFS`. T43 passou.

## Mutação do tratamento central de erro

Mutação temporária: relançar o erro de filesystem no `catch` de `wipeAuth()`.

Comando: `rtk proxy npx vitest run test/connection.test.ts -t 'T40'`

Saída: `1 failed | 83 skipped (84)`. T40 recebeu `read-only file system`, em vez de `auth revocation could not be completed`.

## Mutação da coleta final de épocas

Mutação temporária: chamar `collectOldEpochs(newId)` sem modo estrito em `wipeAuth()`.

Comando: `rtk proxy npx vitest run test/connection.test.ts -t 'T44'`

Saída: `1 failed | 83 skipped (84)`. T44 encontrou `revocationPending=false` após a falha de GC.

## Código restaurado

Comando: `rtk proxy npx vitest run test/connection.test.ts -t 'T40|T41|T42|T43|T44'`

Saída: `5 passed | 79 skipped (84)`. Duração: 337 ms.
