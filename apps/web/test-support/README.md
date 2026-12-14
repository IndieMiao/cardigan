# Workbench 布局回归

macOS 上 `<本机 Chromium>` 用 Playwright 自带浏览器（chrome-headless-shell、Chrome for Testing 或 Chromium），不用系统 Google Chrome：它每次启动都会把整个 App 复制到临时目录，被强制结束时副本留下（C-933）。`chromium.mjs` 和直接用 Playwright 的旧脚本在 macOS 上找到 `PLAYWRIGHT_BROWSERS_PATH` 或 `~/Library/Caches/ms-playwright` 里的自带浏览器时就用它，`CHROMIUM_PATH` 指向系统 Chrome 也会改用它；没有自带浏览器才用系统 Chrome。

C-1017 执行页机器状态与卡片页同一汇总写法：`CHROMIUM_PATH=<本机 Chromium> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf TZ=UTC LANG=C.UTF-8 node apps/web/test-support/c1017-capture.mjs <新输出目录>`（仓库根目录运行）。合成夹具 `c1017-fixture.tsx`：所有者截图同样的 4 台 Agent 机器（cardigan-ci 7/8、local 4/4、mac-mini 6/6、steamdeck 1/1）、2 个 CI 目标、7 张卡和 C-314 的 8 个 Assignment，固定时钟，无业务服务和生产数据。先用 `C1017_BASELINE_REF`（默认与 origin/main 的分叉点）的改动文件截改前，再截工作区；1440/390 亮暗：卡片列表与执行视图的顶栏（浮层关闭、键盘聚焦打开）。输出卡片页 | 执行页、执行页改前 | 改后的并排图和 `c1017-measurements.json`（汇总文字、尺寸字号、浮层文字、诊断状态、横向溢出），断言改后两页汇总与浮层一致、诊断状态和标题不变、卡片页逐像素不变、无横向溢出。

C-917 同卡多条待拍板与“可能过时”：`CHROMIUM_PATH=<本机 Chromium> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf TZ=UTC LANG=C.UTF-8 node apps/web/test-support/c917-capture.mjs <新输出目录>`（仓库根目录运行）。合成夹具 `c917-fixture.tsx`：卡 C-515 上两条待所有者拍板 Q-834（王熙凤，设计验收）和 Q-835（林黛玉，锁定界面和玩家规则），固定时钟 2026-12-08，无业务服务和生产数据；`?answer=fail` 按“已处理”拒绝，`?done=Q-834` 从答复后开始。先用 `C917_BASELINE_REF` 的 `src/` 截改前，再截工作区；1440/390 亮暗：卡片列表、Needs You 待拍板（折叠、展开 Q-834）、C-515 的“下一步”；改后另有重复提交被拒、在面板里用“其他”答完 Q-834 后 Q-835 接着出现并标“可能过时”、Needs You 中被标记的 Q-835，以及 `?extra` 加入答复后才发起的 Q-836 时由它打头、Q-835 列在下面并带标记（C-920）。输出改前 | 改后、卡片列表 | 改动页的并排图和 `c917-measurements.json`（状态标签、同卡列表行的字号行高与对齐、横向溢出），断言无横向溢出。

C-900 拍板和待办的补充文字与附件：`CHROMIUM_PATH=<本机 Chromium> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf TZ=UTC LANG=C.UTF-8 node apps/web/test-support/c900-capture.mjs <新输出目录>`（仓库根目录运行）。合成夹具 `c900-fixture.tsx`：拍板 Q-71（C-48）、带 2 个快捷选项的待办 H-61（C-50）和不带快捷选项的 H-62（C-49），固定时钟 2026-12-05，无业务服务和生产数据；`?answer=pending|fail` 控制提交结果，`?upload=pending|fail` 控制上传。先用 `C900_BASELINE_REF` 的 `src/` 截改前，再截工作区；1440/390 亮暗：卡片列表、Needs You 三行展开、三张卡的“下一步”；改后另有填写并上传、上传中禁用、提交被拒（条目内显示、保留内容）、上传失败、提交成功。输出改前 | 改后、卡片列表 | 改动页的并排图和 `c900-measurements.json`（控件尺寸、字号行高、上传入口与输入框的对齐和间距、横向溢出），断言无横向溢出。

C-831 执行视图详情抽屉点外面关闭：`CHROMIUM_PATH=<本机 Chromium> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf TZ=UTC LANG=C.UTF-8 C831_BASELINE_REF=<基线提交> node apps/web/test-support/c831-capture.mjs <新输出目录>`（仓库根目录运行）。沿用 C-704 合成夹具（C-314 的 8 个 Assignment / 4 个 Run）和 page-skeleton 7 张卡，固定时钟，无业务服务和生产数据；改前加载基线的 `Drawer.tsx`、`ExecutionPage.tsx` 与内联后的旧版旧式样式表。1440/390 亮暗用真实鼠标（CDP）点击：打开第 1 行、抽屉开着时点第 2 行、再点第 2 行、点表头、点列表下方空白、Esc、关闭按钮，每步记录抽屉是否打开、标题、遮罩类名、焦点和横向溢出；390 抽屉占满视口，只核对打开、Esc 和关闭按钮。另截卡片页列表与卡片预览抽屉，并核对抽屉开着时点另一张卡只关闭。输出改前改后抽屉关闭/打开截图的差异像素、改前 | 改后“点第 2 行”并排图、执行详情与卡片预览抽屉同宽同主题并排图和 `report.json`，并断言改后点行只关闭、再点才打开该行。

