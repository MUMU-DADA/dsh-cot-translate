# 决策记录

> 本文件记录 2026-10-19 会话中确定的方向。改任何决策前先改这里，再改代码。
> 每条：背景 → 决策 → 备选与放弃原因 → 后果。
> 事实依据见 [RESEARCH.md](RESEARCH.md)。

## ADR-001 只做显示层翻译，不让模型改用中文思考

**背景**：用户看不懂英文思维链，希望“看到我在想什么”。两条路：让模型用中文思考，或在界面上把思考翻成中文。

**决策**：本插件只做显示层翻译。原文、上下文、模型行为都不改变。

**备选与放弃原因**

- 在 `~/.dsh/AGENTS.md` 或 persona 里加“思考用简体中文”：零安装，但服从性弱——现有 AGENTS.md 整篇中文，模型思考仍是英文；强行切换还可能引入翻译腔、术语摇摆，并改变推理 token 与质量。不能作为可靠方案。
- 换成中文能力更强的模型：不可控（模型选择不属于本插件），且不解决既有会话。

**后果**

- 优点：零风险、可随时关闭；译文不占上下文、模型看不到，不会形成“翻译污染”。
- 缺点：多一次模型调用（成本与延迟），见 ADR-004 / ADR-006。

## ADR-002 自研插件，而不是直接安装第三方 `dsh-think-translate`

**背景**：生态里 `dsh-think-translate` 1.2.12（UncleK，MIT，43★）已实现同类功能，README 明示支持 DSH 0.2.0-rc.2；官方实验插件要 0.2.1 运行时，当前不可用。

**决策**：按用户要求自研本项目。第三方实现只作为参考阅读，不 fork、不依赖。

**备选与放弃原因**

- 直接装第三方：最快可用，但 UI、provider 策略、翻译时机不可控，也无法按本项目口味定制；用户明确要自己的项目。
- 等官方 0.2.1 插件：要等桌面端升级，时间不可控。

**后果**

- 自研需要重做 provider 适配、分批策略、UI，工作量大；第三方可作为“立即可用”的过渡（用户尚未安装）。
- 参考其架构（同源 HTTP 路由 + host provider 链 + client 分批）已被验证可行。

## ADR-003 兼容基线：DSH 0.2.0-rc.2 + cordis 4.0.4

**背景**：本机 DSH Desktop 内置运行时实测为 dsh `0.2.0-rc.2`、cordis `4.0.4`、ui-chat / ui-primitives `0.2.0-rc.2`。官方实验插件的 peer 是 `0.2.1-alpha.2` + `cordis ~4.0.5-alpha.1`，当前装不上。

**决策**：本项目以 0.2.0-rc.2 为首要目标；不采用只有 0.2.1 才有的 API。桌面端升级后重新验证并更新本文件与 peer 范围。

**后果**：peerDependencies 暂时精确锁 `0.2.0-rc.2`（prerelease 的 semver 范围表达受限），升级时再放宽。

## ADR-004 本地模型优先：Hy-MT2-7B Q4_K_M，1.8B 作为快速档

**背景**：需要中英互译质量好、许可干净、能在 10GB 级 NVIDIA 独显 上跑的本地模型。

**决策**

- 首选 **腾讯 Hy-MT2-7B**，Ollama 标签 `kaelri/hy-mt2:7b-q4_K_M`（约 4.5GB，Q4_K_M；默认 Q6_K 6.2GB 也可）。
- 快速档 **Hy-MT2-1.8B**（`kaelri/hy-mt2:1.8b-q8_0` 约 2GB），亚秒级，质量仍优于部分商用 API。
- 备选 **Google TranslateGemma 12B / 4B**（Ollama 官方库 `translategemma`，55 语言，Gemma 许可）。
- 不使用通用聊天模型（qwen2.5 等）做翻译：同尺寸下翻译质量不如专用 MT 模型。

**备选与放弃原因**

- Hy-MT2-30B-A3B：Q4 约 18GB，10GB 显存放不下。
- 官方 1.25bit 量化：依赖尚未合并的 llama.cpp PR #22836，见 ADR-009。
- 在线免费 Google：仅作为显式开启后的兜底（默认关闭，隐私优先）；Bing 未接入。

**后果**

- 许可：Hy-MT2 在 HF 标注 Apache-2.0（Ollama 包装页提到腾讯 HY 社区许可），个人使用无碍。
- 质量预期：专用 MT 模型对“只输出译文”的简单指令表现好，但复杂指令遵循一般；插件发送的提示词要短、明确。
- 成本：本地推理 0 token 费用，只有电费/显存。

## ADR-005 不部署到路由器

**决策**：翻译模型随 DSH 在桌面运行，不部署到路由器等共享基础设施。

**理由**：缺少 AVX / AVX2 / F16C 的低功耗设备推理速度不足；持续推理会争用基础服务的计算资源。

**备选**：不将此类设备用作推理兜底，收益不足以抵消维护成本。

## ADR-006 模型按需加载，不常驻显存

**背景**：用户担心“GPU 跑本地模型，不翻译时就是空转”。

**决策**：通过 Ollama 的空闲卸载机制按需加载：默认 `OLLAMA_KEEP_ALIVE=5m`（5 分钟无请求卸载模型），可设为 `0` 每次用完立即释放；插件自身也只在有翻译需求时触达 provider。

**事实依据**

- GPU 空闲基线取决于设备及其他应用；卸载模型后释放其占用的显存。
- 加载 7B Q4 时额外约 4.5GB 显存；不推理时不增加功耗；卸载后回到基线。
- 常驻 Ollama 后台进程约 100MB 内存、0% GPU。

**后果**：首次翻译有 2–4 秒模型加载延迟；懒加载模式下可接受。

## ADR-007 隐私与安全边界

**决策**

- 只翻译自然语言：代码块、行内代码、路径、命令、URL、标识符在送翻前剔除，翻完原样还原。
- 译文只进浏览器显示，不写会话、不进上下文、不落盘原文（服务端只做 LRU 缓存）。
- provider 密钥只从环境变量或 `~/.dsh/.credentials.yaml` 运行期解析，绝不写入插件配置；日志只记长度/耗时，不记原文。
- 只接受同源/本机请求；不监听 0.0.0.0；不做局域网共享服务。

**理由**：思考文本可能包含代码、路径、内部信息，泄漏面必须最小化；运行期读取的 provider 凭据不能被插件复制或持久化。

## ADR-008 失败策略：fail-open + 负缓存

