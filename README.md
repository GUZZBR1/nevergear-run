# nevergear-run

Detector de corrida no lugar com uma webcam comum, vendo só a parte de cima do corpo
(ombros obrigatórios; cabeça e quadril ajudam). Roda no navegador com MediaPipe Pose.

```bash
npm install
npm run dev        # http://localhost:5173
npm test
npm run replay -- gravacao.json
```

`?model=lite` usa o modelo menor. Gravações longas são divididas em partes de uns 100 MB, cada uma com um link para baixar
(elas somem se a página for fechada); o `replay` trata cada parte como uma gravação separada.

O MediaPipe tenta enviar métricas de uso ao Google; a política `connect-src 'self'` em
`index.html` bloqueia esse envio.

## Trilha 3D (`/game.html`)

Volta fechada de 1300 m em escala real: praça, ponte vermelha, mata, túnel, mirante e descida
costeira. Levantar os dois braços faz o avatar dançar; ao cruzar a volta (ou em "Encerrar
corrida") aparece o resumo, separando o medido do estimado.

- `?s=250` ou `?trailPreview=1`: inspeciona o mapa na câmera do jogador (1–6 zonas, `[` `]` 20 m).
- `?validate=1`: relatório PASS/FAIL completo no navegador, com draw calls e FPS.
- `npm run validate`: os critérios geométricos, sem navegador.
- `node scripts/trim-animations.mjs`: regera o GLB com só os 5 clipes usados.

**Sala:** "Entrar na sala" usa um relay no próprio `npm run dev` / `vite preview` (sala única,
nada é guardado). Cada um envia posição, velocidade, avatar e dança a 15 Hz; a voz vai direto
entre os navegadores (WebRTC, sem STUN/TURN), posicionada pela distância. Para outras máquinas
é preciso servir em HTTPS (o navegador exige para câmera e microfone); `npm run dev` só escuta
em `localhost`. Não há largada sincronizada nem hospedagem de produção do relay:
a ordem de chegada entre jogadores é a ordem em que cada chegada alcança o relay. Os rivais só
largam quando você começa a correr.

## Voz por proximidade

Abra `http://localhost:5173` em duas abas, clique em **Ativar voz** nas duas e mova X/Z no painel
de teste local. Use fones para evitar microfonia. O teste usa `BroadcastChannel` no lugar do
servidor; o multiplayer precisa implementar `MultiplayerVoiceBridge` (`src/voice/types.ts`) e
passar servidores STUN/TURN em `iceServers`. A conexão é direta entre os jogadores.

A distância abafa os agudos e quem fala de costas soa mais baixo (controle **Orientação**). O jogo
pode marcar obstáculos com `setPeerOcclusion(peerId, 0..1)`. O microfone passa por um passa-altas, pela
supressão de ruído RNNoise (WASM em `AudioWorklet`; `noiseSuppression: false` desliga) e por um
compressor; a saída passa por um limitador. Jogadores a mais de 22 m deixam de receber e de tocar
áudio até voltarem a menos de 18 m (`cullMarginMeters`), sem fechar a conexão.

## Como decide

Os ombros sobem e descem juntos a cada passo. Essa oscilação, medida em larguras de ombro,
separa corrida de parado ou de só mexer os braços. Marcha é percebida pelo balanço lateral.

## Limites

- É corrida no lugar.
- Os limiares foram ajustados nas gravações de um único jogador.
- A margem para detectar marcha é estreita.
- O tronco não diz qual é a perna esquerda ou direita.

## Origem

`src/detector/` e boa parte dos testes vêm de
[santleme/nevergear](https://github.com/santleme/nevergear), commit `e41f735`, sem mudar limiares.
Aqui há correções que o original não tem: fim da corrida ao passar a andar rápido, pulo no meio
de uma corrida percebida pelos joelhos e marcha com a cabeça aparecendo de forma intermitente.
`src/pipeline.ts` é o trecho de locomoção do `ActionPipeline` de lá.
Os modelos em `public/mediapipe/models/` são do MediaPipe (Google, Apache-2.0).