C-824 顶栏容量浮层改为紧凑表格：`CHROMIUM_PATH=<本机 Chromium> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf TZ=UTC LANG=C.UTF-8 node apps/web/test-support/c824-capture.mjs <新输出目录>`（仓库根目录运行）。合成夹具 `c824-fixture.tsx` 与所有者截图同样的数据：3 台 Agent 机器（共 10 个资源名额）、2 个 CI 目标、7 张卡，固定时钟 2026-01-01，无业务服务和生产数据。先用 `C824_BASELINE_REF`（默认 fc185cce）的 `src/` 截改前，再截工作区；1440/390 亮暗：卡片列表（浮层关闭，逐像素比较改前改后）、键盘聚焦打开的浮层、改前 | 改后并排图；改后另有鼠标悬停打开、移入浮层点“口径说明”跳到帮助页，以及帮助页截图。`c824-measurements.json` 记录浮层位置尺寸、滚动尺寸、字号行高、行高、颜色与对比度，并断言改后桌面浮层不滚动、不出视口、无横向溢出、无口径长段落、表头一行、对比度 ≥4.5。

C-713 发版说明页：`CHROMIUM_PATH=<本机 Chromium> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf TZ=UTC LANG=C.UTF-8 pnpm --filter @cardigan/web exec node test-support/c713-capture.mjs <新输出目录>`。合成夹具 `c713-fixture.tsx`：4 个已发布版本（1 个未写说明、1 个长正文）、7 张卡，固定时钟 2026-01-01，无业务服务和生产数据；`?mode=empty` 无发布，`?mode=fail` 每次保存都被拒。1440/390 亮暗：列表、同宽同主题卡片列表及并排图、空状态、填写、保存后、保存失败、放弃确认；剪贴板读回核对纯文本。`c713-measurements.json` 记录标题、表头、单元格、按钮、对话框尺寸和横向溢出，并断言倒序、“未填写”、空状态文案、标题与卡片页同位同字号、行内按钮 28px、对话框按钮 32px、失败保留草稿。

C-909 看板需求卡到子卡的连线：`CHROMIUM_PATH=<本机 Chromium> FONTCONFIG_FILE=apps/web/test-support/page-skeleton-fonts.conf TZ=UTC LANG=C.UTF-8 node apps/web/test-support/c909-capture.mjs <新输出目录>`（仓库根目录运行）。合成夹具 `c909-fixture.tsx`：7 张普通卡、需求卡 C-8（子卡 C-12 已完成、C-13 进行中、C-14 待开始、C-15 审核中，依赖 C-12→C-13→C-14、C-13→C-15）和无子卡的 C-9，固定时钟，无业务服务和生产数据。先用 `C909_BASELINE_REF` 的 `src/` 截改前，再截工作区；减少动态效果（无光点，截图可复现），1440/390 亮暗：普通看板、悬停 C-8、按 C-8 筛选；改后另有筛选时悬停 C-13、1440 折叠和展开 C-13 所在列、视口缩到 1180、390 横向平移一列。`c909-measurements.json` 记录每条线的两端坐标及各自落在哪张卡或哪个折叠条、描边、虚线、箭头、光晕，并断言无横向溢出、普通看板像素不变、改前无父子线、改后每条线两端都落在可见卡片或折叠条上、父子线为虚线且无箭头光晕光点、依赖线保持实线带箭头；按设计验收 V-3705 另断言任意两条父子线贴合（相距 2px 内）不超过 10%、终点不重合（同一折叠条除外）、不压折叠条的图标和列名、筛选看板上不穿过其它卡片（测量字段 `crosses`、`crossesLabels`、`overlaps`）。输出改前 | 改后与卡片页 | 筛选看板的同宽同主题并排图。

C-668 看板依赖连线改为贝塞尔曲线：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c668-capture.mjs <新输出目录>`（仓库根目录运行）。沿用 C-659 合成夹具 `c659-fixture.tsx`（16 张卡、7 条依赖，C-23 连到同列、相邻列和隔两列的卡，C-99 被筛掉），无业务服务和生产数据。1440/390 亮暗：默认、悬停 C-23；1440 另有键盘聚焦、列内滚动、横向平移、折叠列、离开。断言每条线是一段三次贝塞尔、两端落在两张卡相对的侧边（同列同侧）、箭头距边缘 6px、本卡同侧多条线起点错开且以中点居中、每条线落在列间距内的最长连续长度 ≤80px、任意两条线相距 6px 以内的最长连续长度 ≤40px、线 1px 取 `--ui-border-hover`、连线层在看板之后、不接收指针、按主题混合（亮 darken / 暗 lighten）、无横向溢出；折叠列时截取被曲线经过的 C-41 标题行，有线与隐藏连线层各一张，断言文字像素一个不变；记录每条线经过的其它卡片和标题文字行。改前用 `--before` 在基线源码上只截默认与悬停；改后加 `--compare <改前目录>` 统计默认截图差异像素（须为 0）并输出改前悬停 | 改后悬停的并排图。

C-673 依赖连线流动光点：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c673-capture.mjs <新输出目录>`（仓库根目录运行）。沿用 C-659 合成夹具，无业务服务和生产数据。1440/390 亮暗：默认、悬停 C-23（光点冻结在每条线起点后半个间距，截图可复现）；1440 另有 4 帧实时截图（2×，间隔 200ms）及其并排图、光点落在被经过的标题行上（有/无连线层对比，文字像素不变）、键盘聚焦、离开、减少动态效果。断言光点从前置卡向箭头（后续卡）移动、各线同速、每条 1–3 个且等距、颜色介于线与文字之间、离开或失焦后不再请求动画帧、减少动态效果时无光点无动画帧。随后以浏览器默认合成、`?dense` 夹具（C-23 有 10 条线）键盘聚焦 C-23，在看板横向平移且各列滚动 4 秒时记录帧间隔和 Performance 指标，分有光点与减少动态效果两组。改前用 `--before` 在基线源码上只截默认与悬停；改后加 `--compare <改前目录>` 统计默认截图差异像素（须为 0）并输出改前悬停 | 改后悬停的并排图。