**决策**

- provider 链按用户排序尝试；单个失败自动降级到下一个；全部失败时返回空译文，UI 显示原文。
- 失败结果做 30 秒负缓存，避免重试风暴；成功结果进 LRU（约 600 条）。
- 每批请求带超时，本地模型加载慢时给足余量（首 token 允许数秒）。

**后果**：翻译不可用时界面退化为纯英文原文，功能不阻塞使用。

## ADR-009 不使用官方 1.25bit GGUF

**背景**：Hy-MT2 提供 1.25bit（Sherry/STQ）极端量化，1.8B 可压到约 440MB，很适合端侧。

**决策**：本项目只用普通量化（Q4_K_M / Q6_K / Q8_0）。

**原因**：官方 GGUF 模型卡注明该格式依赖 STQ 内核（llama.cpp PR #22836）；2026-10-19 查证该 PR 仍为 **open**（`mergeable: false`），标准 Ollama/llama.cpp 跑不了。

**后果**：体积大一些，但兼容所有现成运行时。

## ADR-010 默认只翻思考，不翻回答

**决策**：翻译目标是 Think 行（reasoning）。最终回答默认不翻，作为可选项（默认关闭）。

**理由**：用户的痛点是“看不懂英文思考”；回答通常已经是中文，重复翻译反而增加成本与噪音。

## ADR-011 译文落在「回合尾部卡片」，不替换 assistant-step 渲染器

**背景**：M1 要确定译文画在哪。原计划「内联在 Think 行下方」（ROADMAP M1），前提是 `conversation.chat.node` 允许同名 key 叠加。

**决策**：用 `conversation.chat.turnTail`（list 槽位）注册「回合译文卡片」；**不**替换 `conversation.chat.node` 的 `assistant-step`。

**事实依据**（0.2.0-rc.2 实测，见 RESEARCH §3.2 / §3.3）

- `conversation.chat.node` 是 keyed，键域被 `ChatNodeKind` 固定，`assistant-step` 已被 ui-chat 的 `AssistantNodeView` 占用；注册同名 key 是**替换**，目录里标 `replaceRisk: "shadows-shipped-ui"`。
- 没有 reasoning 级别的子槽位或装饰器；`turnTail` 是官方留给产物扩展的位置（ui-plan / ui-deliverables / ui-schedule 都在用），且能通过 `ChatNodeStore.turnDataSource(turn, "assistant-step")` 读到**含隐藏节点**的 reasoning 数据。

**备选与放弃原因**

- 替换 `assistant-step`：要重写 reasoning 行、markdown、图片、折叠与 turnProcess 投影 —— 等于分叉 shell 渲染器，DSH 一升级就碎。
- `shell.overlay` 浮层跟随 Think 行：视觉上最接近“叠加”，但依赖 DOM 定位与观察，脆弱；留作 M1b 的实时形态单独评估。
- `sidebar.right.pane.tab` 右侧面板：适合“整段会话译文视图”，不适合“每条思考旁边”；留到 M4 之后再评估。

**后果**

- 优点：零侵入、升级安全；能拿到完整 reasoning（含隐藏节点）；list 槽位条目返回 null 即不占位，没有推理的回合什么都不显示。
- 缺点：**`turnTail` 只在回合完成后渲染**，进行中的回合没有译文 —— “实时”要等 M1b 的浮层/面板形态。

> **本 ADR 的落点选择已被 ADR-014 取代**（2026-10-19 用户明确要求：展开思考时就地双栏对照，
> 不要回合底部的卡片）。ADR-011 里“不替换 assistant-step”的判断仍然成立，继续有效。

## ADR-012 配置自己归一化，不引入 schemastery

**背景**：host 插件的配置来自 profile patch。cordis 4 支持 standard-schema 校验（`runtime.Config`），仓库里官方插件都用 `@deepseek-ai/schemastery`。

**决策**：不声明 `Config` schema，改在 `src/host/config.ts` 里用纯函数归一化：未知字段忽略、非法值回退默认、数值夹取、链去重，**永不抛错**。

**备选与放弃原因**

- 引入 schemastery：多一个运行时依赖，且把配置形状绑在一个版本上；桌面端升级时 schema 行为可能变化。本项目 host 半目前**零 `@deepseek-ai/*` 依赖**（bundle 自包含，能在 node 里直接单测），这个性质值钱。
- 不校验直接透传：配置写错会在运行期炸，或者静默产生怪行为。

**后果**

- 优点：配置永远不会让插件挂不上；归一化逻辑可单测（`test/host.test.mjs` 覆盖了夹取/去重/默认）。
- 缺点：profile 里写错的 key 不会报错、不会被 UI 提示，只能靠日志/测试兜。

## ADR-013 剔除技术片段用「分段保留」，不用占位符

**背景**：AGENTS 红线要求代码/路径/URL/标识符送翻前剔除、翻完原样还原。常见做法是替换成占位符再还原。

**决策**：不替换占位符，而是把文本切成「要翻的自然语言片段」与「原样保留片段」，只翻前者，按原顺序拼回（`src/client/strip.ts`）。

**备选与放弃原因**

- 占位符（`<x1>`、`⟦1⟧`）：翻译专用模型可能改写、翻译甚至吞掉占位符，还原时对不上就是代码被破坏 —— 这是最不能接受的失败模式。
- 整段不翻：太保守，等于没有功能。

**后果**

- 优点：技术片段**逐字**不变（有 `join === 原文` 的测试）；不需要处理占位符被模型改写的兜底逻辑。
- 缺点：句子可能被技术片段切成几段分别翻译，译文语序在极端情况下会略生硬；`functionName()` 这类写法会被当成技术片段（可接受，避免误伤代码）。

## ADR-014 展开思考时“就地注入”双语对照面板（观察 DOM）

**背景**：用户要的形态是——展开 Think 行后，**展开的内容本身**左边原文、右边译文，鼠标移到某一段时
两边一起高亮；不要回合底部的卡片。ADR-011 已经证明槽位做不到：`conversation.chat.node` 是 keyed，
注册 `assistant-step` 等于替换官方 Assistant 渲染器。

**决策**：用 `MutationObserver` 盯 shell 自己渲染的展开态思考块，拿到思考正文容器后把双语面板
**插入它的 DOM 里**，并给容器打 `data-cot-bilingual` 由 CSS 隐藏原来的纯文本渲染（原文仍完整显示在左栏）。

