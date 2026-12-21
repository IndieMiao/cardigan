import { createRoot } from "react-dom/client";
import { App } from "../src/App.js";
import {
  ApiError,
  type AttachmentView,
  type CardDetail,
  type CardListItem,
  type DecisionView,
  type NeedsDecision,
  type NeedsPage,
} from "../src/api.js";
import {
  attachment,
  card,
  cardDetail,
  fakeClient,
  timelineEntry,
} from "../src/testing/fixtures.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";
import "../src/components/ui/theme.css";

// C-1069: the decision panel (card “下一步” and the Needs You row) with the
// C-1068 design's cases, written the C-287 way (made-up project and content,
// no real people, hosts or paths): Q-7 two options (C-42, no risk), Q-21
// four options with a ~300-character first option, three images, five
// criteria and a medium risk (C-30), Q-35 three options, data deletion (C-77),
// Q-44 five options with a ~300-character option (C-55). Every case has a
// recommendation. Images are served by c1069-capture.mjs. `?answer=fail`
// refuses every answer; anything else succeeds and the decision leaves the
// reads. No backend, no production data. Fixed clock.
const now = "2026-12-19T08:00:00.000Z";
Date.now = () => Date.parse(now);
const query = new URLSearchParams(location.search);
const answer = query.get("answer") ?? "ok";

const image = (id: string, name: string): AttachmentView =>
  attachment({
    id,
    original_filename: name,
    download_path: `/__c1069img/${id}.svg`,
    thumbnail_path: `/__c1069img/${id}.svg`,
    preview_path: `/__c1069img/${id}.svg`,
    uploaded_at: now,
  });
const author = {
  employee: { id: "E-1", name: "示例开发", title: "开发工程师", avatar: null },
  author_role: "coder",
  author_display: "示例开发",
};
const base = {
  ...author,
  why: "等你拍板",
  status: "open",
  blocking: true,
  decider: "human",
  waited_ms: 30 * 60_000,
  trigger: null,
  category: "general",
  assignment_id: null,
  merge_confirmation: null,
  context: "",
};
const long =
  "按交互稿 v1 做：安卓用手机自带的联系人选择器挑人发短信，一次最多挑 10 人；苹果手机没有选择器，就填名字再用系统分享发出邀请链接。安卓 8 以下的旧机型没有新版选择器，退回到手动填号码，号码同样不上传。号码只在本机使用，不上传服务器。好友按群自动分组，不提供搜人和互相加好友。拉人进群要对方点同意，对方拒绝时不通知拉人的人，进群后看不到加入前的聊天记录。邀请链接 3 天后失效，失效后需要重新发送。群设置里新增“邀请好友”入口，只有群主和管理员能看到。首次进群的引导页可以跳过，跳过后在群设置里还能再打开。细节默认值照设计说明，上线后两周看邀请转化。";