C-689 依赖连线与光点按参考图加强：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c689-capture.mjs <新输出目录>`（仓库根目录运行）。在 C-673 脚本基础上：沿用 C-659 合成夹具和同一组截图、帧与性能测量；断言线、箭头、线下光晕、光点和三圈光晕分别取 `--ui-dependency-line` / `-dot` / `-glow`，三色均为青色系，光点在卡片底色上的对比度高于线、线不低于 3:1，光晕圈与光点同一虚线相位一起移动；只有线经过标题时文字像素不变（光点经过时只记录）；减少动态效果时保留静态线、线下光晕和箭头，无光点和光晕圈。`--reference <参考图>`（C-673 的 attachment-9282）另输出参考图 | 改后悬停的并排图（1440 暗/亮、390 暗）和放大对照。`--before`、`--compare` 同 C-673。

C-938 问题清单每题“按推荐 / 自己填写”：`node apps/web/test-support/c938-capture.mjs <新输出目录>`（仓库根目录运行，可设 `CHROMIUM_PATH`）。设 `C938_BASELINE_REF=<基线提交>` 加载该提交的 `StoryDiscussion.tsx` 与 `ChecklistLayout` 作改前对照，只截打开与输入两步。沿用 C-715 合成夹具 `c715-fixture.tsx`：1 张需求卡、4 题问题清单（第 1 题已答），`?fail=1` 时首次提交按断线失败，固定时钟，无业务服务和生产数据。1440/390 亮暗下用真实鼠标和键盘：打开（全部按推荐）、第 2 题选“自己填写”并输入、第 4 题选“自己填写”留空点“提交”被拦下、第 4 题改回按推荐后提交失败（保留选择和输入）、重试成功后按服务端结果显示；另截同宽同主题的卡片列表与并排图，`measurements.json` 记录单选行与输入框位置、字号行高、焦点、写入内容和横向溢出。只记录不断言。

C-581 时间线问答回答时的滚动位置：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c581-capture.mjs <新输出目录>`（仓库根目录运行）。设 `C581_BASELINE_REF=<基线提交>` 加载该提交的 `CardDetailPage.tsx` 作改前对照。合成夹具 `c581-fixture.tsx`：1 张需求卡、6 题问题清单、9 条时间线，链接锚点指向较早的评论 `entry-C-1#8`，读取延迟 120ms，`window.__c581.arrive()` 模拟实时推送的新动态；固定时钟 2026-01-01，无业务服务和生产数据。1440/390 亮暗下用真实鼠标、滚轮和键盘：按锚点打开、滚到第 4 题、输入、输入中实时刷新、继续输入、点“回答”、点“整组按默认”、再次刷新，然后链接跳到第 9 条、浏览器后退回第 8 条（中间不交互）、再刷新，每步截图并记录 `scrollY`、第 4 题与锚点条目位置、焦点、输入值和横向溢出到 `measurements.json`（`jumps` 为相邻步骤的滚动差，脚本自己为点“整组按默认”所滚的距离不计；`navigation` 记录跳转后第 9 条、后退后第 8 条是否在视口及后退后刷新的滚动差）；另截同宽同主题的卡片列表。只记录不断言。

C-516 设置页“模型”写入与检查、员工启动配置：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c516-capture.mjs <新输出目录>`（仓库根目录运行）。设 `C516_BASELINE_REF=<基线提交>` 加载该提交的设置页组件、api 与测试夹具，只截改前已有的卡片列表、角色面板与编辑、员工列表与员工抽屉、模型列表与详情；再设 `C516_BEFORE=<改前目录>` 运行改后，统计同名截图差异像素。合成数据为 `src/testing/launch-settings-fixture.ts`（4 个启动配置、3 个 provider、2 个模型别名、5 个引用、4 个虚构键名，没有密钥值）、`c516-fixture.tsx` 的 3 名员工与模拟写入/检查接口（页面内计算，不连主机、不调用模型服务）和 `settings-panels-data.ts`，固定时钟 2026-01-01，非生产规模。覆盖 1440/390 亮暗：编辑原位字段错误、差异确认、保存后列表、快照过期、放弃询问、被引用不能删除、删除差异、服务端拒绝名称、Provider 与模型别名、检查进行中与结果、员工启动配置选项、角色被挡时仍可改启动配置、保存提示；输出与角色面板、角色编辑、卡片列表同宽同主题的并排图与 `measurements.json`，断言无横向溢出、检查结果不写“推理通过”。

C-534（续 C-517）Markdown 表格：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c534-capture.mjs <新输出目录>`（仓库根目录运行）。合成夹具 `c534-fixture.tsx`：1 张卡，目标和第一条评论都是同一段正文，含 3 个 Markdown 表格，另有一条验收标准是 2 列表格（用户 C-517 截图同款 4 列表、`:---`/`:---:`/`---:` 对齐表含编号/代码/链接/原始 HTML、10 列宽表）；`?help` 用 HelpMarkdown 渲染同一正文。固定时钟 2026-01-01，无业务服务和生产数据。覆盖 1440/390 亮暗：卡片页、详情抽屉的目标与时间线、帮助正文和同宽同主题的卡片列表，目标与评论各展开全文，另把 10 列表滚到末尾截一张；输出截图与 `measurements.json`（表头/首行单元格字号、行高、对齐、边框，滚动容器 clientWidth/scrollWidth，页面与抽屉横向溢出，带编号标签那一行各单元格首行文字的顶边 `rowLineTops`、标签高度，宽表滚到末尾时末列右缘与滚动容器右缘）。脚本只记录不断言，改前改后用同一脚本。