- 选择器只用 shell 的稳定信号：`[data-variant="think"][data-expanded]`（ReasoningRow 的 data 属性）、
  `[class*="_thinkBody"]`（CSS Module 名字保留 `thinkBody` 后缀）、`[data-chat-node-key]`、
  `[data-conversation-session]`。
- 原文优先从 **ChatNodeStore 数据层**取（`[data-chat-node-key]` + 第几个 reasoning 行 → 块的 `text`），
  这样围栏代码带反引号进入剔除器，不会被当自然语言送翻；数据层拿不到时才退回 `textContent`。
- 悬停高亮用纯 CSS：每行是一个包含左右两栏的 grid 行，`:hover` 整行变色，天然“两边一起高亮”。
- 面板是纯 DOM（不用 React），不参与 shell 的 React 树，避免互相踩。

**备选与放弃原因**

- 回合底部卡片（ADR-011）：用户明确否掉。
- `shell.overlay` 浮层贴边：不侵入 shell DOM，但要自己算位置、处理滚动/宽度，且**不是**“展开内容本身”，放弃。
- 替换 `assistant-step` 渲染器：要重写 markdown/图片/工具/折叠，升级即碎，放弃。

**后果与风险（必须记住）**

- 侵入 shell 渲染出的 DOM：DSH 升级后 `data-variant`/`_thinkBody` 一变，注入就会失效 —— 失效时**只是不显示面板**，
  不隐藏原文（隐藏标记和面板同时创建/移除），所以是安全退化。
- MutationObserver 覆盖整棵文档树（`childList/subtree/attributes/characterData`，节流 120ms）：
  流式输出期间会频繁触发，但每次只做一次 `querySelectorAll`，成本可控。
- CSS 隐藏原文渲染是“显示层替换”：只要面板移除，`data-cot-bilingual` 同时移除，原文自动恢复。
- 测试用 jsdom 覆盖了注入/回填/清理/数据层优先/流式追加（`test/client-attach.test.mjs`）。

## ADR-015 本地推理只用 headless 服务，不装 GUI 应用

**背景**：用户明确「不要用 GUI 软件」。Ollama 的 Windows 安装包会装一个托盘应用
（`ollama app.exe`）并注册开机自启；真正干活的推理服务是命令行 `ollama.exe serve`。

**决策**：

- 只用 `ollama.exe serve` 这个 headless 服务，托盘应用不启动、开机自启已移除；
- 插件在本地服务连不上时**按需拉起**一次（`spawn(bin, ['serve'], { detached, stdio: 'ignore' })`），
  等 `/api/tags` 就绪后继续；拉起后长期复用，DSH 退出不会杀掉它；
- 模型名默认 `auto`：从 `/api/tags` 里按偏好（7B Q4 → 7B → 1.8B Q8 → 1.8B Q4）挑一个已拉取的，
  用户的模型名/量化档不同也不会失效；
- `ollama.autostart` / `ollama.bin` 可配置，关掉就不动进程。

**备选与放弃原因**

- 保留托盘 GUI：用户明确否掉。
- 让用户手动 `ollama serve`：能用但每次重启电脑后插件会静默降级到免费接口，体验差。
- 注册 Windows 计划任务：可行但改系统状态；插件自启更内聚、可配置、可卸载。

**后果**

- 后台会多一个 `ollama` 进程（空闲约 30–50MB，模型 5 分钟空闲自动卸载显存）。
- 首次翻译要等拉起服务 + 加载模型：实测 1.8B 冷启动约 2–7 秒（含进程拉起轮询），热调用 67–350ms。
- 进程由插件发起，日志会记一行拉起结果（不含原文）。

> **2026-10-20 修订：具体运行时已换成 llama.cpp（ADR-017）**，因为用户要求卸载 Ollama。
> 本 ADR 的原则（只用 headless 命令行服务、不装 GUI、插件按需拉起、`model auto`）全部保留；
> Ollama 相关代码保留但默认禁用（`ollama.enabled: false`）。

## ADR-016 不把翻译模型打包进插件

**背景**：用户提出「如果不大的话可以放在插件里面」。

**结论**：**不打包**。理由是体积与运行时的双重不划算：

| 方案 | 体积 | 运行时 | 质量 | 结论 |
|---|---|---|---|---|
| Hy-MT2 1.8B Q4_K_M（当前用） | 1.1 GB | 需 llama.cpp/Ollama | 好（实测可用） | 插件装不下（npm/git 不现实） |
| Hy-MT2 7B Q4_K_M | 4.5 GB | 同上 | 更好 | 同上 |
| opus-mt-en-zh（Marian 76M）ONNX 量化 | ≈121 MB（encoder 52.9 + decoder 60.2 + tokenizer 7.5） | transformers.js（纯 JS/WASM，可无原生依赖） | 明显差于 Hy-MT2 | 勉强能塞，但要在渲染进程跑推理 + host 加静态路由 + 没 GPU 加速时每句几百 ms～数秒 |

**决策**：模型不进插件仓库；插件只负责「发现 / 拉起 / 调用」本机 headless 服务，
模型文件放在 `~/.ollama`（或将来 llama.cpp 的模型目录），用户可随时换模型。

**后果**

- 插件保持小身材（host bundle 十几 KB + client bundle 十几 KB），安装/升级/回滚都快。
- 换模型只改配置或 `ollama pull`，不需要重装插件。
- 想完全离线自带模型，需要另开一个「内置小模型」里程碑（transformers.js + 量化 ONNX），
  属于可选增强，不进主线。

---

## ADR-017 本地运行时改用 llama.cpp 的 llama-server（单文件、无安装器、无 GUI）

**背景**：用户明确「不要用 GUI 软件」，随后要求把 Ollama 卸载。Ollama 的 Windows 分发是
安装器 + 托盘应用，卸载后本地翻译就没有运行时了。

**决策**：

- 运行时换成 **llama.cpp 的 `llama-server.exe`**（官方 Windows release 压缩包，免安装：
  解压即用、不写注册表、没有托盘、没有开机自启、删目录即卸载）；
- 用 **Vulkan** 构建（35MB zip / 解压 99MB），不装 632MB 的 CUDA 运行时；10GB 级 NVIDIA 独显 上
  Vulkan 后端实测够快（见 RESEARCH §9）；
