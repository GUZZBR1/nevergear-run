# nevergear-run

Detector de corrida no lugar com uma webcam comum, vendo só a parte de cima do corpo
(ombros obrigatórios; cabeça e quadril ajudam). Roda no navegador com MediaPipe Pose.

Requer **Node 24.x** (os scripts `.ts` usam type-stripping nativo).

```bash
npm install
npm run dev             # http://localhost:5173
npm run typecheck       # checa src/ (navegador) e tests/scripts (Node)
npm test
npm run build           # copia o runtime WASM, confere SHA256SUMS, typecheck e bundle
npm run replay -- gravacao.json
npm run simulate-trail  # balanceamento dos NPCs da trilha
```

`predev` e `prebuild` executam `scripts/copy-wasm.mjs`, que copia `vision_wasm_internal.{js,wasm}`
de `@mediapipe/tasks-vision` para `public/mediapipe/wasm/` e valida os modelos em
`public/mediapipe/models/SHA256SUMS`.

## Navegador e gravações

- Requer contexto seguro (`http://localhost` ou HTTPS) para `getUserMedia` e suporte a
  `HTMLVideoElement.requestVideoFrameCallback`.
- O MediaPipe tenta o delegate **GPU** primeiro e cai para **CPU** (com aviso no console) se a
  inicialização WebGL falhar.
- `?model=lite` usa o modelo menor (`pose_landmarker_lite`).
- Gravações longas são divididas em partes de uns 100 MB no formato
  `{ "label": string, "frames": [{ "snapshot": PoseSnapshot }] }`, cada uma com link para baixar
  e botão para remover da memória (elas somem se a página for fechada); o `replay` trata cada
  parte como uma gravação separada.
- O MediaPipe tenta enviar métricas de uso ao Google; a política `connect-src 'self'` em
  `index.html` bloqueia esse envio.

## Como decide

Os ombros sobem e descem juntos a cada passo. Essa oscilação, medida em larguras de ombro,
separa corrida de parado ou de só mexer os braços. Marcha é percebida pelo balanço lateral.

A velocidade virtual é `cadência × comprimento de passada`: a passada vem da cadência sozinha
(curva calibrada de 0,55 m a 1,95 m entre 60 e 300 passos/min, como na corrida real, onde a
passada cresce com a velocidade) e o esforço — velocidade vertical coerente do quique e balanço
de braços — modula esse comprimento em no máximo ±20%. Assim, correr mais rápido vira andar
mais rápido de forma monotônica, e quicar alto devagar nunca ganha de quem corre rápido e
eficiente. O canal legado `sprintSpeed01` segue a mesma ideia: a curva por cadência agora vai
até 320 passos/min em vez de saturar em 200. Detalhes e limites em
[`docs/research/continuous-speed-estimation.md`](docs/research/continuous-speed-estimation.md).

## IA da trilha

`src/trail/` contém a simulação independente dos NPCs de corrida em trilha (rivais, figurantes e
torcida), sem camada de renderização; veja [`src/trail/README.md`](src/trail/README.md).

## Limites

- É corrida no lugar.
- Os limiares foram ajustados nas gravações de um único jogador.
- A margem para detectar marcha é estreita.
- O tronco não diz qual é a perna esquerda ou direita.

## Origem e licenças

`src/detector/` e boa parte dos testes vêm de
[santleme/nevergear](https://github.com/santleme/nevergear), commit `e41f735`, sem mudar limiares.
Aqui há correções que o original não tem: fim da corrida ao passar a andar rápido, pulo no meio
de uma corrida percebida pelos joelhos e marcha com a cabeça aparecendo de forma intermitente.
`src/pipeline.ts` é o trecho de locomoção do `ActionPipeline` de lá.
Os modelos em `public/mediapipe/models/` são do MediaPipe (Google, Apache-2.0 — cópia da licença
em [`public/mediapipe/models/LICENSE-APACHE-2.0`](public/mediapipe/models/LICENSE-APACHE-2.0)).