C-518 设置页“模型”：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c518-capture.mjs <新输出目录>`（仓库根目录运行）。设 `C518_BASELINE_REF=<基线提交>` 加载该提交的设置页、角色面板、api 与测试夹具，只截改前的角色面板与卡片列表；再设 `C518_BEFORE=<改前目录>` 运行改后，统计同名截图差异像素。合成数据为 `src/testing/launch-settings-fixture.ts`（4 个启动配置、3 个 provider、3 个角色引用和 2 个员工引用，只有虚构键名，没有密钥值）与 `settings-panels-data.ts`，固定时钟 2026-01-01，非生产规模，不连接业务服务。覆盖 1440/390 亮暗：模型列表、键盘打开详情（含使用者表）、未通过检查与未设置密钥、角色引用跳转到角色详情（关闭后去掉链接参数）、无数据、读取失败、加载中，并输出与角色面板和卡片列表同宽同主题的并排图与 `measurements.json`；断言无横向溢出、详情无写入控件、Esc 后焦点回到行按钮。

C-463 卡片详情抽屉宽度与加载占位：`CHROMIUM_PATH=<本机 Chromium> pnpm exec node apps/web/test-support/c463-drawer-width.mjs <新输出目录>`（仓库根目录运行）。固定内存夹具 3 张合成卡片，详情请求挂起到脚本放行，从卡片列表真实点击打开抽屉（不存在的 C-404 走同一抽屉路由）；点击前在页面内安装 MutationObserver（抽屉插入后、首次绘制前）和逐帧 requestAnimationFrame 采样，记录每一帧抽屉宽度、加载占位和内容状态。1440/390、亮暗下覆盖首次、重复、换卡和空内容，断言插入与首个绘制帧即有占位、所有帧宽度等于 min(760px, 视口)、占位与内容不同时出现、最终为内容或“找不到卡片”，且无横向溢出。输出加载中/加载后/空内容/卡片页截图和 `measurements.json`。设 `C463_BASELINE_REF=<基线提交>` 加载该提交的样式与详情/列表页组件，只采样截图不断言，用作改前对照。只启动本地 Vite，不连接业务服务。

C-426 / Q-849 正文弱化回归：`CHROMIUM_PATH=<本机 Chromium> pnpm --filter @cardigan/web exec node test-support/prose-layout.mjs <新输出目录>`。使用真实 App、Timeline、统一主题和固定内存夹具（1 张卡、7 条评论/指令、2 个工作项，固定时钟 2026-01-01，无随机种子，非生产规模），核对 390/768/1440、亮暗、抽屉/完整页/非详情上下文共 18 组。断言实际段落的颜色、字号、行高与 AA 对比度，覆盖长评论/指令、159/160 个 Unicode 字符、空白和结构化内容；输出 12 张当前截图及绑定 HEAD/工作区状态的 measurements.json。只启动本地 Vite，不连接业务服务。此脚本不替代五标签布局、键盘交互及 axe 的正式界面验收。

C-409 侧栏构建版本：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/build-version-screenshots.mjs <输出目录>`。使用既有 App 的固定内存夹具（1 项目、1 张卡、2 件待处理，无随机种子，非生产规模），版本为明确固定的演示 SHA 与构建时间，不代表截图环境实际部署。覆盖 1440×900、390×844 亮暗主题，输出桌面侧栏、手机导航展开/收起及完整 SHA 提示共 10 张截图与 `measurements.json`；实际检查本地时区显示、悬停、剪贴板完整内容、44px 触控命中区和页面无横向溢出。不连接业务服务或生产数据。

C-314 审核修正后，执行页脚本增加未分组卡片列表、长中文/连续英文/短标题夹具及标题首行与优先级图标对齐检查，当前版本共 44 场景。用同一命令加 `CARD_LIST_BASELINE_REF=<历史基线SHA>` 可加载该版本的卡片列表组件与样式，只取 1440/390 亮暗四张未分组对照及测量；此模式保留历史目标尺寸，不按本版 44px 要求判历史基线通过。