- 模型用腾讯官方 GGUF：`tencent/Hy-MT2-1.8B-GGUF` 的 `Hy-MT2-1.8B-Q4_K_M.gguf`（1080.6MB）；
- 插件通过 OpenAI 兼容接口 `POST {baseURL}/v1/chat/completions` 调用，`/health` 探活；
- 服务没起来时插件按需拉起（`-m <gguf> --host --port -c -ngl --jinja --no-webui`），
  detached、无窗口，DSH 退出不杀；
- 默认发现路径：二进制 `~/tools/llama.cpp/llama-server.exe`，模型 `~/models/*.gguf`；
  都可用 `llamacpp.bin` / `llamacpp.modelPath` 覆盖；
- Ollama provider 保留但默认禁用（`ollama.enabled: false`），老用户仍可改配置启用。

**备选与放弃原因**

- 继续用 Ollama：用户明确要求卸载。
- CUDA 构建：多 632MB 运行时下载，收益只有一点速度；Vulkan 已够（热调用 50ms/段）。
- 模型内置（transformers.js + ONNX）：ADR-016 已论证质量与体积不划算。

**后果**

- 系统里没有安装器产物、没有常驻服务、没有托盘；只有 `~/tools/llama.cpp` 与 `~/models` 两个目录。
- 首次使用要下载 ~1.1GB 模型 + 35MB 二进制（用户手动放好；插件不改网络策略）。
- 端口：llama-server 默认 9931，本项目显式指定端口；默认 28457（ADR-021），可在设置页改。
- 模型自带 chat 模板（`<｜hy_User｜>` 等），`--jinja` 直接用它，不需要自己拼提示词模板。

---

## ADR-018 设置页 + 自带兜底模型 + 自动/半自动两种翻译时机

**背景**：用户要求把插件做成可配置的：翻译总开关、自动/半自动切换、本地模型选择与更新、
速度自测、以及「用当前对话的 API 模型翻译」。并明确要求：插件要**自带**当前这个
1.8B 翻译模型，作为**不可删除的兜底模型**；其它预选模型按需下载。

**决策**

- **设置页走 `settings.section` 槽位**（list）：注册一个 id 为 `cot-translate` 的页面，
  在 DSH「设置」里多一栏。控件用原生 DOM + 插件自己的 CSS，不依赖 ui-primitives。
- **设置存在插件自己的文件**（`~/.dsh/cot-translate/settings.json`），而不是 DSH 的
  settings/schemastery：这样设置能立刻生效（改模型要重启本地服务），也不用把
  schema 依赖拉进插件（延续 ADR-012）。`COTX_HOME` 环境变量可覆盖数据目录（测试用）。
- **翻译时机**
  - 半自动（默认）：只在用户展开思考块时翻（原来的行为）；
  - 自动：思考生成完成后就翻，折叠着的也翻 —— 用数据层取原文、按面板同样的段落切分
    预热客户端缓存，展开时直接命中缓存。
- **许可证**：每个模型条目带 `license`/`copyright`/`source`（Hy-MT2 系列为 **Apache-2.0**，
  © Tencent Hunyuan），设置页模型行直接显示；插件另发 `THIRD_PARTY_LICENSES.md` 汇总
  模型与 llama.cpp（MIT）的版权/许可证。
- **模型来源**分两类：
  - `bundled`：放在插件目录 `<插件根>/models/`，**不可删除**，作为兜底；
  - `preset`：HF 官方 GGUF（1.8B Q8_0 / 7B Q4_K_M），下载到 `~/.dsh/cot-translate/models/`，
    可下载/更新/删除。
  - 换模型时停掉插件自己拉起的 llama-server，下次请求按新 `--model` 重新拉起。
- **「用当前对话的 API 模型翻译」**：host 半用 `ctx.llm.stream()`（宿主统一模型入口，
  不复制密钥、不自己发 HTTP）；provider/model 从 `sessions.get(sessionId).requestHeader()`
  的上一次请求配置里读。client 半把 `[data-conversation-session]` 里的会话 id 带进
  `/_cotx/translate` 请求。
- **更新**：对 bundled 模型也允许「更新」（重新下载覆盖），但**不允许删除** —— 保证兜底永远在。

**与 ADR-016 的关系（重要）**

ADR-016 说「不把模型打包进插件」针对的是 **npm 包体积**（1.1GB 进版本库不可接受）。
本次「插件自带」实现为：模型文件放在插件**目录**的 `models/` 下（本地部署形态），
并在 `.gitignore` 里排除，**不进入 git / npm 产物**；`npm pack` 的 `files` 也不含它。
这样既满足「自带、不可删除、离线可用」，又不污染版本库。发布到 npm 时需要通过
安装脚本/文档下载到该目录（设置页会显示「未下载」并提供下载按钮）。

**后果**

- 新增路由：`GET /_cotx/state`、`POST /_cotx/settings`、`POST /_cotx/models/download`、
  `POST /_cotx/models/delete`、`POST /_cotx/selftest`、`POST /_cotx/restart`。
- 模型下载走 HF 直链（用户在墙内时速度取决于代理），进度通过 `/_cotx/state` 轮询；
  下载先写 `.part` 再 rename，避免半截文件被当成可用模型。
- 「用对话模型翻译」会产生 API 费用，设置页里明确标注。

---

## ADR-019 磁盘译文缓存：只存译文、50MB 上限、可一键清理

**背景**：译文此前只在内存（进程重启即丢），已翻过的思考在重启后要重翻。用户要求
把译文缓存到插件自己的目录，并在设置页显示用量、提供清理按钮，上限 50MB 超限自动清旧。

**决策**

- 位置：`~/.dsh/cot-translate/cache/`，按 `sha256(target + "\0" + 原文)` 前两位分 256 个子目录，
  每键一个小 JSON 文件（**只含译文、provider、时间戳**）。
- **原文不落盘**：键是哈希，文件里没有原文 —— 思考文本可能含代码/内部路径（ADR-007 的延续）。
- 上限 **50MB**；写入后若超限，按 mtime（最近访问/写入）从旧到新淘汰，一次淘汰到上限的 90%，
  避免每条都触发抖动；命中时 mtime 超过 1 小时才 touch。
- 读取层：内存 LRU（600）→ 磁盘缓存 → provider。磁盘命中会回填内存、`provider: "cache"`。
- 设置页：显示 `已用 / 上限 · 条数`，以及「清理缓存」按钮（`POST /_cotx/cache/clear`）。
- 缓存写失败（磁盘满/权限）忽略，不影响翻译。

**为什么不用单文件 JSON 或 SQLite**