const decisions = {
  "Q-7": {
    ...base,
    id: "Q-7",
    card_id: "C-42",
    question: "请你确认：看板页的筛选改成下拉菜单",
    context: "筛选项现在是 5 个并排标签，窄屏时折成两行并把卡片列表往下推。",
    options: [
      {
        key: "menu",
        description: "改成下拉菜单",
        impact: "筛选只占一行，手机上不再折成两行。",
      },
      {
        key: "chips",
        description:
          "保持现在的标签行：五个筛选标签继续并排放在看板顶部，桌面上一眼能看到全部条件；窄屏时仍折成两行，卡片列表往下推约 40 像素。标签的顺序、文字和颜色都不变，已保存的筛选组合照常生效，书签和分享出去的链接也不受影响。以后筛选项再增加时，标签行会更长，到时再一起评估是否改成菜单；这次不改代码，也不需要重新截图验收，设计稿归档备查。测试同学已经熟悉现有标签，回归用例不用改；帮助页里关于筛选的截图同样保留，不需要重拍。如果只是想让窄屏不换行，也可以单独把标签字号缩小一档，这不在本次范围里。",
        impact: "不改动。",
      },
    ],
    recommended: "menu",
    acceptance_criteria_snapshot: [
      "筛选条件与现在一致",
      "窄屏不换行",
      "亮色、暗色截图",
    ],
    plain_summary: {
      changed:
        "看板顶部的五个筛选标签合成一个下拉菜单，当前筛选条件显示在菜单按钮上。",
      impact: "桌面和手机上筛选位置一致，手机上不再折成两行。",
      risk: "无",
    },
  },
  "Q-21": {
    ...base,
    id: "Q-21",
    card_id: "C-30",
    question: "请你确认：验收邀请好友功能，并选定设计方案",
    context:
      "这张卡有设计和开发两份产出，设计总监已审过交互稿 v1 和 v2，开发按 v1 完成了安卓和苹果两端。",
    options: [
      {
        key: "v1",
        description: long,
        impact: "两端都能邀请，安卓挑人最顺手；苹果多一步手动填名字。",
      },
      {
        key: "v2",
        description:
          "按交互稿 v2 做：两端都改成只发邀请链接，不读通讯录；界面统一，但安卓少了直接挑人的便利。",
        impact: "开发量少约三分之一，邀请转化可能偏低。",
      },
      {
        key: "android",
        description: "先只做安卓：苹果这一版不放邀请入口，下个版本再补。",
        impact: "本周可上线安卓；苹果用户暂时看不到入口。",
      },
      {
        key: "redo",
        description: "退回重做设计",
        impact: "这张卡回到设计阶段，预计晚一周。",
      },
    ],
    recommended: "v1",
    attachments: [
      image("F-301", "invite-01-entry.png"),
      image("F-302", "invite-02-picker.png"),
      image("F-303", "invite-03-share.png"),
    ],
    acceptance_criteria_snapshot: [
      "新人进群后能挑人发邀请，也能跳过",
      "安卓从通讯录挑人，号码不上传",
      "苹果手动填名字后用系统分享发出",
      "被拉的人同意后才进群，拒绝不通知",
      "进群后看不到加入前的聊天记录",
    ],
    plain_summary: {
      changed:
        "新人进群后可以挑几位朋友发邀请，也能跳过；安卓手机直接从通讯录挑，苹果手机手动填名字再分享链接。群设置里也可以拉好友进群。",
      impact:
        "号码只在本人手机上用，不上传。被拉的人点同意才进群，拒绝不通知对方，进群后看不到以前的内容。",
      risk: "读取通讯录需要系统授权，用户拒绝后只能手动填名字。",
    },
  },
  "Q-35": {
    ...base,
    id: "Q-35",
    card_id: "C-77",
    category: "data_deletion",
    question: "请你确认：清理 90 天前已关闭卡片的附件",
    context:
      "磁盘余量约 4 GB，按最近一个月的增速，约三周后触发告警。附件清单已导出在交付附件里。",
    options: [
      {
        key: "backup",
        description:
          "先导出备份再删除：把附件打包导出到备份目录，核对数量一致后再删除。",
        impact: "释放约 2.3 GB；备份保留 30 天，期间可找回。",
      },
      {
        key: "delete",
        description: "直接删除：不导出备份，立即删除。",
        impact: "释放约 2.3 GB；删除后无法恢复。",
      },
      {
        key: "keep",
        description: "暂不清理",
        impact: "磁盘余量约 4 GB，约三周后告警。",
      },
    ],
    recommended: "backup",
    attachments: [image("F-311", "attachments-list.png")],
    acceptance_criteria_snapshot: [
      "只清理 90 天前已关闭卡片的附件",
      "卡片与时间线不删除",
      "清理前后数量写进交付",
    ],
    plain_summary: {
      changed:
        "新增一次性清理任务，删除 90 天前已关闭卡片上的附件，卡片和时间线保留。",
      impact: "释放约 2.3 GB 磁盘；被清理的附件在卡片上显示为“已清理”。",
      risk: "会永久删除 1,284 个附件（约 2.3 GB），涉及 63 张已关闭的卡片；选“直接删除”后无法恢复。",
    },
  },
  "Q-44": {
    ...base,
    id: "Q-44",
    card_id: "C-55",
    blocking: false,
    question: "请你确认：月度报表导出用哪种格式",
    context:
      "财务同学每月初导出一次，目前只能导出 CSV，打开后中文和日期常有问题。",
    options: [
      {
        key: "xlsx",
        description:
          "导出 Excel 表格：每个月一个工作表，第一行冻结为表头，金额列统一两位小数并带千分位，日期列按“年-月-日”显示。打开时不再出现乱码，也不需要手动调整列宽；公式和筛选都能直接用。导出文件名带月份和项目名，重复导出时覆盖同名文件前先提示。超过一万行时按月份拆成多个文件一起打包下载。旧的 CSV 导出入口保留一个版本，下个版本再移除；帮助页里的导出说明同步更新，截图换成新的表格样式。财务同学的月结模板按新表头改一次，以后每月直接粘贴。",
        impact: "打开即用，文件比 CSV 大约两倍。",
      },
      {
        key: "csv",
        description: "继续用 CSV：只修正编码和日期格式。",
        impact: "改动最小，表头和列宽仍需手动调整。",
      },
      {
        key: "pdf",
        description: "导出 PDF：版式固定，适合直接打印和归档。",
        impact: "不能再编辑和筛选。",
      },
      {
        key: "both",
        description: "Excel 和 PDF 都提供",
        impact: "导出按钮变成菜单，多一步选择。",
      },
      {
        key: "later",
        description: "这个月先不改",
        impact: "下个月继续手动处理乱码。",
      },
    ],
    recommended: "xlsx",
    plain_summary: {
      changed: "月度报表从 CSV 改成可以直接打开的表格文件。",
      impact: "财务同学导出后不用再手动处理乱码和日期。",
      risk: "无",
    },
  },
} as const;
const cards = {
  "C-42": { title: "看板筛选栏改版", waits: "Q-7" },
  "C-30": { title: "邀请好友进群", waits: "Q-21" },
  "C-77": { title: "清理旧附件释放磁盘", waits: "Q-35" },
  "C-55": { title: "月度报表导出", waits: "Q-44" },
} as const;
type CardKey = keyof typeof cards;
type DecisionKey = keyof typeof decisions;
const done = new Set<string>();
const detailBase = cardDetail();
const detail = (id: CardKey): CardDetail => {
  const { title, waits } = cards[id];
  const open = !done.has(waits);
  const q = decisions[waits];
  return {
    ...detailBase,
    card: {
      ...detailBase.card,
      id,
      title,
      status: "review",
      goal: q.plain_summary.changed,
      next_owners: open
        ? [{ kind: "human", ref: "human" }]
        : [{ kind: "role", ref: "coder" }],
      waiting_on: open
        ? [{ kind: "decision", ref: waits, label: `等你拍板 ${waits}` }]
        : [],
      risk_tags: [],
      related_cards: [],
      created_at: "2026-12-19T06:00:00.000Z",
    },
    updated_at: now,
    merge_confirmations: [],
    decisions: [
      { ...q, status: open ? "open" : "resolved" } as unknown as DecisionView,
    ],
    human_actions: [],
    timeline: [
      timelineEntry({
        id: `${id}#1`,
        card_id: id,
        type: "system",
        body: "卡片已创建",
        created_at: "2026-12-19T06:00:00.000Z",
      }),
    ],
    counts: { ...detailBase.counts, timeline: 1 },
  } as CardDetail;
};
const needsDecision = (id: CardKey, waited: number): NeedsDecision => {
  const { title, waits } = cards[id];
  const q = decisions[waits as DecisionKey];
  return {
    ...(q as unknown as NeedsDecision),
    affected_cards: [id],
    related_cards: [{ id, title }],
    waited_ms: waited * 60_000,
  };
};