C-314 执行页分组与泳道：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/execution-display-screenshots.mjs <输出目录>`。加载真实 App 和固定的 8 个 Assignment / 4 个 Run / 4 张卡片合成夹具，无随机种子、无生产数据。核对 1440×900 / 390×844 亮暗主题的执行表格、紧凑筛选、员工分组、折叠、卡片、状态排序、详情抽屉，以及卡片列表的分组菜单、分组、折叠，共 40 张截图及 `measurements.json`；检查页面不溢出、宽屏泳道内部滚动、窄屏纵向堆叠、执行页、卡片列表和分组菜单控件目标至少 44×44、正文与次要文字的主题颜色对比度至少 4.5:1。宽屏下拉框、条件标签与计数同一行；窄屏卡片列表折叠按钮无需横向滚动即可操作；容量入口两种主题下均无边框和底色。实际使用键盘与触控切换，Esc 后焦点回原按钮。组件测试补筛选、空结果、同名员工隔离和本地偏好恢复。只启动本地 Vite，不连接业务服务。

C-316 容量与合并点击盒：`node apps/web/test-support/merge-capacity-targets.mjs <输出目录>`，可设 `CHROMIUM_PATH` 与 `TARGETS_BASELINE_REF`（默认首轮交付）。使用既有内存合成 App 夹具，对比基线／当前 CSS，核对 1440×900、390×844 亮暗主题的容量入口、容量设置输入／保存、卡片合并处理折叠及操作按钮实际至少 44×44px，检查焦点、键盘折叠、容量弹层、合并通过／排队／运行时禁用状态和无横向溢出。输出 40 张截图与盒模型记录；不连接业务服务、不保存设置、不执行候选检查，不代表真实 CI 资源测量。

C-271 合并确认收尾：`node apps/web/test-support/pre-merge-screenshots.mjs <输出目录>`（可设 `CHROMIUM_PATH`，先构建领域包）。`PRE_MERGE_BASELINE_REF` 默认 `17e01446c0f4d08b622d51d1be6e7b20c884e1c3`；同一份非生产规模合成数据加载改前／改后组件，覆盖 Needs You、卡片详情，1440×900／390×844，亮／暗，无记录／排队／运行／通过，共 64 个布局组合。输出 40 张页面、弹窗和超限提示截图及 `measurements.json`，记录按钮、按钮行、缺项列表盒模型和页面宽度；核对单行按钮高度、状态一致性、遮罩、焦点双向圈定、Esc 返回触发按钮及 500／501 个表情码点输入。不连接业务服务或生产库，结束关闭浏览器和本地 Vite。

C-261 列表到底提示：`node apps/web/test-support/pagination-end-screenshots.mjs <输出目录>`（仓库根目录运行，可设 `CHROMIUM_PATH`）。`PAGINATION_BASELINE_REF` 默认本卡起点 `7495a4d7fe274d69f314c43b5d820852456cac00`。同一演示数据加载基线／当前真实组件和样式，输出项目动态、拍板记录的最后一页与空列表，在 1440／390、亮／暗主题下的改前改后共 32 张截图和 `measurements.json`。检查到底文案、分页按钮隐藏、空状态、返回最新和无横向溢出；不连接业务服务。

C-206 / C-254 帮助页截图：`pnpm --filter @cardigan/web exec node test-support/help-screenshots.mjs <输出目录>`（可设 `CHROMIUM_PATH`）。仅启动本地 Vite 并加载现有 App 测试夹具，核对 1440、1920、2560、390px 亮暗主题、帮助目录切换、窄屏抽屉入口和页面无水平溢出。正文段落、列表、标题不超过既有 680px 阅读上限，页面仍撑满，表格和代码使用正文列可用宽度，超长代码可以滚到末尾；列表、引用和代码由真实 HelpMarkdown 渲染额外夹具，不改帮助文档。输出编号、状态、导航文档、正文夹具及抽屉共 34 张截图和 `measurements.json`。不启动业务服务，不访问生产 Workbench。文档维护约定见开发方案 §8.1 的 C-206 段落。

C-203 加载测量：`node apps/web/test-support/load-performance.mjs --local --json /tmp/load.json`（从仓库根目录运行，先 `pnpm exec tsc -b apps/server`、`pnpm --filter @cardigan/web build`）。独立临时 SQLite、210 张卡、577 个 Assignment、4200 条事件/时间线；不启动 Dispatcher，不读取正式数据库。复用本地 Chromium，无新增依赖。详细口径、远程一条命令、冷暖缓存和修前修后数据见 [加载测量记录](../../../docs/research/workbench-load-c203.md)。

C-133 拍板影响范围人工截图：运行 `pnpm --filter @cardigan/web dev --host localhost`，打开 Vite 地址下的 `/test-support/decision-impact.html`。这是本地夹具，不连接业务服务或正式数据库，也不进入产品构建。分别在 1440px、390px 下模拟 `prefers-color-scheme: light/dark`，截取 Needs You 和点击 C-1 后的卡片详情（含合并处理、侧栏拍板和请求／解决时间线）。Q-1 和失败合并确认 Q-2 显示 C-2、C-3、C-4 的链接、缩略标题与状态；Q-3 为空列表、Q-4 仅含所属卡片，均不显示影响行。检查无水平溢出、状态文字不截断、长标题悬停可读，点击 C-2 可打开详情，影响行仍只排除拍板所属的 C-1。

`pnpm --filter @cardigan/web test:layout` 在真实 Chromium 中加载 App、字体和 CSS，使用非空测试夹具；不启动业务服务、Dispatcher，也不连接正式数据库。它与 jsdom 组件测试互补，不加入默认的无浏览器测试流程。

前置条件：已有 Node 24、workspace 依赖和本地 Chromium。默认执行 PATH 中的 `chromium`；使用其他安装位置时设置 `CHROMIUM_PATH` 为浏览器可执行文件路径。测试通过 Chromium 自带的 DevTools pipe 控制浏览器，不需要 Playwright 或新增 npm 依赖。浏览器使用临时 profile，以无沙箱模式运行本地测试代码，结束后关闭浏览器并删除 profile。

可选参数：

- `LAYOUT_BASELINE_REF`：桌面布局比较所用 Git ref，默认 `origin/main`；两套 CSS 作用于同一份 DOM，逐元素比较位置、尺寸和关键样式。验证指定交付时设为其对应的基线提交。
- `LAYOUT_CASES`：按逗号分隔选择页面，例如 `board` 仅检查看板的 5 种宽度与亮暗主题；省略时仍运行全部页面。
- `LAYOUT_SCREENSHOTS`：截图输出目录。设置后输出七页在 390px 下的亮、暗完整截图，以及执行视图在 1440px 下的亮、暗截图；未设置时只运行断言。

覆盖 390、760、768、1280、1440px 与亮暗主题的 70 个场景：

- 六个非看板页的公共导航及主内容宽度，另核对看板周边布局不变（C-210 的列和卡片规则按当前设计比较）。
- 详情共 25 条时间线、初始加载 20 条：控制栏不越界、不重叠；真实点击分页按钮后显示 25 条，页面仍不溢出。
- 执行表格、快照最近交付表格可在自身区域横向滚动到末尾，不撑宽页面。
- 执行视图所有列头的实际文字（含排序按钮）都在同一行，且不溢出各自单元格；覆盖全部宽度及亮暗主题。
- 执行视图“运行状态”列的状态文字（夹具覆盖全部运行状态和 Assignment 状态，使用“全部”视图）都在同一行，且不越出所属单元格（不侵入相邻 Harness 列）；夹具使用三位编号和完整的模型、effort、上下文用量；覆盖全部宽度及亮暗主题。
- 所有页面、所有宽度下，导航里带计数的链接，计数与文字之间至少有 8px 间距。
- 768px 及以上的导航和所有元素几何、关键样式与基线一致；执行视图仅允许 C-122 的列头不换行和 C-159 的状态文字不换行（含状态值列最小宽度）调整，所有页面允许 C-159 的导航计数间距，比较时给基线加上同样的规则。390px 看板布局比较同样允许导航计数间距；C-210 的列宽、滚动条和卡片排版在各宽度使用当前规则，真实改前改后由专项脚本核对。

失败退出码非零。`responsive-fixture.tsx` 只由该测试入口加载，不进入产品构建。

C-161 新建员工单独截图：`pnpm --filter @cardigan/web exec node test-support/employee-screenshots.mjs <输出目录>`。同样通过 `CHROMIUM_PATH` 指定浏览器；`EMPLOYEE_BASELINE_REF` 默认 `origin/main`，应指定实现起点提交以复现改前截图。仅加载设置页夹具与实际人物库，在 1440px、390px 及亮暗主题下输出改前新建角色、改后人物选择、自定义头像表单共 12 张图，并检查页面无水平溢出。不启动业务服务、不写正式员工。

C-158 并发面板单独核对：`CAPACITY_SCREENSHOTS=/tmp/cardigan-capacity CAPACITY_BASELINE_REF=<修改前提交> node apps/web/test-support/execution-capacity-screenshots.mjs`（从仓库根目录运行，可设 `CHROMIUM_PATH`）。使用本地夹具的同一执行视图，修改前加载指定提交的面板组件并展示 `local · Agent`，修改后按 Q-266 同样展示 `local · Agent`，并展示超限提示；输出 1440px、390px 亮暗截图，并检查封顶、保存按钮禁用和页面不溢出。截图是测试数据，显示名回退的真实读取另由 HTTP 测试覆盖。

C-205 拍板区块与卡片详情：`node apps/web/test-support/compact-merge-screenshots.mjs /tmp/cardigan-compact`（仓库根目录运行，可设 `CHROMIUM_PATH`）。`COMPACT_BASELINE_REF` 默认本卡起点 `69f4e14b20f453ff4ccea5d2dfe7a322154bdb8d`；改前加载该提交的 React 组件和 CSS，改后加载当前源码，两者使用同一份本地数据与产品字体，不连接业务服务。Q-337 文案来自 C-205 的历史摘录，检查名称、耗时及其他状态使用示意数据。覆盖 1440 亮／暗、390 亮，共 48 个页面组合，检查无横向溢出及单一状态条；另验证键盘展开／收起、导航自动展开，以及从已滚动页面进入详情和显式锚点定位。输出 29 张截图（含 4 张窄屏首屏对比图和 2 张定位图）与 `measurements.json`，记录区块高度、主操作相对视口位置及 3 组实际路由定位结果。完整截图超过一屏不表示按钮不可见，测量也不代表所有真实记录的固定节省幅度。

C-210 产品看板对照：设置 `C210_PRODUCT=1`、`C210_PLAYWRIGHT_MODULE`、`CHROMIUM_PATH`、`C210_SCREENSHOTS`，执行 `C210_HEADED=1 xvfb-run -a node apps/web/test-support/c210-capture.mjs`。自启本地 Vite，以同一内存夹具加载基线／当前真实组件和样式，核对 Chromium、Firefox 的 1440/390 亮暗共 16 个场景；含 48px 下一列露出、单行常规标题、文本 AA、时间附件同行、键盘滚动和全文提示。基线和证据口径见 [设计说明 §8](../../../docs/design/c210-board-readability.md#8-产品实现与验证w-640)。

C-242 页面撑满：`node apps/web/test-support/full-width-screenshots.mjs /tmp/cardigan-full-width`（仓库根目录运行，可设 `CHROMIUM_PATH`）。`FULL_WIDTH_BASELINE_REF` 默认 `origin/main`；同一份 DOM 先套基线 CSS 截“改前”，再套当前 CSS 截“改后”。夹具参数 `wideBoard` 让看板有 4 列非空（宽于 1920、窄于 2560），`pendingCards` 让卡片列表一直加载以显示“正在加载卡片…”，`feedbackStack` 用真实 `RequestFeedback` 叠一条超长错误和一条带重试按钮的错误。覆盖看板、卡片详情、Needs You、执行视图、加载提示和提示堆叠，在 1440、1920、2560、390 宽度及亮暗主题下输出 96 张截图和 `measurements.json`；断言改后无横向溢出、桌面宽度页面右缘到达内边距、2560 下 4 列看板无需横向滚动，提示区滚到底时区域和末个按钮都在视口底部 16px 以内。不连接业务服务。

C-207 执行视图布局：`node apps/web/test-support/execution-layout-screenshots.mjs /tmp/cardigan-execution`（仓库根目录运行，可设 `CHROMIUM_PATH`）。`EXECUTION_BASELINE_REF` 默认本卡起点 `077f5ccf13787b6c117f3d7215a77c5890135ab1`，改前加载该提交的执行视图、并发面板、Foundation 和 CSS，改后加载当前源码，两者使用同一份演示数据（`execution-layout-fixture.tsx`，9 个 Assignment、上下文正常／提醒／换会话／未上报），不连接业务服务。覆盖 1440×900 与 390×844 的亮暗主题，断言无横向溢出、改后 1440 每行 ≤72px 且首屏至少 7 行完整可见、并发区位于列表之后、390 只渲染卡片；另截取展开并发区的超限校验和详情抽屉，输出首屏、整页截图和 `measurements.json`。`responsive-layout.mjs` 中执行视图不再与基线 CSS 做几何比较，760px 及以下检查卡片而非表格。

C-256 看板卡片尺寸：设置 `C256_PLAYWRIGHT_MODULE`（另行安装的 Playwright 入口）、`C256_SCREENSHOTS`，Chromium 可设 `CHROMIUM_PATH`，执行 `node apps/web/test-support/c256-capture.mjs`。`C256_BASELINE_REF` 默认 `origin/main`，同一份 C-210 本地夹具先套基线 CSS 截改前、再套当前 CSS 截改后；`C256_ENGINES` 默认 `chromium,firefox`。覆盖 1440、1920、2560、390 与亮暗，断言宽屏卡片外框 326px、内容区 300px、列宽等于卡片加滚动条槽位加 8px、列间距 16px，卡片无溢出、标题不截断、每列首屏 10 张、页面无横向溢出；输出截图与 `measurements.json`。不连接业务服务。

C-259 看板平移与隐藏纵向滚动条：设置 `C259_PLAYWRIGHT_MODULE`、`C259_SCREENSHOTS`，Chromium 可设 `CHROMIUM_PATH`，执行 `C259_HEADED=1 xvfb-run -a node apps/web/test-support/c259-capture.mjs`（本机 Firefox 无头环境会隐藏所有滚动条，需有显示环境核对）。基线样式默认取 C-256 合入提交 `2a1584bf`，可通过 `C259_BASELINE_REF` 指定；同一份 C-210 本地夹具比较改前／改后样式，不连接业务服务。`C259_ENGINES` 默认 `chromium,firefox`，按顺序检查 1440、390 的亮暗主题，输出 24 张截图（改前、改后、实际拖动后）与 `measurements.json`。断言纵向滚动条隐藏且无槽位、横向滚动条保留、桌面列宽 334px／卡片外框 326px、窄屏列宽仍为看板宽减 64px；实际鼠标拖动 180px，验证阈值、光标、松开即停与未打开抽屉，并实际操作键盘、纵向滚轮与横向滚轮。Safari、Edge 未单独启动；跨浏览器隐藏由标准与 WebKit 两套 CSS 覆盖。

C-408 详情/抽屉整理：`CHROMIUM_PATH=<本机 Chromium 可执行文件> node apps/web/test-support/c408-capture.mjs <新输出目录>`。脚本比较固定基线 `60eb95489d5361cca6040ab9517a05289eb7ab03` 和当前真实组件；三张固定合成卡（种子标识408、固定时钟2026-11-17T00:00:00Z），分别模拟C-283待整理结构、进行中、审核有预检，不使用生产原文。输出1440×900/390×844、亮暗、完整页/抽屉的48张前后图，另40张取消确认、暂停展开、暂停后取消、元信息焦点和背景展开图及尺寸/行数/对比度测量。核单标题、单行元信息/主操作、44px命中、局部键盘滚动、更多/危险确认/焦点返回、表单互斥与Escape、关联行无下划线/居中、可见元信息焦点和唯一评论入口；只运行本地组件夹具，不连接业务服务。`C408_STAGE=after`只供改后调试，正式证据须省略。改前日志中的重复卡号key警告来自基线同层CardTemplate/CardHold的重复key，改后不再有该警告。

C-411 模板标记：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c411-capture.mjs <新输出目录>`。以固定基线 `cbd0c094d69499a4e077c4aa1b80226862546baa` 对比当前真实 App；固定合成种子 `c411-implementation-v1`、12 张卡，非生产规模，不连接业务服务。覆盖所有内置/历史/自定义同名/未知/缺版本/长名称，1440×900 与 390×844 亮暗看板、列表、详情及图例，附 44px 命中、16px 图形、24px 浅底、对比度、无页面横溢和窄屏右侧位置测量。浏览器模拟鼠标、触控及 Tab/Enter/Escape，不代表物理触控或真实读屏。`C411_STAGE=after` 只用于调试；正式证据使用两阶段并绑定提交。