- 单文件 JSON：50MB 每次写入都要全量重写，且崩溃会整体损坏；
- SQLite：`node:sqlite` 还不是所有受支持 Node 版本都稳定，且会引入 WAL 等额外文件；
- 每键小文件 + 目录分片：写入 O(1)、崩溃只坏一条（读到时删除自愈）、统计靠启动扫描。

**后果**

- 换模型/换目标语言时缓存不主动清（目标语言是键的一部分；模型换了但译文仍可用）。
- 会话日志仍不写任何翻译内容（ADR-018 的边界不变）；缓存是插件私有数据，可随时清空。

---

## ADR-020 多语言目标语言 + 默认端口从 8080 改到 18099

**背景**：用户问「翻译模型支持多语言吗」。查模型卡：Hy-MT2 1.8B/7B/30B-A3B **支持 33 种语言**
（+ 繁体/粤语），且明确要求提示词里用**完整的语言名**（英文提示用英文全名，中文提示用中文名），
用缩写会掉质量。插件此前只映射了 5 个语言码（zh/en/ja/ko），设置页也没有目标语言选项。

同时排查中发现：**8080 端口可能被其他应用占用**，它返回 403 中文提示；llama-server 自启后连不上（或被抢答），本地翻译静默降级到 Google。
这解释了为什么用户之前会看到「本地模型不生效」。

**决策**

- 新增 `src/host/languages.ts`：按模型卡收入 33+ 种语言的 `{code, en, zh}`，`languageLabel()`
  把语言码映射成**完整英文名**再拼 system prompt；`zh`/`zh-CN`→Simplified Chinese、
  `zh-TW`→Traditional Chinese 等别名一并处理，未知码原样透传。
- 设置项 `target` 校验：只接受语言表里的码，写错回退 `zh-Hans`。
- 设置页新增「译文语言」下拉（数据由 host `/state.languages` 提供，显示中文名）。
- **默认端口改为 `127.0.0.1:18099`**（`llamacpp.baseURL`，`portOf()` 的回退值同步改）；
  8099/8080 这类端口在开发者机器上太容易被占用。
- llama-server 返回 401/403 时，错误信息里加「端口可能被其他程序占用」的提示，
  便于排障（原来只会看到 `llamacpp: HTTP 403`）。

**默认值（2026-10-20 追加；端口部分见 ADR-021）**

- 设置里的 `target` 默认是**空串**，表示「还没初始化」；客户端第一次启动时用
  **客户端语言**（DSH 的 `<html lang>`，shell 的 locale 插件会同步它）写一次，
  所以默认就是「安装插件时的客户端语言」；写完之后以用户显式选择为准。
- `<html lang>` 优先于 `navigator.language`（后者是 WebView/系统语言，可能和 UI 不一致）。
- host 端在 target 为空时用 `zh-Hans` 兜底（客户端没来/非 Web 环境），不会拼出空提示词。

**后果**

- 目标语言仍是「全局设置」（不按会话/思考块区分）；缓存键包含 target，换语言不会串译文。
- 若用户自定义了 `llamacpp.baseURL`（例如继续用 8080），冲突依旧会发生 —— 错误提示会说明原因。
- 免费 Google 兜底同样支持多语言（`tl` 参数），但默认关闭；只有显式开启「允许在线翻译」后才会在本地不可用时走在线源。

---

## ADR-021 本地服务端口可配置（默认 28457，不用常见端口）

**背景**：用户要求「端口不要用常见端口」，并且设置里要能调服务端口。此前默认 8080
被别的应用占用过（ADR-020 改到 18099），但 18099 仍可能撞上别人的服务。

**决策**

- 默认端口改为 **28457**（刻意避开 8080 / 3000 / 5000 / 8000 / 18080 这类常见值）。
- 设置新增 `localPort`：持久化到 `settings.json`，范围 1024–65535，越界/非数字回退默认。
- 设置页新增「本地服务端口」：数字输入 + 「应用」按钮，并实时显示端口状态
  （空闲 / 本地服务正在使用 / 被其他程序占用）——状态由 host `GET /_cotx/port?port=N`
  返回，先用 TCP connect 判断是否有监听，再探 `/health` 判断是不是我们自己拉起的 llama-server。
- 改端口立即生效：停掉**本插件拉起的**旧端口服务 → 重建 Translator（清空内存缓存）
  → 下次翻译按新端口重新拉起。用户手动起的服务不会被杀（只探测/复用）。
- `llamacpp.baseURL` 由 `localPort` 决定（设置优先于 patch 里的静态地址）。

**备选**

- 随机端口：每次启动随机，反而让手动排查/防火墙放行变麻烦；固定且不常见更实用。
- 动态找空闲端口：逻辑更复杂，且服务重启后端口漂移；设置页手动改 + 状态提示已够用。

**后果**

- 端口冲突时不再「静默降级」：设置页会显示「被其他程序占用」，provider 错误里也有提示。
- 若用户同时跑多个 DSH profile，需要各自设置不同端口（默认相同会撞）。

---

## ADR-022 插件 i18n：JSON 字典 + key-only 的 host 载荷 + 可选语言注册

**背景**：插件此前只有 zh/en 两种文案，硬编码在 `src/client/locales.ts`；host 半还会
返回中文展示文案（模型说明、provider 名称、自测错误），多语言无从谈起。用户要求
给插件做 i18n 支持，并由另一位 AI 负责把 UI 文案翻译成多种语言。

**决策**

- 字典改成 **`src/client/locales/<locale>.json`**（翻译人员直接改 JSON，不碰 TS）；
  `zh.json` 是权威 key 清单，`en.json` 必须与之 key 完全一致，其它语言可只翻一部分。
- **host 不再拼展示文案**：只返回 `labelKey`（provider）、`noteKey`（模型说明）、
  `errorCode`（自测失败）；英文规范名作为后备字段。客户端按当前语言渲染。
- **额外 UI 语言通过 `ctx.locale.addLanguage()` 注册**（shell 只自带 zh/en）：
  zh-Hant（fallback zh）、ja、ko、fr、de、es、ru（fallback en）；用户可在 DSH
  语言设置里选择，切换即时生效。
- **语言切换响应**：客户端订阅 `locale/change`（拿不到时退回观察 `<html lang>`）；
  设置页强制重渲染，双语面板整体重建。
- **数字/容量**用 `Intl.NumberFormat(当前语言)`；不手写 `toFixed` 拼字符串。
- 新增 `npm run i18n:status` 输出各语言完成度/缺失/未知 key；测试校验 zh/en 一致、
  其它语言无未知 key、注册表与 JSON 文件一一对应。