const answered = (id: string) => {
  if (answer === "fail")
    return Promise.reject(
      new ApiError(409, "illegal_transition", `${id} 已被其他人处理`),
    );
  done.add(id);
  return Promise.resolve();
};
let uploads = 0;
const client = fakeClient({
  subscribe: (_project, callbacks) => {
    callbacks.status("live");
    return () => {};
  },
  needsYou: async () =>
    ({
      decisions: (
        [
          ["C-77", 60],
          ["C-30", 180],
          ["C-42", 25],
          ["C-55", 12],
        ] as const
      )
        .filter(([id]) => !done.has(cards[id].waits))
        .map(([id, waited]) => needsDecision(id, waited)),
      human_actions: [],
      incidents: [],
      notices: [],
      notices_next_cursor: null,
    }) as unknown as NeedsPage,
  cards: async (_p, filter) => {
    const list: CardListItem[] = (Object.keys(cards) as CardKey[]).map(
      (id) => ({ ...card, ...detail(id).card }),
    );
    return {
      project_id: "p-1",
      cards: list,
      server_filtered: true,
      lanes: {},
      filter,
      counts: { total: list.length, needs_me: 4 - done.size, agent: 0 },
    };
  },
  card: async (_p, id) => detail((id in cards ? id : "C-30") as CardKey),
  attachmentMaxBytes: () => 10 * 1024 * 1024,
  uploadAttachment: () => {
    uploads += 1;
    return Promise.resolve({ id: `F-${9000 + uploads}` });
  },
  recordDecision: (_p, id) => answered(id),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<App client={client} />);