C-411 悬停提示回归（V-1862）：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c411-hover-escape.mjs <新输出目录>`。沿同一固定12卡夹具，覆盖1440/390亮暗页面与抽屉八场景；保留自然焦点（抽屉关闭按钮），只移动鼠标悬停模板图标，核第一次Escape收提示且保留焦点/抽屉、第二次关闭抽屉。输出16张前后状态图和绑定当前SHA的JSON，不使用生产数据或真实业务API。

C-436 执行视图迁移：`CHROMIUM_PATH=<Chromium> AXE_PATH=<axe.min.js> node apps/web/test-support/execution-migration-layout.mjs <输出目录> after`。使用固定内存夹具（8 个 Assignment、4 个 Run、4 张卡、2 台机器，非生产规模），覆盖表格/分组/卡片及卡片页/详情页对照，1440/390 亮暗主题；另核对机器筛选/分组、状态鼠标与 Tab 提示、容量、抽屉焦点返回、28px 控件与 axe。`before` 参数只用于在改前源码上采集基线，不自动检出历史提交；正式报告应注明基线和产出 SHA。旧 execution-display/compact 截图脚本只保留历史证据，当前迁移验证用本脚本。

C-438 执行工具组：`CHROMIUM_PATH=<Chromium> node apps/web/test-support/execution-toolbar-layout.mjs <输出目录> before`，再用 `after` 运行。改前通过 Vite 加载固定基线的 ExecutionPage，不修改工作树；两阶段均复用 C-436 内存夹具（固定时钟 2026-11-15T07:47:30Z、8 个 Assignment、4 个 Run、4 张卡、2 台机器，非生产规模）。覆盖 1440/390×亮暗×表格/分组/卡片和卡片页对照、五种刷新周期与实际鼠标切换/立即刷新、键盘选择周期；每阶段 32 张截图和边界测量。改后断言文字容纳、中心点击命中、相邻 8/8/0px 间距、右对齐、控件不换行、页面无横溢。本地 Chromium 的改前状态未复现用户重叠，不将此回归当作现场问题已复现的证据；不连接生产服务。

C-511 机器写入回包丢失（Q-1048）：`CHROMIUM_PATH=<本机 Chromium> node apps/web/test-support/c511-unknown-capture.mjs <新输出目录>`（仓库根目录运行）。设 `C511_BASELINE_REF=<基线提交>` 加载该提交的机器设置页与设置布局组件（改前）；再设 `C511_BEFORE=<改前目录>` 运行改后，统计同名截图差异像素。合成数据为 `src/testing/machines-fixture.ts`（3 台机器、2 个项目）、一条容量记录和 `settings-panels-data.ts`；所有机器写入的回包在页面内丢失（TypeError），不连主机或业务服务，固定时钟 2026-01-01，非生产规模。覆盖 1440/390 亮暗：写入前的抽屉、检查请求结果未知（含“仍要重新检查”与二次确认）、排空结果未知且仍为原状态、回包丢失后跟随另一项目正在运行的检查；Q-1076 两个场景：重开抽屉已跟随较新的作业 B 后，较早发出的启动回包才报作业 A（stale-reply，改后仍跟随 B 并锁定），以及此时核对读取失败（verify-failed）；Q-1083 两个场景：抽屉已读到作业 A 通过后，A 迟到的“运行中”启动回包（r4-late-reply，改后显示 A 的结果且可再次检查），以及 A 失败后重读接续作业 B（p1-next-check，改后只显示 B 的进度）；Q-1085 一个场景：A 被跟随后换成 B，A 失败、B 通过，A 的启动回包最后才到（p1c-late-answer，改后显示 A 的“检查未通过：SSH”而不是 B 的“检查通过”）；Q-1088 两个场景：同样顺序但 B 在 MCP 步失败，启动回包未到时（q1088-before-reply，改后只显示“正在开始检查…”且锁定，不显示 B 的失败）与回包到达后（q1088-answer，显示 A 的“检查未通过：SSH”）；输出与卡片列表同宽同主题的并排图与 `measurements.json`，断言页面和抽屉无横向溢出。

C-775 读超时的加载失败提示：`CHROMIUM_PATH=<本机 Chromium> TZ=UTC LANG=C.UTF-8 node apps/web/test-support/c775-capture.mjs <新输出目录> [改前目录]`（仓库根目录运行）。合成夹具 `c775-fixture.tsx`：7 张卡，固定时钟 2026-01-01；卡片详情走真实 HttpCardiganClient，伪 fetch 始终回 503 `read_timeout`，`?phase=retrying` 让重试等待一直挂着，`?phase=failed` 立即放行，点“重试”后下一次读取成功；无业务服务和生产数据。1440/390 亮暗：卡片列表（基准）、打开详情 1.3 秒后、等待结束后、点重试后；输出与卡片列表同宽同主题的并排图和 `measurements.json`（反馈框与按钮尺寸、读取次数、横向溢出）。改前目录是把 `apps/web/src` 检出为基线后用同一脚本拍的输出，给出后另写改前|改后并排图和逐图差异像素。