- 翻译指南：`docs/I18N.md`。

**后果**

- 新增文案必须同时改 `zh.json` 和 `en.json`（否则测试失败）；其它语言可渐进补齐。
- host 的 `label`/`note` 变成英文后备；直接读 `/providers` 的外部使用者拿到的是英文规范名。
- 加新语言 = 一个 JSON 文件 + `LOCALE_PACKS` 一行，不需要改组件。

---

## ADR-023 在线翻译默认关闭（隐私优先）

**背景**：v0.1.0 的默认链是 `llamacpp → google`，本地模型不可用时会把思考原文自动发给 Google。用户指出这是隐私问题：思考内容可能包含私有代码与对话细节，不应在未授权时离开本机。

**决策**：

- `CotSettings.allowOnline` 默认 `false`；`Control.buildConfig()` 在未开启时把 `google` 从 `chain` 中过滤，并强制 `google.enabled=false`。
- 设置页新增「允许在线翻译（Google）」开关，文案明确说明数据边界。
- 本地失败时 fail-open 显示原文；仍保留 30 秒负缓存，避免反复失败。
- 「使用当前对话的 API 模型翻译」保持独立开关，默认关闭。

**理由**：隐私默认值应是最保守的；需要在线兜底是少数场景，应由用户显式选择，而不是默认替用户决定。

**后果**：未配置本地模型的用户首次看到的是原文而非自动译文；要恢复旧行为需在设置页手动开启。测试新增「默认不发起任何在线请求」覆盖。

---

## ADR-024 适配 DSH 0.3.0-rc.2 + cordis 4.2.0（保持 0.2.x 向后兼容）

**背景**：桌面端升级至 DSH `0.3.0-rc.2`（`cordis 4.2.0`），引入四项与本插件直接相关的变化：

1. `dsh-app-boot` 的 `evaluatePluginCompatibility` 优先校验 `engines.dsh`，缺省时要求 `peerDependencies` 中每个 `@deepseek-ai/dsh*` 都满足运行时版本；旧清单锁定 `^0.2.0-rc.2 || ^0.2.1-rc.2` + `cordis ~4.0.4`，会被直接拒载。
2. `dsh-client-connection` 移除了 `connection.requestRejection(req)`，改为由 `dsh-host-webserver` 对 `auth: 'required'`（默认）路由统一触发 `webserver/authorize`，在进入 handler 前完成 Host/Origin 与桌面会话凭据校验。
3. `dsh-client-locale` 已原生内置 8 种语言（`en / zh / ja / es / fr / de / ru / pt`），重复 `addLanguage()` 会抛错。
4. `dsh-client-ui-chat` 为带思考签名的推理块增加了前置 `<signature>...</signature>` 剥离逻辑，并隐藏纯签名块；同时官方现已提供 `conversation.chat.reasoning.body` 槽位（`priority: 100` 默认实现）。

**决策**：

- **清单版本范围**：新增 `engines.dsh: "^0.2.0-rc.2 || ^0.2.1-rc.2 || ^0.3.0-rc.1"`，同步放宽 `peerDependencies`（`@deepseek-ai/cordis: "^4.0.4"`、`@deepseek-ai/dsh-*: "^0.2.0-rc.2 || ^0.2.1-rc.2 || ^0.3.0-rc.1"`、`react: "^18.2.0 || ^19.0.0"`）。
- **Host 路由双版本鉴权**：所有 `/_cotx/*` 路由显式声明 `auth: 'required'`（由 `0.3+` webserver 强制鉴权，`0.2.x` 忽略未知字段），同时保留 `connection?.requestRejection?.(req)` 兼容 `0.2.x`。
- **Client 语言注册防重**：先读 `ctx.locale.getLocale?.()?.locales` 跳过宿主已内置语言，仅补注册缺失语言（如 `zh-Hant`、`ko`）。
- **数据层推理文本对齐**：在 `src/client/chat.ts` 增加 `stripReasoningSignature()` 与 `visibleReasoningTexts()`，过滤空白块和纯签名块并剥离前置 `<signature>...</signature>`，避免下标偏移和将签名送去翻译。
- **暂不立即切离 ADR-014**：经实测 `0.3.0-rc.2` 仍保留 `[data-variant="think"][data-expanded]` / `[class*="_thinkBody"]` / `[data-chat-node-key]` 等全部信号；待后续系统梳理界面与体验问题时再统一评估是否迁移到 `conversation.chat.reasoning.body` 槽位。
- **macOS 路径发现补齐**：`defaultLlamaServerBin()` / `defaultOllamaBin()` 补充 `/opt/homebrew/bin/*`（Apple Silicon Homebrew 默认路径）与 `/Applications/Ollama.app/Contents/Resources/ollama`。

**后果**：同一构建产物可同时运行在 DSH `0.2.0-rc.2` / `0.2.1-rc.2` 与 `0.3.0-rc.2` 上，无需分叉分支。

---

## ADR-025 全新环境零手工配置：模型迁出 `node_modules`、`llama-server` 一键安装与启动快退诊断

**背景**：在全新环境安装 v0.2.0 发布包后，本地模型完全不生效，经全量审计定位为多处设计断层与 bug 叠加：

1. `models/` 未打进发布包，但下载默认模型仍写入 `node_modules/dsh-cot-translate/models/`（pnpm 只读存储会写失败，升级插件也会清空 1.1GB 模型）；
2. `defaultLlamaServerBin()` 用 `existsSync('llama-server')` 从未真正查找 `$PATH`，且全新环境缺少 `llama-server` 时无任何一键安装途径；
3. 设置页从未展示 `bundledReady` 或 `llama-server` 诊断，`ensureLocalServer` 以 `stdio: 'ignore'` 启动且不监听子进程提前退出，崩溃后傻等 30 秒只报模糊的“所有翻译来源都不可用”；
4. `Translator` 在拉起 `llama-server` 之前就开始计时 20s 超时（客户端同样 20s），冷启动加载模型会被提前掐断并写进 30s 负缓存；
5. `Control.update()` 漏判 `allowOnline`，已展开双语面板在修改设置或下载完模型后不重译，流式尾巴防抖计时器未重置，右栏代码未做富文本渲染，设置页存在重复「更新」按钮与己方端口标红等 UI bug。

**决策**：

