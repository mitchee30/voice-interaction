# voice-interaction

奶茶店的实时语音点单。顾客直接说话点单，不用按按钮；AI 说话的时候顾客也可以随时插嘴。可以单独跑（自带一个演示页），也可以当成依赖装进别的店铺网站。

## 它做了什么

语音这部分：
- 浏览器里跑 Silero VAD（@ricky0123/vad-web）判断顾客什么时候开始说、什么时候说完，说完自动发送。
- 打断：AI 播报时顾客一开口就先暂停。识别出来如果只是回声、"嗯""对"这种应答或者空的，就从停下的地方接着播；如果是真的新要求，就丢掉旧回复，取消还没做完的模型和合成请求。
- 被打断时浏览器会告诉服务器播到了第几句，对话记录里只留顾客真正听到的部分。
- 每句话有一个轮次号，识别、大模型、合成、播放每一步都会检查这一轮是不是已经被取消。
- 大模型边输出边按标点断句，每句马上去合成（最多 3 句并行），音频是 24kHz PCM 流，边收边播，按顺序播放。合成走 OpenAI Realtime API（gpt-realtime-2.1-mini），连接打开后会复用，顾客一连上就先开好一个，第一句不用等握手。
- 顾客话没说完（比如结尾是"还有""然后"、逗号）会多等 1.2 秒；识别模型没人说话时吐出的"谢谢观看"之类直接忽略。
- 90 秒没人说话或者页面切到后台就释放麦克风；断线 5 分钟内重连能接着之前的对话。
- 每轮记录识别、首个字、首个声音的耗时，服务器日志里有 `[TIMING]`。

点单这部分：
- 菜单（饮品、甜度冰量、小料、价格、售罄）直接放进提示词，小店用不着向量数据库。
- AI 通过工具改购物车（`add_to_cart` / `update_cart_line` / `remove_cart_line`），服务器会再校验一遍：售罄、不存在的选项、数量上限都会被拒。
- 价格由代码算，AI 不能改价、打折或者付款，结账永远是顾客自己点。
- 菜单名称作为识别提示，"芋泥波波"这种词更容易识别对。顾客说中文就回中文，说英文就回英文。
- 没有 `OPENAI_API_KEY` 时是演示模式：打字点单、关键词识别、浏览器自带朗读。
- 限流：只允许同域页面连接，每个连接每分钟 20 轮，每个 IP 每小时 200 轮、最多 10 个连接，全站每天默认 3000 轮。

## 运行

需要 Node.js 20+。

```bash
npm install
cp .env.example .env      # 填 OPENAI_API_KEY，不填就是演示模式
npm start                 # http://localhost:8787
```

打开页面，点左边的"开启全双工语音交互"，允许麦克风，然后说"两杯珍珠奶茶，一杯少冰"。AI 回答的时候插一句"换成燕麦奶"试试打断。

URL 加 `?debug` 可以在浏览器控制台看 `[VAD] [PLAYBACK] [BARGE_IN]` 日志，加 `?idle=10000` 可以把释放麦克风的时间改成 10 秒。

## 文件

| 文件 | 作用 |
|---|---|
| `audio_interaction.js` | 每个顾客连接一个 `VoiceAssistantController`：轮次、打断、识别 → 点单 → 流式合成 |
| `public/audio_client.js` | 浏览器端：麦克风、VAD、播放的暂停/继续/丢弃 |
| `turn_rules.js` | 应答词、回声、没说完、识别幻听的判断 |
| `order_agent.js` | 提示词、工具定义、大模型和工具的循环 |
| `menu_store.js` | 菜单校验、购物车、算价格 |
| `sentence_splitter.js` | 流式回复断句 |
| `providers/openai.js` | OpenAI 的识别和对话（fetch），合成交给下面这个文件；没用 SDK |
| `providers/openai_realtime.js` | 用 Realtime API 合成语音：WebSocket 连接池、打断时取消、超时和断线处理 |
| `providers/mock.js` | 演示模式 |
| `index.js` | 对外入口 `createVoiceServer()` |
| `config_data.js` | 所有参数：采样率、静音时长、阈值、模型名、限流 |

## 接进自己的网站

```bash
npm install github:mitchee30/voice-interaction
```

服务器（Express）：

```js
const { createVoiceServer } = require('voice-interaction');

const voice = createVoiceServer({
  shopName: 'My Tea Shop',
  getMenu: () => buildVoiceMenu(), // 转成 data/menu.json 的格式，价格用"分"
});
app.use(voice.assets());   // 提供 /voice/audio_client.js
voice.attach(httpServer);  // WebSocket 在 /voice/ws
```

如果网站自己已经有 WebSocket，要改成 `noServer` 按路径分流，不然会抢走 `/voice/ws` 的连接。部署在代理后面（Render、nginx 等）时设 `VOICE_TRUST_PROXY=1`，按 IP 限流才准。

浏览器：

```js
import { VoiceAssistantClient } from '/voice/audio_client.js';

const client = new VoiceAssistantClient({
  getCart: () => cartLines,
  onCart: (op) => applyToCart(op),
  onUserSpeech: (text, turn) => { /* ... */ },
  onAssistantReplyChunk: (turn, text) => { /* ... */ },
  onStateChange: (state) => { /* off/connecting/idle/hearing/thinking/speaking/... */ },
});
micButton.onclick = () => client.start();  // 必须在点击事件里调用，iPhone 要求
```

## 配置

环境变量见 `.env.example`（模型名、合成格式、限流、代理），其他参数在 `config_data.js`。

## 注意

- 浏览器只在 HTTPS 或 localhost 下给麦克风权限。
- 外放时回声可能漏进麦克风。识别出来和 AI 刚说的一样会接着播，但还是会多花一次识别的钱，最好戴耳机。
- PCM 流大约 48KB/秒。Realtime 模型只给原始音频，所以能选的只有 `pcm`（边合成边播）和 `wav`（每句合成完再播）；`mp3` 只有旧的 `/v1/audio/speech` 模型才有。
- 每轮要调一次识别、一到两次对话、每句一次合成，都按量计费，上线前在 OpenAI 后台设好上限。
- 识别要等一句话说完才开始，不是边说边识别。"没说完"和"应答词"是用规则判断的，有些说法会判断错。
- OpenAI 的 `/v1/audio/speech` 模型（gpt-4o-mini-tts、tts-1、tts-1-hd）2027-01-06 下线，所以默认改成了 gpt-realtime-2.1-mini。它本来是聊天用的语音模型，不保证一字不差地照读。提示词要求它逐句照读，服务器会拿它实际说出来的话跟原文比，差得多就在日志里打一条 `[TTS]` 警告。
- 想换回旧接口（比如接别家兼容 OpenAI 的服务），把 `OPENAI_TTS_MODEL` 设成不带 `realtime` 的模型名就会走 `/v1/audio/speech`。
- 合成的中文声音有口音，以后可以在 `providers/` 里加一个阿里云 CosyVoice。

## 测试

```bash
npm test            # 单元 + 集成测试，用假的 OpenAI 服务器，不花钱
npm run test:e2e    # 真 Chromium + 真 VAD + 假麦克风
```