- **模型持久化与校验**：所有通过设置页下载的模型（含默认兜底 `hy-mt2-1.8b-q4`）统一落盘到 `~/.dsh/cot-translate/models/`；查找依次兼容 `managedDir()` → 插件目录 `models/` → `~/models/`，并在默认模型缺失时回退至目录中其它已安装模型。下载前支持 `HF_ENDPOINT` 镜像变量，落盘前强制校验 4 字节 `GGUF` 魔数，拒绝代理 HTML 错误页。
- **零原生依赖的 `llama-server` 自动安装器**（`src/host/llama-install.ts`）：查询 `ggml-org/llama.cpp` 最近 10 个正式 Release（自动跳过无二进制资产的 tag），按当前平台/架构下载官方压缩包并调用系统 `tar`（Windows zip 兜底 PowerShell `Expand-Archive`）解压到 `~/.dsh/cot-translate/runtime/llama.cpp/`，保留伴随动态库（`.dylib`/`.so`/`.dll`）。同时修复 `$PATH` 遍历查找，并支持在设置页指定自定义路径（填目录自动补全文件名）。
- **快速失败与诊断闭环**：启动期 stderr 写入 `~/.dsh/cot-translate/llama-server.log` 并监听子进程提前退出，崩溃在百毫秒级中止轮询并暴露脱敏错误；`GET /_cotx/state` 新增 `runtime` / `setup` 诊断，`POST /_cotx/setup` 一键并行配置缺失的引擎与默认模型；`POST /_cotx/translate` 与自测返回精确 `errorCode`（`missing-runtime` / `missing-model` / `port-busy` / `runtime-error`），并支持手动点击「重试」带 `force: true` 绕过负缓存。
- **冷启动与推理超时解耦**：`TranslateProvider.prepare()` 在启动单次推理超时之前完成按需拉起与健康检查；客户端请求超时放宽至 60s。
- **前端体验补齐**：设置页顶部在缺失依赖时展示「首次使用：配置本地翻译环境」引导卡与引擎状态卡；修复重复按钮、己方端口配色、英文/外语界面下目标语言下拉本地化；双语面板修复防抖重置、右栏行内代码渲染、失败精确提示与单行重试、以及设置变更/安装完成后的实时重译。

**后果**：全新环境安装插件后，打开设置页即可一眼看清缺失项并一键完成引擎与模型安装，无需手工找包、解压或配置路径；本地故障定位从盲猜变为秒级直报。

---

## ADR-026 本地 llama-server 闲置自动卸载、即时释放与 KV Cache 瘦身

**背景**：ADR-017 将本地后端从 Ollama 切到 `llama-server` 后，失去了 Ollama 的 `keep_alive=5m` 自动卸载机制——`llama-server` 拉起后一直常驻到重启电脑，空转持续占用 1.5–4.5 GB 显存/统一内存；同时默认不传 `-np` 会分配 4 槽 KV Cache，高于插件实际 2 路并发需求。

**决策**：

- **插件侧闲置自动停止（默认 5 分钟）**：`src/host/runtime.ts` 通过活跃请求计数（`beginLocalActivity` / `endLocalActivity`）与 `unref()` 定时器追踪空闲时长；仅在无在飞请求且闲置满 `idleMinutes`（默认 5 分钟，设置页可选 `1 / 3 / 5 / 10 / 30 分钟` 或 `0` 常驻）后，向**本插件自己拉起的** PID 发送终止信号，完全释放 100% 显存与内存；不依赖较新版本才有的 `--sleep-idle-seconds` 参数，全平台全版本 `llama-server` 通用。下次未命中 50MB 磁盘缓存时按需自动唤醒。
- **场景即时释放**：用户关闭「启用翻译」、切换到「用当前对话 API 模型翻译」、点击设置页「释放内存」（`POST /_cotx/stop`），以及插件卸载 / DSH 退出（`ctx.effect` disposer → `control.dispose()`）时，立即停掉托管进程（不动用户手动拉起的外部实例）。
- **运行期 KV Cache 瘦身**：`llama-server` 启动参数显式指定 `-np 2` 与默认 `-c 2048`（每槽 1024 tokens，充分覆盖 240 字符分句翻译），减少约 50%–75% KV Cache 显存占用。

**后果**：日常不看思维链或命中磁盘缓存时，本地模型 0 内存 / 0 显存占用；冷唤醒耗时 1–2 秒（1.8B OS 页缓存命中），可按个人习惯在设置页调节超时时间或切常驻。

---

## ADR-027 体验、质量与算力效率深度打磨（同语种跳过、全链路取消、代码保护与面板交互）

**背景**：在解决基础可用性与闲置卸载后，对客户端流水线、服务端路由与 UI 交互做了系统性审计，发现 6 类影响日常体验与算力效率的深层隐患：

1. **Markdown 轻量清洗误伤代码**：`normalizeMarkdownLite()` 会把围栏代码块里的 `#` 注释、`-` 参数以及行内代码中的 `__init__` / `**kwargs` 当成 Markdown 删掉；
2. **同语种重复翻译浪费算力**：中文思考块在目标语言为简体中文时仍会唤醒本地模型重新跑一遍推理；
3. **自动模式预热并发轰炸与重复请求**：长会话开启 `auto` 时一次性并发触发全部历史思考块，且与用户展开面板重复打模型；
4. **缺少全链路请求取消**：折叠思考块、切走会话或关闭插件时，后端 `llama-server` 仍在空烧 GPU 推理已丢弃的段落；大文件模型下载一旦点错也无法中途取消；
5. **推理模型 `<think>` 泄漏**：当用户开启「用对话 API 模型翻译」或接入推理型模型时，输出前置 `<think>...</think>` 会混入译文；
6. **面板缺少常用交互**：无法切换双栏/仅译文/仅原文视图、无法一键复制译文，也不展示当前生效的翻译来源（本地引擎 / 缓存 / API）。

**决策**：

- **代码感知 Markdown 清洗**：`normalizeMarkdownLite()` 对围栏代码块直接原样返回，普通段落先拆分行内代码 `` `...` ``，只对代码外的自然语言做格式清洗。
- **保守同语种自动跳过**：`isAlreadyInTargetLanguage()` 对脚本无歧义语种（中文、日文、韩文、俄文、阿拉伯文）在去除代码/URL 后判定高占比（≥ 75% 且 ≥ 4 字），命中时直接返回 `provider: 'same-language'`、0 网络请求且不唤醒模型；拉丁字母语种间保守不猜，避免误判。
- **在飞去重与串行后台预热**：`TextTranslator` 维护 `inflight` 去重表（且首个调用者主动取消不会拖垮合并等待的其它调用者）；`auto` 模式改为并发度为 1 的串行队列（最新思考块优先），配置变更或禁用时立刻清空并中止队列。
- **端到端 `AbortSignal` 链路 + 下载取消**：双语面板销毁时中止绑定 `AbortController` → `fetch` 断开 → 服务端 `res.once('close')` 触发 `AbortController` 传至 `Translator` / provider（主动取消绝不污染 30 秒负缓存）；模型下载新增 `POST /_cotx/models/cancel` 与「取消」按钮，同时展示已下载字节数 / 总大小进度。
- **推理标签清洗**：`stripWrapping()` 在剥离前后引号前先剔除前置 `<think>...</think>`。
- **双语面板交互增强**：新增轻量顶部工具栏（`双栏 / 仅译文 / 仅原文` 切换 + `复制译文` 按钮），底部提示条实时追加当前实际翻译引擎或「本地缓存」。

**后果**：代码零失真、同语种零算力浪费、面板交互完整可控；折叠或切走页面不再空耗本地 GPU。

---

## ADR-028 本地默认模型升级至腾讯 Hy-MT3（1.8B / 7B GGUF）

**背景**：腾讯混元于 2026-11-24 正式开源最新一代 **Hy-MT3**（Apache-2.0，提供官方 `llama.cpp` GGUF：`tencent/Hy-MT3-1.8B-GGUF` 与 `tencent/Hy-MT3-7B-GGUF`，均沿用 `hunyuan-dense` 架构，现有 `llama-server` 原生支持），相对 Hy-MT2 在真实场景下错译降低 43%、漏译/多译降低 74%、指令遵循错误降低 40%。

**决策**：

- **默认目录升级为 Hy-MT3**：`hy-mt3-1.8b-q4`（1286 MB，默认兜底）、`hy-mt3-1.8b-q8`（1820 MB）、`hy-mt3-7b-q4`（4907 MB），同步更新 9 种 UI 语言文案与 `THIRD_PARTY_LICENSES.md`/文档引用。
- **对齐 Hy-MT3 官方提示词**：`translationMessages()` 按 Hy-MT3 官方模型卡与 `chat_template.jinja` 改为单条 `user` 提示词（无默认 system prompt），采样参数保持官方推荐值（`temperature: 0.7, top_p: 0.6, top_k: 20, repeat_penalty: 1.05`）。
- **无痛向后兼容**：`normalizeSettings()` 与 `findModel()` 自动把旧 `settings.json` 里的 `hy-mt2-*` id 映射为同规格 `hy-mt3-*`；`defaultModelPath()` / `pickModel()` 优先匹配 `hy-mt3`，若用户仅存有旧版 `Hy-MT2-*.gguf` 仍可平滑兜底加载而不报错。

**后果**：全新安装与老用户升级均默认获取最新一代 Hy-MT3 翻译质量，且不破坏已有旧模型文件。

---

## ADR-029 全场景显卡自适应、显存拟合降级与下载实时进度反馈

**背景**：用户需要在 macOS Apple Silicon、Windows（NVIDIA/AMD/Intel 独显或纯 CPU 虚拟机）以及 Linux（有/无 Vulkan GPU）等不同硬件上无手工配置即可优先利用 GPU，同时在小显存/驱动异常环境下保证不罢工；此外首次一键初始化与大模型下载时，顶部引导卡和模型卡片需要即时可见的进度条与速率反馈。

**决策**：

- **安装阶段按硬件自动挑包**（`src/host/llama-install.ts`）：新增 `detectVulkanSupport()`，Windows 检测 `System32\vulkan-1.dll`（有则选 Vulkan，无则选 CPU），Linux 检测 `/dev/dri` 或 `/dev/nvidia0` + `libvulkan.so.1`（有则选 `ubuntu-vulkan`，无则选 CPU），macOS 走官方 Metal 包。
- **运行阶段自适应显存拟合 + 自动回退 CPU**（`src/host/config.ts` / `src/host/providers.ts`）：`gpuLayers` 默认改为 `'auto'`（调用 `llama-server -ngl auto` 自动启用 `--fit on` 按剩余显存分配 GPU 层数）；若遇老版 `llama-server` 报错不认 `auto` 自动回退 `-ngl 99`；若 GPU 启动仍失败（OOM/驱动异常），自动降级 `-ngl 0`（纯 CPU）并记住该实例的回退状态，直至更换模型、更新引擎或重启服务后重新尝试 GPU。
- **加速设备诊断展示**（`src/host/runtime.ts` / `src/client/settings-view.ts`）：通过缓存的 `llama-server --list-devices` 解析当前实际加速后端（Metal / Vulkan / CUDA / ROCm / SYCL / CPU），在设置页引擎卡片直接展示。
- **下载进度条与速率可视化**：`DownloadState` / `RuntimeInstallState` 增加 400ms 滑动窗口实时速率 `speedBps`；前端轮询提速至 500ms，在顶部初始化引导卡、引擎卡片与每个模型卡片内均展示 8px 轨道进度条（首字节前及解压阶段用不确定态滑动动画 + 「正在连接…」），同步展示已下载/总大小、百分比、速率与「取消」按钮。

**后果**：跨平台全场景优先吃满 GPU、小显存自动混跑、故障自动保底 CPU，且一切初始化与模型下载过程一目了然。

---

## 开放问题

1. ~~**内联渲染是否可行**~~ → 已答：不可行（keyed + 替换语义），见 ADR-011；最终用 DOM 注入，见 ADR-014。
2. ~~**ChatNodeStore / turnDataSource 的公开 API 形状**~~ → 已答：`turnDataSource(turn, kind) => { getSnapshot, subscribe }`，含隐藏节点，见 RESEARCH §3.3。
3. ~~**实时形态（M1b）**~~ → 已答：展开思考时就地注入双语面板，见 ADR-014。
4. ~~**默认本地推理后端**~~ → 已答：llama.cpp 的 `llama-server`（单文件、无 GUI），插件按需拉起，见 ADR-015 / ADR-017。
5. ~~**模型是否打包进插件**~~ → 已答：不打包，见 ADR-016。
6. **是否支持远程 provider 作为中间档**：例如本机局域网内的聚合 API 网关里挑便宜模型，作为本地不可用时的第二档（`openai` 兼容适配器）。
7. **许可证**：暂定 MIT（与参考项目一致），发布前确认。
