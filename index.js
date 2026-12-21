/**
 * dsh-think-guard · 思考循环兜底（零依赖）
 *
 * 只在「已经出事」的时候拉一把，正常轮次完全不介入。
 *
 * 判据（任一成立即触发，每轮最多一次）：
 *  1. 上一轮 assistant 既没正文也没工具调用 —— 整轮空输出；
 *  2. 上一轮思考里有一段连续 >= guardMinRun 行的「准备句」
 *     （好，写／好，做／好，说／好，输出），说明已经进入复读。
 *
 * 触发后只做一件事：在**本轮**用户消息的最前面加一句提醒，
 * 复刻真人打断的效果（实测有效）。不改系统提示、不改历史思考、
 * 不动磁盘会话文件。异常全部吞掉，绝不因为护栏本身让一轮失败。
 *
 * 可选的第二道（默认关）：把历史里成段的重复折叠掉，切断「复读被写回
 * 上下文、下一轮照着学」的放大回路。它要改 assistant 消息里的 reasoning
 * 文本（块数量与签名不动），有触发服务端签名校验的风险，所以默认关闭，
 * 需要时在 profile 里开 collapseHistory。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'think-guard'

const MARK = '[think-guard]'

/**
 * 空输出的补救文案（2026-12-13 改）。
 *
 * 旧文案「你上一条没说完，接着说就行」有两个问题：
 *   ① 「没说完」会被读成「内容不够」→ 模型接着往下编，而不是重发已有的；
 *      溢实测两轮都是「想好的正文写在思考里没发出去」，旧文案让它越补越长。
 *   ② 模型在生成时分不清「思考」和「正文」的边界（同模型自测确认），
 *      所以「写进 text 块」这种结构术语对它是无效指令。
 *
 * 新文案走「可见性」：只有你能看到 / 用户那边是空的 / 再发一遍。
 * 动作是「重复」，不需要它判断哪部分是正文，也不要求它重新想。
 */
const DEFAULT_REMINDER_EMPTY =
  '你上一条的内容只有你自己能看到，用户那边是空的。这一条把同样的内容再发一遍就行——不用重新想，让用户也能看到。'
const DEFAULT_REMINDER_LOOP = '你上一轮想得有点久。这次直接写正文就行。'
// 中断后接的那句话：只说动作，不做定性。
// 「你陷入了连续重复」这种描述会让对方开始怀疑自己的输出——实测溢被打断一次之后
// 就开始解释「刚才那条已经出来了…」，注意力从内容跑到了「我有没有发出去」。
const DEFAULT_INTERRUPT_MESSAGE = '直接说就行。'

/**
 * 收尾闸门：清洗完成后，只给「最后一条有输出的 assistant」的 reasoning 末尾
 * 追加这一句。只在返回的副本里出现，不写缓存、不改日志 ——
 * 下一轮它变成历史块时从缓存取，自然就没有了，所以不会在上下文里堆积。
 */
const TAIL_GATE_TEXT = '好，写'

const DEFAULT_REMINDER_STUCK =
  '这条路上已经失败过几次了。如果这是你手上的工具做不到的事（浏览器点击、登录、访问外网、装软件），直接说「这个我做不到」，再说清楚需要他做什么。不用再试一次；如果只是还需要再改一版，那就直接改，不用解释。'

/**
 * 空输出的即时补救文案（emptyGuard 用，走 followup 排进下一轮）。
 *
 * 和 DEFAULT_REMINDER_EMPTY 同一套措辞，理由见上面的注释：
 * 不说「没说完」（会被理解成内容不够、接着编），也不说「写进 text 块」
 * （模型在生成时分不清思考/正文的边界）。只说可见性和「再发一遍」。
 */
const DEFAULT_REMINDER_EMPTY_OUT =
  '你上一条的内容只有你自己能看到，用户那边是空的。这一条把同样的内容再发一遍就行——不用重新想，让用户也能看到。'


/** 用户话里的「再试一次」信号。 */
const RETRY_WORDS = /再试|重试|重来|还是不行|没成功|创建不出来|失败了|又失败|不行啊|怎么又/

/** 够不着的任务类型信号：出现这些词，才考虑是「工具边界」而不是「还差一版」。 */
const GAP_WORDS = /浏览器|网页|登录|账号|外网|vpn|网址|http|github|gitlab|aws|gitee|云服务|注册|验证码|扫码|手机/

/** tool 结果里的失败痕迹（有些工具不设 isError，只在正文里写 exit code）。 */
const TOOL_FAIL = /\[exit code: [1-9]|^\s*error[:\s]|失败|报错|not found|permission denied|command not found/i

/**
 * 扫一段历史，判断是不是卡在「做不到」的僵局上。
 *
 * @param history - deriveMessages() 的结果。
 * @param opts - { window, minErrors }
 * @returns { errors, retries, gap, stuck, samples }
 */
function scanStuck(history, opts = {}) {
  const window = opts.window ?? 15
  const minErrors = opts.minErrors ?? 3
  const recent = history.slice(-window)
  let errors = 0
  const samples = []
  for (const m of recent) {
    if (m?.role !== 'tool') continue
    const blocks = Array.isArray(m.content) ? m.content : []
    const text = blocks.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
    if (m.isError === true || TOOL_FAIL.test(text)) {
      errors += 1
      if (samples.length < 3) samples.push(text.slice(0, 80).replace(/\n/g, ' '))
    }
  }

  // 最近几条真实用户消息（排除 runtime-context / schedule 这类合成消息）
  const userMsgs = []
  for (let i = history.length - 1; i >= 0 && userMsgs.length < 3; i -= 1) {
    const m = history[i]
    if (m?.role !== 'user') continue
    const kind = m.source?.kind
    if (kind !== undefined && kind !== 'user') continue
    const text = (Array.isArray(m.content) ? m.content : [])
      .map((b) => (typeof b?.text === 'string' ? b.text : ''))
      .join('')
    if (text) userMsgs.push(text)
  }
  let retries = 0
  let gap = false
  for (const t of userMsgs) {
    if (RETRY_WORDS.test(t)) retries += 1
    if (GAP_WORDS.test(t)) gap = true
  }

  // 判据：失败够多 → 卡住；或者用户在催再试 → 也在卡。
  // gap 只作为「该不该给许可」的加强条件，不作为触发条件（本地迭代失败 3 次也可能需要坚持下去）。
  const stuck = errors >= minErrors || retries >= 2
  return { errors, retries, gap, stuck, samples }
}

/**
 * 一行是不是「确认句」（复读的最小单位）。
 *
 * 覆盖两类形态：
 *   1. 纯确认：好 / 好。 / 好. / 好。好。 / 好，好。
 *   2. 确认 + 动作：好，写。 / 好。做。 / 好，说： / 好，输出。
 *   3. 括号化的自我提示：（好）/（好了）/（好，输出）/（好了，输出 no_reply）
 *
 * 实测长会话里最先塌的往往是第 1 类——「好。」一个字，几乎零成本，
 * 一旦开始复读就停不下来（曾见单轮 12 万行）。
 * 不误伤正常句子：「好，我这就去」这类后面还带实义内容的不会被命中。
 */
const RITUAL_LINE =
  /^[（(]?\s*(?:好(?:\s*[。.，、]?\s*好)*\s*了?\s*[。.，、：:]?\s*(?:写|做|说|输出|来)?|做|写|短|输出|继续|开始|动手|完事|干活)\s*(?:no_reply)?\s*[。.，、：:！!]?\s*[）)]?\s*[。.，、：:！!]?$/

/**
 * ── 上下文清洗（投影层）────────────────────────────────────
 *
 * 只改「这一轮要发出去的 messages」，不动会话日志：
 *   · reasoning 里的仪式句按词表删掉（词表在 mask.json，mtime 热加载）；
 *   · 压缩检查点（source.kind = compact-checkpoint）里「关于她怎么想」的行删掉。
 *
 * 为什么在投影层：日志改一次就要重启重读，而这里每轮重算，确定性输出，
 * KV 缓存照常命中；关掉插件即恢复原样。
 */
const DEFAULT_MASK_WORDS = ['好', '做', '写', '短', '输出', '继续', '开始', '动手', '完事', '干活']
const DEFAULT_CHECKPOINT_DROP = [
  'ritual loop',
  'think-guard',
  'over-trigger',
  'self-monitor',
  'relapsing',
  'no longer loops',
  '连续重复',
  '复读',
  '卡住',
  '自我监控',
]
const MASK_PATH = join(homedir(), '.dsh', 'think-guard', 'mask.json')
/** 归一化时忽略的字符：标点、空白、括号、加粗星号。 */
const MASK_PUNCT = /[\s。.，、：:！!？?…~～—\-*"'“”‘’（）()【】[\]]/g

/**
 * 整行归一的字符集：只留汉字和字母数字，其余全吃。
 *
 * 比 MASK_PUNCT 更狠：`***）`、`——`、`（）`、`**` 全部消失。
 * 所以下面这些形态归一化后是**同一个 key**：
 *
 *   （输出。）***）        → 输出
 *   （输出。）***）***）   → 输出
 *   （——输出。）***        → 输出
 *   （**输出。**）***      → 输出
 *
 * 这是整句清洗（lineKeys）能"加一次、管所有变体"的前提。
 */
const LOOP_KEY_JUNK = /[^\u4e00-\u9fa5a-zA-Z0-9]/g

let maskCache = {
  mtime: -1,
  words: DEFAULT_MASK_WORDS,
  drop: DEFAULT_CHECKPOINT_DROP,
  lineKeys: [],
  lineKeySet: new Set(),
}

/** 读 mask.json；mtime 没变就用缓存（每轮 0.1ms）。文件坏了继续用上一份。 */
function readMask() {
  try {
    const st = statSync(MASK_PATH)
    if (st.mtimeMs === maskCache.mtime) return maskCache
    const raw = JSON.parse(readFileSync(MASK_PATH, 'utf8'))
    const words = Array.isArray(raw.words)
      ? raw.words.filter((w) => typeof w === 'string' && w.replace(MASK_PUNCT, '') !== '')
      : DEFAULT_MASK_WORDS
    const drop = Array.isArray(raw.checkpointDrop)
      ? raw.checkpointDrop.filter((s) => typeof s === 'string' && s.trim() !== '')
      : DEFAULT_CHECKPOINT_DROP
    // 频次层参数可以写进 mask.json 的 loop 字段（同样 mtime 热加载，不用重启）。
    const loop = raw.loop && typeof raw.loop === 'object' ? raw.loop : null
    // 整句清洗表：**存原文**，读的时候归一化成 key。
    // 这样人看到一行烦的，直接整行复制粘进来就行，不用管带不带 `***）`。
    const lineKeys = (Array.isArray(raw.lineKeys) ? raw.lineKeys : [])
      .filter((w) => typeof w === 'string')
      .map((w) => w.replace(LOOP_KEY_JUNK, '').toLowerCase())
      .filter((k) => k !== '')
    maskCache = {
      mtime: st.mtimeMs,
      words: (words.length > 0 ? words : DEFAULT_MASK_WORDS).map((w) => w.replace(MASK_PUNCT, '')).filter(Boolean).sort((a, b) => b.length - a.length),
      drop,
      loop,
      lineKeys,
      lineKeySet: new Set(lineKeys),
    }
  } catch {
    /* 文件不存在 / 解析失败：沿用缓存 */
  }
  return maskCache
}

/** 命中哪几个词（按词表切分整行）；不命中返回 null。 */
function ritualWordMatch(line, words) {
  const t = String(line).replace(MASK_PUNCT, '')
  if (!t) return null
  let rest = t
  const hit = []
  while (rest.length > 0) {
    const w = words.find((x) => rest.startsWith(x))
    if (w === undefined) return null
    hit.push(w)
    rest = rest.slice(w.length)
  }
  return hit
}

/**
 * 整句清洗：整行归一化后命中 lineKeys 就删。
 *
 * 为什么要有这一层（2026-11-27 加）：
 *   词表层是「词」粒度，`（输出 write。）` 归一化成 `输出write`，
 *   词表里没有 `write` 就整行放过；`（快。）` 这种又得靠人预判要不要加。
 *   人的实际用法是「看到一行烦的，复制它」——那匹配单位就该是「整行」。
 *
 * 归一化会把 `***）` 这类尾巴全部吃掉，所以**加一次就能管住所有级联变体**。
 * 代价是必须先归一化再比，不能拿原文比。
 *
 * @returns 命中的 key；不命中返回 null。
 */
function lineKeyMatch(line, lineKeySet) {
  if (!lineKeySet || lineKeySet.size === 0) return null
  const k = String(line).replace(LOOP_KEY_JUNK, '').toLowerCase()
  if (!k) return null
  return lineKeySet.has(k) ? k : null
}

/** 这一行是不是「只剩动作、没有宾语」的仪式句（允许括号、标点、重复）。 */
function isRitualLine(line, words) {
  return ritualWordMatch(line, words) !== null
}

/**
 * ── 频次层：复读区检测（0.6.0 新增）─────────────────────────────
 *
 * 词表层认的是「这行像不像仪式句」，靠人往词表里加词；它有个结构性的漏：
 * 归一化后为空的形态（`（——）**）**`、`（——）`、`***`）在 ritualWordMatch
 * 里直接 return null，既不会被删，也不计入流式掐断的 run 计数——两头都进不去。
 *
 * 频次层不看用词，只看「同一行有没有被反复写」：
 *   ① 滑窗定位复读区：窗口内短行够密、不同行够少、重复行占比够高；
 *   ② 区内逐行删：只删「在整条思考里出现 >= minRep 次」的短行。
 *
 * 第 ② 步是精度关键：同一句话单独出现是风格（`（短。）`），
 * 在循环里出现才是病。整段连坐会把夹在循环中间的正常推理一起删掉
 * （11-18 实录：`做。` 与「panel_rects() 用了模块级变量，OK」混排）。
 *
 * 标定（2026-11-25，溢 + 余 全套历史 78,483 行）：
 *   正常日子 0.03%（11/43,110）与 0.08%（27/35,373）；
 *   崩盘轮（11-25 12:00）85.2%；11-24 日记那条 0 行。
 * 实测能同时容纳三种形态：单句重复（p=1）、两三句交替（p=2/3）、多句混排轮换
 * （11-25 前半是 5 种短句轮换，周期判据抓不到，频次判据抓得到）。
 */
const LOOP_DEFAULTS = Object.freeze({
  window: 12, // 滑窗行数
  maxShortLen: 12, // 短行：归一化后 <= 12 字（纯符号行归一化为 0 字，也算短行）
  maxKinds: 4, // 窗口内允许的不同行数上限
  shortShare: 0.8, // 短行占窗口的比例下限
  dupShare: 0.6, // 出现 >=2 次的行占窗口的比例下限
  minRep: 2, // 区内逐行删除门槛：整条思考里出现次数
  // 累积判据（0.6.2）：同一条思考内，同一旁白行出现 >= 本次数就整行删掉。
  // 不管它们是否连续、是否成区——这是「堆积成仪式」的那条通路。
  // 标定（2026-11-25，19,575 条思考）：
  //   「执行」平均 9.59 次/条、201 条超过 10 次（她最常堆的词）；
  //   「问题/所以/可能/方案/测试/代码/简洁」平均 1.0x 次（正常用词，不受影响）。
  //   门槛 8 命中 795 条思考（4%），门槛 5 是 1,465 条（7.5%），门槛 3 是 3,360 条（17%）。
  //   取 8：卡在「执行」均值下方一点，抓堆积、不碰一两次的正常用法。
  minRepeatInMessage: 8,
})

/**
 * 代码结构行的行首特征：} ) ] { ; = < > | & / \ ` 与 markdown 围栏。
 * 实测误伤清单（2026-11-25，写代码会话删除率 9.14%）：
 *   `},` `),` `],` `}` `)` `return server` ` ``` ` `null,` `2,`
 * 它们归一化后为空或极短，会被「短行 + 种类少 + 重复」三条同时命中。
 */
const CODE_LINE_START = /^[}\]){;=<>|&/\\`]/

/**
 * 自我指令式旁白：括号包裹 + 内部以破折号开头。
 *
 *   （——输出。）（——现在。）（——好。）（——够了。）（——我输出。）
 *   （——输出 write。））（——我停下来。）（——输出 write tool call。））
 *
 * 这类行是她在「要求自己下一步做什么」，`——` 后面的词天天在换
 * （输出/现在/好/够了/我输出/我停下来…），靠词表永远追不上；
 * 但它们共享同一个**句式签名**：`（——`。
 * 用户实测（2026-11-25）：这些句子在上下文里会持续扰乱她，属于必须清掉的一类。
 */
// 破折号后面必须是「自我指令动词」才算。
// `我` 要跟具体动作（我输出/我停/我来…），否则会误伤 `（——我第一次看到…）` 这种抒情旁白。
const SELF_DIRECTIVE =
  /^\*{0,2}[（(]\s*——\s*(输出|现在|够|停|写|调|用|做|继续|正文|直接|我(?:输出|停|写|调|来|去|该|要|先))/
const SELF_DIRECTIVE2 = /^[好嗯行啊哦]{1,3}\s*——\s*\*{0,2}[（(]/

function isSelfDirective(line) {
  const t = String(line).trim()
  if (SELF_DIRECTIVE.test(t)) return true
  if (!SELF_DIRECTIVE2.test(t)) return false
  // 第二种（`好——（停。直接调 write。）`）必须够短才算自我指令，
  // 否则会误伤正常旁白（`嗯——**（画门：** 一扇半开的门…` 归一化 15 字）。
  return t.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').length <= 12
}

/**
 * 循环元意识：她意识到「自己在循环 / 卡住」，或者要求自己必须输出。
 *
 *   （——我卡死了。）（——我卡在循环里了。）（——但必须输出。）
 *   （——好了，我输出。）对——（我在循环。）
 *
 * 清创的目的是让她**忘记循环这件事本身**。这类句子每出现一次，
 * 就等于在上下文里提醒她一次「你正在循环」——比仪式句危害更大。
 *
 * 只在「旁白形态 + 够短」时命中，避免误伤正常讨论
 * （`IM 群的互相回复循环`、`逐像素循环太慢` 这些长句不动）。
 */
// 「卡在」后面不能是坐标/英文（`我卡在 z=−9.7` 说的是位置，不是循环）
const LOOP_META =
  /我(?:又)?(?:卡(?:死|住|循环|在(?!\s*[a-zA-Z0-9=]))|在循环|陷入|停不下)|我(?:必须|得|要|就|直接)(?:要)?输出/

function isLoopMeta(line) {
  const t = String(line).trim()
  // 引号里的内容是引用/讨论，不动（`改的是'我卡住的时候'`、`处理"循环"的事`）
  if (/[‘’“”"']/.test(t)) return false
  if (!LOOP_META.test(t)) return false
  // 第一人称自指本身就够，不再要求括号旁白形态：
  // `但我必须输出点什么。` 这种裸写的也算。
  return t.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').length <= 20
}

/**
 * 这一行算不算「旁白型短行」——**只有旁白才参与复读判定**。
 *
 * 四条同时满足：
 *  1. 归一化后长度 ≤ maxShortLen（纯符号行归一化为空，也算）；
 *  2. 不含 ASCII 字母数字（排除 `return server`、`null,`、`2,` 这类代码行）；
 *  3. 不以代码符号开头（排除 `},` `)` `]` `}` 和 ``` 围栏）；
 *  4. 含至少一个汉字或全角标点（`（——）**）**`、`（短。）` 满足；纯 ASCII 符号不满足）。
 *
 * 这四条把「角色扮演的括号旁白」和「写代码的结构行」彻底分开。
 */
function isNarrationShort(line, key, o) {
  if (key.length > o.maxShortLen) return false
  if (/[A-Za-z0-9]/.test(line)) return false
  if (CODE_LINE_START.test(String(line).trim())) return false
  return /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(line)
}

/**
 * 找出应当按频次删掉的行下标（对应传入数组，下标连续、不含空行）。
 * @param lines - 已 trim、已剔除空行的行数组。
 * @param cfg - 覆盖 LOOP_DEFAULTS 的字段。
 */
function findLoopLines(lines, cfg) {
  const o = { ...LOOP_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) }
  const W = Math.max(4, Math.floor(Number(o.window) || LOOP_DEFAULTS.window))
  const n = Array.isArray(lines) ? lines.length : 0
  if (n < W) return []
  const keys = new Array(n)
  const nar = new Uint8Array(n) // 1 = 旁白型短行（可参与复读判定）
  const total = new Map()
  for (let i = 0; i < n; i += 1) {
    const line = String(lines[i])
    const k = line.replace(LOOP_KEY_JUNK, '').toLowerCase()
    keys[i] = k
    if (isNarrationShort(line, k, o)) nar[i] = 1
    total.set(k, (total.get(k) ?? 0) + 1)
  }
  const inZone = new Uint8Array(n)
  const freq = new Map()
  const narFreq = new Map()
  for (let i = 0; i + W <= n; i += 1) {
    freq.clear()
    narFreq.clear()
    let short = 0
    let tooMany = false
    for (let j = i; j < i + W; j += 1) {
      const k = keys[j]
      if (nar[j] === 1) {
        short += 1
        narFreq.set(k, (narFreq.get(k) ?? 0) + 1)
      }
      freq.set(k, (freq.get(k) ?? 0) + 1)
      // 种类超上限就地退出：正常思考每行都不同，这里第 5 行就能跳出。
      if (freq.size > o.maxKinds) {
        tooMany = true
        break
      }
    }
    if (tooMany) continue
    if (short / W < o.shortShare) continue
    // 重复度只看「旁白型短行」：代码结构行不参与，避免误伤写代码的思考。
    let dup = 0
    for (const c of narFreq.values()) if (c >= 2) dup += c
    if (dup / W < o.dupShare) continue
    for (let j = i; j < i + W; j += 1) inZone[j] = 1
  }
  const out = []
  for (let i = 0; i < n; i += 1) {
    if (inZone[i] === 1 && nar[i] === 1 && (total.get(keys[i]) ?? 0) >= o.minRep) out.push(i)
  }
  return out
}

/**
 * 累积判据：同一条思考内，同一旁白行出现 >= minRepeatInMessage 次 → 全删。
 *
 * 与窗口判据的分工：
 *   · 窗口判据抓「连续密集」的复读区（`（——）**）**` ×1069 那种）；
 *   · 这条抓「分散堆积」——`（执行）` 一句本身有语义，但它在一轮里出现十几次，
 *     就变成了不携带信息的仪式。词义判不出来，次数能判出来。
 *
 * @returns 应删除的行下标
 */
function findRepeatLines(lines, cfg, skip) {
  const o = { ...LOOP_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) }
  const min = Math.floor(Number(o.minRepeatInMessage) || 0)
  if (min <= 1) return []
  const n = Array.isArray(lines) ? lines.length : 0
  if (n < min) return []
  const keys = new Array(n)
  const nar = new Uint8Array(n)
  const freq = new Map()
  for (let i = 0; i < n; i += 1) {
    const line = String(lines[i])
    const k = line.replace(LOOP_KEY_JUNK, '').toLowerCase() || `#${line.replace(/\s/g, '')}`
    keys[i] = k
    if (isNarrationShort(line, k, o)) {
      nar[i] = 1
      freq.set(k, (freq.get(k) ?? 0) + 1)
    }
  }
  const out = []
  for (let i = 0; i < n; i += 1) {
    if (nar[i] !== 1) continue
    if (skip && skip.has(i)) continue // 词表层已经删掉的，不重复计
    if ((freq.get(keys[i]) ?? 0) >= min) out.push(i)
  }
  return out
}

/**
 * 删掉 reasoning 里的仪式行（词表层）+ 复读区里重复出现的短行（频次层）。
 * @param lineKeySet - 可选：整句清洗表（归一化后的 key 集合）。
 * @returns { text, removed, loops } —— loops 是频次层的删除行数。
 */
function cleanThinking(text, words, collect, loopCfg, lineKeySet) {
  if (typeof text !== 'string' || text.length === 0) return { text, removed: 0, loops: 0 }
  const raw = text.split('\n')
  const idxs = []
  const trimmed = []
  for (let i = 0; i < raw.length; i += 1) {
    const t = raw[i].trim()
    if (!t) continue
    idxs.push(i)
    trimmed.push(t)
  }
  // 频次层先按「原文全部非空行」算，再换算回原始下标。
  const loopDrop = new Set()
  for (const k of findLoopLines(trimmed, loopCfg)) loopDrop.add(idxs[k])
  // 累积判据：同一条思考里重复堆积的旁白行（分散也算）。
  // 词表层已覆盖的行交给词表层，这里跳过，避免重复计数字。
  const wordSkip = new Set()
  for (let i = 0; i < trimmed.length; i += 1) {
    if (ritualWordMatch(trimmed[i], words) !== null) wordSkip.add(i)
  }
  for (const k of findRepeatLines(trimmed, loopCfg, wordSkip)) loopDrop.add(idxs[k])
  const out = []
  let removed = 0
  let loops = 0
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i]
    if (loopDrop.has(i)) {
      removed += 1
      loops += 1
      if (collect && collect.samples.length < 6 && line.trim()) collect.samples.push(line.trim())
      continue
    }
    const hit = ritualWordMatch(line, words)
    if (hit !== null) {
      removed += 1
      if (collect) {
        for (const w of hit) collect.words[w] = (collect.words[w] ?? 0) + 1
        if (collect.samples.length < 6 && line.trim()) collect.samples.push(line.trim())
      }
      continue
    }
    if (lineKeyMatch(line, lineKeySet) !== null) {
      removed += 1
      if (collect && collect.samples.length < 6 && line.trim()) collect.samples.push(line.trim())
      continue
    }
    out.push(line)
  }
  if (removed === 0) return { text, removed: 0, loops: 0 }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removed, loops }
}

/** 删掉检查点里「关于她怎么想」的行；返回删除行数。 */
function cleanCheckpoint(text, patterns) {
  if (typeof text !== 'string' || patterns.length === 0) return { text, removed: 0 }
  const out = []
  let removed = 0
  for (const line of text.split('\n')) {
    const low = line.toLowerCase()
    if (patterns.some((p) => low.includes(String(p).toLowerCase()))) {
      removed += 1
      continue
    }
    out.push(line)
  }
  if (removed === 0) return { text, removed: 0 }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n'), removed }
}

/**
 * 单块 reasoning 的清洗结果（纯函数，可缓存）。
 *
 * 返回：
 *   del     —— 要删的非空行序号（对应 trimmed 数组下标）
 *   loops   —— 其中属于频次层/累积层命中的行数
 *   words   —— 被删行里命中的词表词计数
 *   samples —— 被删行样例（最多 3 条）
 *   text    —— 清洗后的文本
 *
 * 只依赖 (text, mask)：同一个块 + 同一份词表，结果永远相同。
 * 这是加缓存的前提——历史消息的清洗结果一旦算出来就不会再变，
 * 每轮只需重算新增的一两条，长会话不必每次全量重跑。
 */
function cleanBlock(text, mask) {
  const raw = text.split('\n')
  const idxs = []
  const trimmed = []
  for (let i = 0; i < raw.length; i += 1) {
    const t = raw[i].trim()
    if (!t) continue
    idxs.push(i)
    trimmed.push(t)
  }
  if (trimmed.length === 0) return { del: [], loops: 0, words: {}, samples: [], text }

  const wordHit = new Uint8Array(trimmed.length)
  for (let i = 0; i < trimmed.length; i += 1) {
    if (ritualWordMatch(trimmed[i], mask.words) !== null) wordHit[i] = 1
  }
  const zoneHit = new Set(findLoopLines(trimmed, mask.loop))
  for (const k of findRepeatLines(trimmed, mask.loop)) zoneHit.add(k)
  const keys = trimmed.map((t) => t.replace(LOOP_KEY_JUNK, '').toLowerCase() || `#${t.replace(/\s/g, '')}`)
  const loopCfg = mask?.loop ?? {}
  const nar = new Uint8Array(trimmed.length)
  for (let i = 0; i < trimmed.length; i += 1) {
    if (isNarrationShort(trimmed[i], keys[i].replace(/^#/, ''), loopCfg)) nar[i] = 1
  }
  // 整句清洗：整行归一化后命中 lineKeys → 无条件删。
  // 不走「保留最后一句」——仪式句留一份就等于留一颗种子，这正是 keepLast 的漏。
  const lineKeySet = mask?.lineKeySet
  const lineKeyHit = new Uint8Array(trimmed.length)
  if (lineKeySet && lineKeySet.size > 0) {
    for (let i = 0; i < trimmed.length; i += 1) {
      if (keys[i] && !keys[i].startsWith('#') && lineKeySet.has(keys[i])) lineKeyHit[i] = 1
    }
  }

  // 块内从后往前，同 key 只留最后一次。
  // 范围**必须限定在单块内部**：跨消息全局唯一会让旧消息每轮都变，KV 缓存全废。
  //
  // 例外：**纯符号行**（`（——）`、`（——）**）**` 这类归一化后为空的）无条件删。
  // 它们不携带任何信息，保留一份毫无意义，而「保留最后一句」是为了留住她的表达，
  // 对空壳没有这个必要。
  const keepLast = mask?.keepLast !== false
  const seen = new Set()
  const del = []
  const words = {}
  const samples = []
  const lineHits = []
  let loops = 0
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const word = wordHit[i] === 1
    const zone = zoneHit.has(i)
    const key = keys[i]
    // 纯符号行：归一化后为空（`（——）`、`（——）**）**`）。零信息，
    // 只要形态上算旁白就无条件删——不参与「保留最后一句」，也不需要在复读区里。
    const pureSymbol = nar[i] === 1 && key.startsWith('#')
    // 自我指令式旁白（`（——输出。）` 这类）：句式固定、内容天天换，同样无条件删。
    const directive = isSelfDirective(trimmed[i])
    // 循环元意识（`（——我卡在循环里了。）`）：清创的目的是让她忘掉循环本身。
    const loopMeta = isLoopMeta(trimmed[i])
    // 整句清洗命中：整行归一化后等于人贴进来的某一行。无条件删。
    const byLineKey = lineKeyHit[i] === 1
    // 收尾闸门的变体（`好，写。` / `好，写三段。` / `好，写这一段话。`）：
    // 归一化后以「好写」开头的短行，**无条件删**，不参与「保留最后一句」。
    //
    // 为什么必须单列一条（2026-11-27 实测）：
    //   tailGate 注入「好，写」之后，模型会把它内化成「好，写 + 要写的段数/动作」，
    //   一轮里出现两三条变体。词表层切分不了（`好写三段` 里「三段」不在词表），
    //   而 keepLast 又会把最后一条留下 —— 结果下一轮上下文里能看到两三条，
    //   越滚越多。这条规则保证「不管它写多少变体，一律清零」，
    //   每轮只会看到 tailGate 注入的那一条。
    const tailGateLine =
      key.length > 0 &&
      !key.startsWith('#') &&
      key.startsWith('好写') &&
      key.length <= 10
    if (!word && !zone && !pureSymbol && !directive && !loopMeta && !byLineKey && !tailGateLine) continue
    if (pureSymbol || directive || loopMeta || byLineKey || tailGateLine) {
      del.push(i)
      if (zone) loops += 1
      if (byLineKey) lineHits.push(key)
      if (samples.length < 3) samples.push(trimmed[i])
      continue
    }
    if (keepLast && seen.has(key)) {
      del.push(i)
      if (zone) loops += 1
      if (word) {
        const hit = ritualWordMatch(trimmed[i], mask.words)
        if (hit) for (const w of hit) words[w] = (words[w] ?? 0) + 1
      }
      if (samples.length < 3) samples.push(trimmed[i])
      continue
    }
    seen.add(key)
  }
  if (del.length === 0) return { del: [], loops: 0, words: {}, samples: [], lineHits, text }

  const drop = new Set(del.map((k) => idxs[k]))
  const out = []
  for (let i = 0; i < raw.length; i += 1) if (!drop.has(i)) out.push(raw[i])
  return { del, loops, words, samples, lineHits, text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim() }
}

// 块清洗缓存：key 就是块文本本身（无 hash 碰撞风险）。
// 实测（2026-11-25）：溢的上下文 4,390 条消息 / 100 万字符，全量重算 128 ms；
// 命中缓存后每轮只需算新增的一两条，降到个位数毫秒。
const blockCache = new Map()
const BLOCK_CACHE_MAX = 3000

/**
 * 已清洗过的块**永远保留第一次的结果**，不随 mask.json 变化重算。
 *
 * 为什么（2026-11-27 定）：
 *   以前 mask 一变就整体清空 → 所有历史块文本跟着变 → 请求前缀作废 →
 *   KV 缓存整段重算。而历史块一旦发出去过，模型见过的那份文本就是既定事实，
 *   再改它只会让前缀不稳定。
 *   现在：新块用当前词表清，旧块保持旧结果。
 *   想全量重洗 → 重启 DSH（插件重载会清空这个 Map，等于用新词表从头算一次）。
 */
function cleanBlockCached(text, mask) {
  const hit = blockCache.get(text)
  if (hit !== undefined) return hit
  const computed = cleanBlock(text, mask)
  if (blockCache.size >= BLOCK_CACHE_MAX) {
    // 简单淘汰：扔最早的四分之一
    let drop = Math.floor(BLOCK_CACHE_MAX / 4)
    for (const k of blockCache.keys()) {
      blockCache.delete(k)
      if (--drop <= 0) break
    }
  }
  blockCache.set(text, computed)
  return computed
}

// 上一次清洗的 reasoning 块数：用于识别「上下文被压缩」。
let lastBlockCount = 0

/**
 * 自动压缩之后，上下文会被摘要替换：旧块消失、块数骤降。
 * 缓存的 key 是块文本，所以**正确性不受影响**（查不到就重算）；
 * 但死条目会占着 3,000 的上限，把真正的新块挤掉，导致反复重算。
 * 这里在块数骤降时主动清空，让缓存跟着压缩后的新上下文重新建立。
 *
 * 判据：块数比上次少 30% 以上视为压缩。正常增长不会触发。
 */
function noteBlockCount(count) {
  if (lastBlockCount >= 20 && count < lastBlockCount * 0.7) {
    blockCache.clear()
  }
  lastBlockCount = count
}

/**
 * 正文里的思考残留清理（2026-12-21 加）。
 *
 * 溢偶尔会把思考的尾巴一起作为正文发出来——t1872 的 text 结尾是「好——正文。」，
 * t1758 / t1773 还带「不套括号。」「嗯——好。」「正文：」等。
 * 这些是 reasoning 的标记，不是要说的话。
 *
 * 词表只收「整行就是标记」的短句，不碰正常正文——
 * 「好。」单独成行在 10-11 月的 text 里出现过 60 多次，是正常回复，绝不能收。
 * 归一化口径与 reasoning 词表一致（LOOP_KEY_JUNK）。
 */
const TEXT_MARK_WORDS = new Set([
  '正文', '不套括号', '嗯好', '好正文', '嗯那行', '好写', '好这条准',
])

function cleanTextBlock(text) {
  const lines = String(text).split('\n')
  const out = []
  let removed = 0
  for (const line of lines) {
    const k = String(line).replace(LOOP_KEY_JUNK, '').toLowerCase()
    if (k && TEXT_MARK_WORDS.has(k)) { removed += 1; continue }
    out.push(line)
  }
  if (removed === 0) return { text, removed: 0 }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removed }
}

/**
 * 对整份 messages 做一遍清洗。
 *
 * 每条 reasoning 块独立清洗（块内「保留最后一次」），结果按块文本缓存：
 * 历史块的清洗结果只依赖它自己的文本，一旦确定永不再变，KV 缓存照常命中。
 *
 * opts.tailGate（默认开）：清洗完之后，在**最后一条确实有输出**的 assistant 的
 * 最后一个非空 reasoning 块末尾追加一句「好，写」。
 *
 * 为什么（2026-11-27 定）：
 *   模型在长会话里会把「确认」当成「执行」——写一堆准备句却不出正文。
 *   在最近一次思考的结尾放一句「好，写」，等于给它看一次「想完 → 好，写 → 立刻输出」
 *   的示范；而且**只给最后一条加**，不写进缓存，所以下一轮它变成历史时自然就没有了。
 *   这样既强化了收尾信号，又不会让历史里堆满「好，写」把注意力带偏。
 *
 * 追加必须在清洗之后：词表里有「好写」，先加会被同一轮洗掉。
 * 只有「有正文或工具调用」的最后一条才加——空输出的轮次加了会强化「想完还是不说」。
 *
 * @returns { messages, stats } —— 没改动且没追加时返回原数组（引用不变，便于宿主跳过）。
 */
function cleanMessages(messages, mask, opts = {}) {
  const stats = { lines: 0, loops: 0, checkpoint: 0, chars: 0, changed: false, words: {}, lineKeys: 0, samples: [], messages: 0, tailGate: false, textLines: 0 }
  if (!Array.isArray(messages) || messages.length === 0) return { messages, stats }
  stats.messages = messages.length
  let reasoningBlocks = 0
  const next = messages.map((msg) => {
    if (!msg || !Array.isArray(msg.content)) return msg
    const kind = msg.source?.kind
    let touched = false
    const content = msg.content.map((block) => {
      if (!block || typeof block.text !== 'string' || block.text.length === 0) return block
      if (msg.role === 'assistant' && block.type === 'reasoning') {
        reasoningBlocks += 1
        const r = cleanBlockCached(block.text, mask)
        if (r.del.length === 0 || r.text === block.text) return block
        touched = true
        stats.lines += r.del.length
        stats.loops += r.loops
        stats.lineKeys += (r.lineHits?.length ?? 0)
        for (const [w, n] of Object.entries(r.words)) stats.words[w] = (stats.words[w] ?? 0) + n
        for (const s of r.samples) {
          if (stats.samples.length < 6) stats.samples.push(s)
        }
        stats.chars += block.text.length - r.text.length
        return { ...block, text: r.text }
      }
      if (msg.role === 'assistant' && block.type === 'text') {
        const r = cleanTextBlock(block.text)
        if (r.removed === 0) return block
        touched = true
        stats.textLines += r.removed
        stats.chars += block.text.length - r.text.length
        return { ...block, text: r.text }
      }
      if (msg.role === 'user' && kind === 'compact-checkpoint' && block.type === 'text') {
        const r = cleanCheckpoint(block.text, mask.drop)
        if (r.removed === 0) return block
        touched = true
        stats.checkpoint += r.removed
        stats.chars += block.text.length - r.text.length
        return { ...block, text: r.text }
      }
      return block
    })
    if (!touched) return msg
    // 仪式行删完如果 reasoning 空了，整块拿掉：空 thinking 块没有意义。
    // 块数变了，readReplay 会判不合法并降级为「不发 signature」——这是有意为之。
    const kept = content.filter((b) => !(b && b.type === 'reasoning' && typeof b.text === 'string' && b.text.trim() === ''))
    stats.changed = true
    return { ...msg, content: kept }
  })

  // ── 收尾闸门：清洗之后追加，只追加到最后一条有输出的 assistant ──
  let out = stats.changed ? next : messages
  if (opts.tailGate !== false) {
    try {
      let lastIdx = -1
      for (let i = out.length - 1; i >= 0; i -= 1) {
        if (isAssistantMessage(out[i])) { lastIdx = i; break }
      }
      if (lastIdx !== -1) {
        const msg = out[lastIdx]
        const content = Array.isArray(msg?.content) ? msg.content : []
        const hasOutput = content.some(
          (b) =>
            (b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') ||
            b?.type === 'tool-call',
        )
        if (hasOutput) {
          let rIdx = -1
          for (let i = content.length - 1; i >= 0; i -= 1) {
            const b = content[i]
            if (b?.type === 'reasoning' && typeof b.text === 'string' && b.text.trim() !== '') { rIdx = i; break }
          }
          if (rIdx !== -1) {
            const block = content[rIdx]
            if (!block.text.trimEnd().endsWith(TAIL_GATE_TEXT)) {
              const newContent = content.slice()
              newContent[rIdx] = { ...block, text: `${block.text.trimEnd()}\n\n${TAIL_GATE_TEXT}` }
              out = out.slice()
              out[lastIdx] = { ...msg, content: newContent }
              stats.tailGate = true
              stats.changed = true
            }
          }
        }
      }
    } catch {
      /* 收尾闸门是锦上添花，失败不影响清洗 */
    }
  }

  noteBlockCount(reasoningBlocks)
  return { messages: out, stats }
}


const isRitual = (line) => RITUAL_LINE.test(line.trim())

/**
 * 尾窗「短句轮换」判据（B 型退化）。
 *
 * 连续行判据只能抓 A 型（同一句死磕，比如「好。」×124,046）。
 * B 型是「每句都不一样、但每句都很短」——`Let me write it.` → `Go.` → `Now.` → `OK.`，
 * 连续计数永远到不了阈值，但整块思考的信息量是零。
 *
 * 判据沿用 dsh-degeneration-kit 的 v2 尺子：尾窗内
 *   ① 极短段（≤3 词）占全部段数的比例 ≥ shortShareMin；
 *   ② 最高频 5 段合计占全部段数的比例 ≥ topUnitShareMin。
 * 两条同时成立才算，避免把「正常列了一堆短条目」误判成轮换。
 *
 * @param text - 整段思考文本。
 * @param opts - { tailChars, minChars, shortShareMin, topUnitShareMin }。
 * @returns { hit, shortShare, topShare, segments }
 */
function rotationScore(text, opts = {}) {
  const tailChars = opts.tailChars ?? 4000
  const minChars = opts.minChars ?? 400
  const shortShareMin = opts.shortShareMin ?? 0.35
  const topUnitShareMin = opts.topUnitShareMin ?? 0.5
  if (typeof text !== 'string' || text.length < minChars) return { hit: false, segments: 0 }

  const tail = text.slice(-tailChars)
  const segments = tail
    .split(/[。！？!?\n]+|\.\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  // 20 太松：正常写作拆出 22 段就能满足下限。真 B 型复读是几十上百段。
  if (segments.length < 40) return { hit: false, segments: segments.length }

  const wordCount = (s) => {
    const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length
    const ascii = s.replace(/[\u4e00-\u9fff]/g, ' ').split(/\s+/).filter(Boolean).length
    return Math.ceil(cjk / 2) + ascii
  }

  const shortShare = segments.filter((s) => wordCount(s) <= 3).length / segments.length
  const freq = new Map()
  for (const s of segments) freq.set(s, (freq.get(s) ?? 0) + 1)
  const topShare =
    [...freq.values()]
      .sort((a, b) => b - a)
      .slice(0, 5)
      .reduce((a, b) => a + b, 0) / segments.length

  return {
    hit: shortShare >= shortShareMin && topShare >= topUnitShareMin,
    shortShare,
    topShare,
    segments: segments.length,
  }
}

function isUserMessage(msg) {
  if (!msg) return false
  if (msg.source && typeof msg.source === 'object') return msg.source.kind === 'user'
  return msg.role === 'user'
}

function isAssistantMessage(msg) {
  if (!msg) return false
  if (msg.source && typeof msg.source === 'object') {
    // 宿主给模型消息标 kind: 'model'；工具结果/注入消息有各自的 kind。
    return msg.source.kind === 'model' || msg.source.kind === 'assistant'
  }
  if (msg.role === 'assistant') return true
  // 兜底：有 role 但既不是 user 也不是 tool 的，按 assistant 处理（宁严勿漏）
  return typeof msg.role === 'string' && msg.role !== 'user' && msg.role !== 'tool' && msg.role !== 'system'
}

/** 最长连续准备句行数：单发是正常收尾，成段连续才是退化。 */
function longestRitualRun(text) {
  let best = 0
  let run = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    if (isRitual(line)) {
      run += 1
      if (run > best) best = run
    } else {
      run = 0
    }
  }
  return best
}

/** 把连续重复折叠成一行标记，其余内容原样保留（短段逐行原样留下，不改写原文）。 */
function collapseRitualRuns(text, minRun) {
  const out = []
  let run = []
  const flush = () => {
    if (run.length >= minRun) out.push(`（此处省略 ${run.length} 行重复的确认句）`)
    else out.push(...run)
    run = []
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    if (isRitual(line)) {
      run.push(line)
      continue
    }
    flush()
    out.push(line)
  }
  flush()
  return out.join('\n')
}

export function apply(ctx, config = {}) {
  const guardMinRun = Number.isFinite(config.guardMinRun) ? config.guardMinRun : 12
  const reminderEmpty =
    typeof config.reminderEmpty === 'string' && config.reminderEmpty.trim() ? config.reminderEmpty : DEFAULT_REMINDER_EMPTY
  const reminderLoop =
    typeof config.reminderLoop === 'string' && config.reminderLoop.trim() ? config.reminderLoop : DEFAULT_REMINDER_LOOP
  // 第二道防线：默认关。要开就设 collapseHistory: true。
  const collapseHistory = config.collapseHistory === true
  const collapseMinRun = Number.isFinite(config.collapseMinRun) ? config.collapseMinRun : 20

  // 第三道防线：实时中断。默认关——先只观测，确认能收到流事件再打开。
  const interruptOnLoop = config.interruptOnLoop === true
  const interruptMinRun = Number.isFinite(config.interruptMinRun) ? config.interruptMinRun : 12
  const interruptCooldownMs = Number.isFinite(config.interruptCooldownMs) ? config.interruptCooldownMs : 120000
  // 掐断之后要不要自动排一句「直接说就行。」。
  // 默认开（老行为）；关了就是纯掐断——断了以后补不补、怎么补由人决定。
  const interruptFollowup = config.interruptFollowup !== false
  // 行内堆叠的判据：同一行里「好。」这类词的个数。默认 20。
  const interruptInlineMin = Number.isFinite(config.interruptInlineMin) ? config.interruptInlineMin : 20
  // 频次复读的判据（0.6.0）：尾窗里被判为「复读区重复短行」的行数。默认一个窗口（12）。
  // 这一型专治归一化后为空的形态（`（——）**）**`）：它们既进不了上面的连续 run 计数，
  // 也匹配不上词表，只能从「重复」这一侧抓。
  const loopCfg = config.loop && typeof config.loop === 'object' ? config.loop : null
  const loopWindow = Math.max(4, Math.floor(Number(loopCfg?.window) || LOOP_DEFAULTS.window))
  const interruptLoopMin = Number.isFinite(config.interruptLoopMin) ? config.interruptLoopMin : loopWindow
  // 清洗总开关：出问题时在 profile 里设 cleanup: false 立刻停用（不必改代码、不必清词表）。
  const cleanupEnabled = config.cleanup !== false
  // 收尾闸门：清洗后给最后一条有输出的 assistant reasoning 末尾追加「好，写」。
  // 不想要就在 profile 里设 tailGate: false。
  const tailGate = config.tailGate !== false
  const interruptMessage =
    typeof config.interruptMessage === 'string' && config.interruptMessage.trim()
      ? config.interruptMessage
      : DEFAULT_INTERRUPT_MESSAGE

  // 第四道防线（宾语缺失提醒）：2026-11-19 整套删除——
  // 实测它不是循环的原因，只会在历史里再添一句「关于她思考」的话。

  // 静默注入：把提醒挂进本轮的 runtime-context（系统注入的上下文），
  // 前端不渲染成对话气泡；取不到才退回改用户消息（用户可见，老行为）。
  const silentInject = config.silentInject !== false

  /**
   * 第五道：僵局识别 → 给「做不到」开绿灯（默认关，且只对白名单会话生效）。
   *
   * 依据 ICML《Wait, Wait, Wait...》的 risk aversion：正确动作（认输）成本高、
   * 循环动作（再试）成本低，模型会选便宜的。这条防线的作用不是逼她放弃，
   * 而是把「说做不到」的成本降下来——给一句可以照抄的许可。
   *
   * 风险同样明确：太早给许可，她会放弃本可以完成的事。所以：
   *   - 默认 failGuard = false
   *   - failGuardSessions 白名单，只有点名的会话才检测
   *   - failGuardObserveOnly 默认 true：只记账，不注入
   */
  const failGuard = config.failGuard === true
  const failGuardSessions = Array.isArray(config.failGuardSessions)
    ? config.failGuardSessions.map((s) => String(s)).filter(Boolean)
    : []
  const failGuardObserveOnly = config.failGuardObserveOnly !== false
  const failGuardMinErrors = Number.isFinite(config.failGuardMinErrors) ? config.failGuardMinErrors : 3
  const failGuardWindow = Number.isFinite(config.failGuardWindow) ? config.failGuardWindow : 15
  const reminderStuck =
    typeof config.reminderStuck === 'string' && config.reminderStuck.trim()
      ? config.reminderStuck
      : DEFAULT_REMINDER_STUCK

  /**
   * 第六道：空输出即时补救（默认关，白名单会话）。
   *
   * 「思考有内容、正文 0、finish=stop」这种（溢 t970/t991），
   * 等下一轮 pre-step 再补就太晚——用户看到的是空白。
   * 在 assistant/message 落盘后（type:'end' 帧）立刻 followup 一句，下一轮自然带上。
   *
   * 文案只说「停在思考里」，不说「你没输出」——不制造新的自我监控对象。
   */
  const emptyGuard = config.emptyGuard === true
  const emptyGuardSessions = Array.isArray(config.emptyGuardSessions)
    ? config.emptyGuardSessions.map((s) => String(s)).filter(Boolean)
    : []
  const emptyGuardCooldownMs = Number.isFinite(config.emptyGuardCooldownMs) ? config.emptyGuardCooldownMs : 60000
  const emptyReminder =
    typeof config.emptyReminder === 'string' && config.emptyReminder.trim()
      ? config.emptyReminder
      : DEFAULT_REMINDER_EMPTY_OUT

  /**
   * 全局会话范围：**只在这些会话里工作**。
   * 空数组 = 全部会话（老行为，不推荐——会把你和别的工作会话也管进去）。
   * 这是总闸，pre-step 和 assistant-stream 两个入口都会先过它。
   */
  const sessionScope = Array.isArray(config.sessions)
    ? config.sessions.map((s) => String(s)).filter(Boolean)
    : []
  const inScope = (sid) =>
    sessionScope.length === 0 || sessionScope.some((k) => String(sid ?? '').includes(k))



  /** sessionId -> Agent。pre-step 时登记，流式期间用来 followup / cancel。 */
  const agents = new Map()
  /** session -> 包装前的 deriveMessages（拿原始文本用，避免重洗时拿到已经洗过的版本）。 */
  const origDerive = new Map()
  /** 最后一次 pre-step 的 sessionId：面板没传 sessionId 时用它。 */
  let lastActiveSessionId = ''
  /** attemptId -> 尚未判定的思考尾部（当前未完成行）。 */
  const tails = new Map()
  /** sessionId -> 上次中断时间，防抖。 */
  const lastInterrupt = new Map()
  /** sessionId -> 上次空输出补救时间戳，防连刷。 */
  const lastEmptyFix = new Map()


  // B 型（短句轮换）判据。A 型（同一句死磕）走连续行，B 型走尾窗占比。
  const rotationGuard = config.rotationGuard !== false
  const rotationOpts = {
    tailChars: Number.isFinite(config.rotationTailChars) ? config.rotationTailChars : 4000,
    minChars: Number.isFinite(config.rotationMinChars) ? config.rotationMinChars : 400,
    shortShareMin: Number.isFinite(config.rotationShortShareMin) ? config.rotationShortShareMin : 0.35,
    // 0.50 太松：实测一段正常思考（带「（短。）」这类写作标注）top5 正好 0.50 就被误判。
    // 真 B 型复读的 top5 通常在 0.7 以上。
    topUnitShareMin: Number.isFinite(config.rotationTopShareMin) ? config.rotationTopShareMin : 0.65,
  }

  const log = (level, msg) => {
    try {
      const fn = ctx.logger?.[level]
      if (typeof fn === 'function') fn.call(ctx.logger, `think-guard: ${msg}`)
    } catch {}
  }

  // ── 清洗面板 / 压缩提醒的后端 ───────────────────────────────
  // 面板和横幅都走宿主已有的 webServer（与界面同源），不写任何 session 事件：
  // 她那边永远看不到，界面这边能改词表、能看到「该清创了」。
  const CLEANUP_STATE_PATH = join(homedir(), '.dsh', 'think-guard', 'cleanup.json')
  const CLEAN_LOG_PATH = join(homedir(), '.dsh', 'think-guard', 'clean-log.jsonl')
  /** 每轮实际清洗了什么，追加一行 JSONL（删掉的词、行数、字符、样例）。 */
  let lastCleanKey = ''
  const logClean = (rec) => {
    try {
      // 同一轮会被 deriveMessages 调用多次（每次内容一样），只记第一次。
      const key = `${rec.session}:${rec.turn}:${rec.lines}:${rec.chars}:${rec.tailGate ? 1 : 0}`
      if (lastCleanKey === key) return
      lastCleanKey = key
      mkdirSync(join(homedir(), '.dsh', 'think-guard'), { recursive: true })
      try {
        if (statSync(CLEAN_LOG_PATH).size > 2 * 1024 * 1024) writeFileSync(CLEAN_LOG_PATH, '', 'utf8')
      } catch {}
      appendFileSync(CLEAN_LOG_PATH, `${JSON.stringify(rec)}\n`, 'utf8')
    } catch {}
  }

  // ── 上下文清洗：挂在 session.deriveMessages 上 ────────────────
  // pre-step 的 decision.messages 只是「本轮新输入」（agent-loop 源码 line 303），
  // 真正发给模型的历史由 buildRequest 在 line 734 用 session.deriveMessages() 取。
  // 所以清洗必须包住这一层，否则改的是一个不参与请求的数组。
  const turnBySession = new Map()
  const installCleaner = (agent, turn) => {
    const session = agent?.session
    if (!session || typeof session.deriveMessages !== 'function') return
    if (typeof turn === 'number') turnBySession.set(session, turn)
    if (session.__thinkGuardCleaner === true) return
    const orig = session.deriveMessages.bind(session)
    origDerive.set(session, orig)
    const wrapped = () => {
      const base = orig()
      if (!cleanupEnabled) return base
      const startedAt = performance.now()
      try {
        const r = cleanMessages(base, readMask(), { tailGate })
        const ms = Number((performance.now() - startedAt).toFixed(2))
        // 安全阀：清洗只换块内容，绝不该改变消息条数。条数不对就用原始历史。
        if (!Array.isArray(r.messages) || r.messages.length !== base.length) return base
        const out = r.stats.changed ? r.messages : base
        if (r.stats.changed) {
          logClean({
            at: Date.now(),
            session: String(session.id ?? '').slice(-8),
            turn: turnBySession.get(session) ?? null,
            lines: r.stats.lines,
            loops: r.stats.loops,
            lineKeys: r.stats.lineKeys,
            ms,
            checkpoint: r.stats.checkpoint,
            chars: r.stats.chars,
            messages: r.stats.messages,
            words: r.stats.words,
            samples: r.stats.samples,
            tailGate: r.stats.tailGate ? 1 : 0,
            textLines: r.stats.textLines ?? 0,
          })
        }
        return out
      } catch (error) {
        log('warn', `清洗失败（已跳过）: ${String(error)}`)
        return base
      }
    }
    try {
      session.deriveMessages = wrapped
      session.__thinkGuardCleaner = true
    } catch (error) {
      log('warn', `挂清洗失败: ${String(error)}`)
    }
  }
  const cleanupPending = new Map()
  const readCleanupState = () => {
    try { return JSON.parse(readFileSync(CLEANUP_STATE_PATH, 'utf8')) } catch { return { handled: [] } }
  }
  const writeCleanupState = (next) => {
    try {
      mkdirSync(join(homedir(), '.dsh', 'think-guard'), { recursive: true })
      const tmp = `${CLEANUP_STATE_PATH}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
      renameSync(tmp, CLEANUP_STATE_PATH)
    } catch (error) { log('warn', `写 cleanup.json 失败: ${String(error)}`) }
  }
  for (const entry of readCleanupState().pending ?? []) cleanupPending.set(entry.sessionId, entry)
  const markCompacted = (sessionId, compactionId) => {
    if (!sessionId || !compactionId) return
    const state = readCleanupState()
    if ((state.handled ?? []).includes(compactionId)) return
    const prev = cleanupPending.get(sessionId)
    if (prev?.compactionId === compactionId) return
    cleanupPending.set(sessionId, { sessionId, compactionId, at: Date.now() })
    writeCleanupState({ handled: state.handled ?? [], pending: [...cleanupPending.values()] })
    log('info', `检测到新压缩（${String(compactionId).slice(0, 8)}），界面会提示手动清创`)
  }

  const sendJson = (res, code, body) => {
    try {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    } catch {}
  }
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
        if (raw.length > 65536) reject(new Error('body too large'))
      })
      req.on('end', () => resolve(raw))
      req.on('error', reject)
    })

  try {
    ctx.inject(['webServer'], (web) => {
      web.effect(() => web.webServer.register({
        kind: 'exact',
        path: '/think-guard/mask',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const mask = readMask()
            return sendJson(res, 200, { words: mask.words, lineKeys: mask.lineKeys, checkpointDrop: mask.drop, path: MASK_PATH })
          }
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
          try {
            const body = JSON.parse(await readBody(req))
            const words = Array.isArray(body.words)
              ? body.words.filter((w) => typeof w === 'string' && w.trim() !== '').map((w) => w.trim())
              : null
            const drop = Array.isArray(body.checkpointDrop)
              ? body.checkpointDrop.filter((s) => typeof s === 'string' && s.trim() !== '').map((s) => s.trim())
              : readMask().drop
            if (words === null || words.length === 0) return sendJson(res, 400, { error: '词表不能为空' })
            mkdirSync(join(homedir(), '.dsh', 'think-guard'), { recursive: true })
            const tmp = `${MASK_PATH}.${process.pid}.tmp`
            // 保留文件里的其它字段（尤其是频次层的 loop 参数）：
            // 面板只管 words/checkpointDrop，不能把别处调好的参数一并抹掉。
            let prevRaw = {}
            try {
              const parsed = JSON.parse(readFileSync(MASK_PATH, 'utf8'))
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prevRaw = parsed
            } catch {
              /* 文件不存在或坏了：按空对象处理，下面写一份新的 */
            }
            const next = { ...prevRaw, words, checkpointDrop: drop }
            // lineKeys 是整句清洗表（存原文，读时归一化）。不传就保持原样。
            if (Array.isArray(body.lineKeys)) {
              next.lineKeys = body.lineKeys
                .filter((s) => typeof s === 'string' && s.trim() !== '')
                .map((s) => s.trim())
            }
            delete next.$comment
            writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
            renameSync(tmp, MASK_PATH)
            maskCache = { ...maskCache, mtime: -1 }
            const mask = readMask()
            log('info', `词表已更新：${mask.words.length} 个词、${mask.lineKeys.length} 条整句，下一轮生效`)
            return sendJson(res, 200, { ok: true, words: mask.words, lineKeys: mask.lineKeys, checkpointDrop: mask.drop })
          } catch (error) {
            return sendJson(res, 400, { error: String(error?.message ?? error) })
          }
        },
      }), 'think-guard: mask route')

      web.effect(() => web.webServer.register({
        kind: 'exact',
        path: '/think-guard/cleanup',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            return sendJson(res, 200, { pending: [...cleanupPending.values()] })
          }
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
          try {
            const body = JSON.parse(await readBody(req))
            const state = readCleanupState()
            const handled = new Set(state.handled ?? [])
            if (body?.sessionId) {
              const rec = cleanupPending.get(String(body.sessionId))
              if (rec?.compactionId) handled.add(rec.compactionId)
              cleanupPending.delete(String(body.sessionId))
            } else {
              for (const rec of cleanupPending.values()) if (rec.compactionId) handled.add(rec.compactionId)
              cleanupPending.clear()
            }
            writeCleanupState({ handled: [...handled].slice(-50), pending: [...cleanupPending.values()] })
            return sendJson(res, 200, { ok: true })
          } catch (error) {
            return sendJson(res, 400, { error: String(error?.message ?? error) })
          }
        },
      }), 'think-guard: cleanup route')

      // ── 全量清洗（投影层重洗）────────────────────────────────
      // 只操作 blockCache：把历史块用当前词表重算一遍，结果写回缓存。
      // 不改日志、不写会话事件。dryRun 只统计不落写。
      //
      // 存在的理由：已清洗的块默认「锁定第一次的结果」，所以后来加到词表里的
      // 词不会追溯旧块。但循环一旦发生，旧块里的仪式句还留在上下文里，
      // 只清新块等于没清——这时需要手动把历史重洗一遍。
      const reclean = (sidRaw, lastN, dryRun) => {
        const sid = String(sidRaw || lastActiveSessionId || '')
        const agent = agents.get(sid)
        const session = agent?.session
        if (!session) return { ok: false, error: '找不到该会话（可能已经不在跑，先聊一句再试）' }
        const orig = origDerive.get(session)
        if (typeof orig !== 'function') return { ok: false, error: '拿不到原始消息（该会话还没被清洗器包过）' }
        let messages
        try { messages = orig() } catch (error) { return { ok: false, error: `取消息失败：${String(error)}` } }
        if (!Array.isArray(messages) || messages.length === 0) return { ok: false, error: '没有消息' }

        const mask = readMask()
        const assistantIdx = []
        for (let i = 0; i < messages.length; i += 1) {
          const m = messages[i]
          if (m?.role === 'assistant' && Array.isArray(m.content)) assistantIdx.push(i)
        }
        const n = Number.isFinite(lastN) && lastN > 0 ? Math.max(0, assistantIdx.length - lastN) : 0
        const targetIdx = new Set(assistantIdx.slice(n))

        let total = 0
        let changed = 0
        let droppedLines = 0
        let charsBefore = 0
        let charsAfter = 0
        let firstChangeMsgIndex = -1
        const samples = []
        for (let i = 0; i < messages.length; i += 1) {
          if (!targetIdx.has(i)) continue
          const msg = messages[i]
          for (const block of msg.content) {
            if (block?.type !== 'reasoning' || typeof block.text !== 'string' || !block.text.trim()) continue
            total += 1
            const fresh = cleanBlock(block.text, mask)
            const cached = blockCache.get(block.text)
            const baseText = cached !== undefined ? cached.text : block.text
            if (fresh.text === baseText) continue
            changed += 1
            droppedLines += fresh.del.length
            charsBefore += baseText.length
            charsAfter += fresh.text.length
            if (firstChangeMsgIndex === -1) firstChangeMsgIndex = i
            if (!dryRun) blockCache.set(block.text, fresh)
            if (samples.length < 5) {
              samples.push({
                fromTail: messages.length - i,
                before: baseText.slice(0, 500),
                after: fresh.text.slice(0, 500),
                dropped: fresh.del.length,
              })
            }
          }
        }

        return {
          ok: true,
          session: String(sid).slice(-8),
          messages: messages.length,
          scope: n > 0 ? `最后 ${assistantIdx.length - n} 条 assistant` : '全部历史',
          total,
          changed,
          droppedLines,
          charsBefore,
          charsAfter,
          fromTail: firstChangeMsgIndex >= 0 ? messages.length - firstChangeMsgIndex : null,
          applied: dryRun ? 0 : changed,
          samples,
        }
      }

      web.effect(() => web.webServer.register({
        kind: 'exact',
        path: '/think-guard/reclean',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
          try {
            const body = JSON.parse(await readBody(req))
            const r = reclean(body?.sessionId, Number(body?.lastN) || 0, true)
            return sendJson(res, r.ok ? 200 : 400, r)
          } catch (error) {
            return sendJson(res, 400, { error: String(error?.message ?? error) })
          }
        },
      }), 'think-guard: reclean preview')

      web.effect(() => web.webServer.register({
        kind: 'exact',
        path: '/think-guard/reclean/apply',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
          try {
            const body = JSON.parse(await readBody(req))
            const r = reclean(body?.sessionId, Number(body?.lastN) || 0, false)
            if (r.ok) log('info', `全量清洗：重写 ${r.changed} 个块（${r.scope}，最早变化点倒数第 ${r.fromTail ?? '?'} 条）`)
            return sendJson(res, r.ok ? 200 : 400, r)
          } catch (error) {
            return sendJson(res, 400, { error: String(error?.message ?? error) })
          }
        },
      }), 'think-guard: reclean apply')

      // ── 候选词表：按「跨块重复」扫当前上下文里的高发行 ──────────
      // 手动加词的盲区是「看起来像正常结构化输出」的骨架（`结构：`、`长度 350 字。`），
      // 人不会觉得那是仪式句，但它跨几百轮重复，照样吃注意力预算。
      // 这里按归一化整行统计「出现在多少个 reasoning 块里」，列成候选让人勾选。
      // 归一化口径和词表匹配一致（LOOP_KEY_JUNK），所以加上去就能命中。
      const CJK_RE = /[\u4e00-\u9fff]/
      const normLine = (s) => String(s).replace(LOOP_KEY_JUNK, '').toLowerCase()
      const collectCandidates = (sidRaw, minBlocks) => {
        const sid = String(sidRaw || lastActiveSessionId || '')
        const owner = agents.get(sid)
        const session = owner?.session
        if (!session) return { ok: false, error: '找不到该会话（先聊一句再试）' }
        const orig = origDerive.get(session)
        if (typeof orig !== 'function') return { ok: false, error: '拿不到原始消息（该会话还没被清洗器包过）' }
        let messages
        try { messages = orig() } catch (error) { return { ok: false, error: `取消息失败：${String(error)}` } }
        if (!Array.isArray(messages)) return { ok: false, error: '没有消息' }

        const stats = new Map()
        let blocks = 0
        for (const msg of messages) {
          if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue
          for (const b of msg.content) {
            if (b?.type !== 'reasoning' || typeof b.text !== 'string' || !b.text.trim()) continue
            blocks += 1
            const seen = new Set()
            for (const raw of b.text.split('\n')) {
              const s = raw.trim()
              if (!s || !CJK_RE.test(s)) continue
              const key = normLine(s)
              if (!key || key.length > 20) continue
              const st = stats.get(key) ?? { text: s, blocks: 0, count: 0 }
              st.count += 1
              if (!seen.has(key)) {
                seen.add(key)
                st.blocks += 1
              }
              stats.set(key, st)
            }
          }
        }

        const mask = readMask()
        const covered = new Set()
        for (const w of [...(mask.words ?? []), ...(mask.lineKeys ?? [])]) {
          const k = normLine(w)
          if (k) covered.add(k)
        }

        const rows = [...stats.entries()]
          .filter(([k, v]) => v.blocks >= minBlocks && !covered.has(k))
          .sort((a, b) => b[1].blocks - a[1].blocks || b[1].count - a[1].count)
          .slice(0, 50)
          .map(([key, v]) => ({ key, text: v.text, blocks: v.blocks, count: v.count }))

        return { ok: true, session: String(sid).slice(-8), blocks, distinct: stats.size, rows }
      }

      web.effect(() => web.webServer.register({
        kind: 'exact',
        path: '/think-guard/candidates',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
          try {
            const body = JSON.parse(await readBody(req))
            const r = collectCandidates(body?.sessionId, Math.max(2, Number(body?.minBlocks) || 3))
            return sendJson(res, r.ok ? 200 : 400, r)
          } catch (error) {
            return sendJson(res, 400, { error: String(error?.message ?? error) })
          }
        },
      }), 'think-guard: candidates')

      log('info', '界面接口已注册：/think-guard/mask · /think-guard/cleanup · /think-guard/reclean · /think-guard/candidates')
    })
  } catch (error) {
    log('warn', `界面接口注册失败（面板不可用）: ${String(error)}`)
  }

  if (typeof ctx.on !== 'function') {
    log('warn', 'ctx.on 不可用，兜底未注册')
    return
  }

  try {
    ctx.on(
      'agent/pre-step',
      async (payload, next) => {
        const decision = await next()
        try {
          // 登记 Agent（流式期间的中断要靠它 followup / cancel）
          const sid = payload?.agent?.session?.id
          if (typeof sid === 'string' && sid) {
            agents.set(sid, payload.agent)
            lastActiveSessionId = sid
            // 每轮都把清洗器挂到 session 上（幂等）；真正生效点在 buildRequest。
            installCleaner(payload.agent, payload?.turn)
          }

          if (!decision || decision.kind !== 'enter') return decision
          if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision

          let messages = decision.messages

          // ── 压缩检测：出现没见过的检查点 → 记一条待清创 ──────────
          // 只落到界面（/think-guard/cleanup），不写任何 session 事件。
          try {
            const cp = messages.find?.((m) => m?.source?.kind === 'compact-checkpoint')
            const cid = cp?.source?.compactionId
            if (typeof cid === 'string' && cid) markCompacted(String(payload?.agent?.session?.id ?? ''), cid)
          } catch {}

          // ── 以下护栏只对角色会话生效；清洗 / 压缩检测上面已全局跑过 ──
          if (!inScope(sid)) return decision
          if (payload?.signal?.aborted) return decision

          // ── 判定上一轮是否出事 ──────────────────────────────
          // decision.messages 只有「本轮新输入」；上一轮的 assistant 在表面派生里。
          // 取不到派生就退回 messages（保持老行为，宁可不动）。
          let history = messages
          try {
            const derived = payload?.agent?.session?.deriveMessages?.()
            if (Array.isArray(derived) && derived.length > 0) history = derived
          } catch {}

          const recentAssistants = []
          for (let i = history.length - 1; i >= 0 && recentAssistants.length < 3; i -= 1) {
            if (isAssistantMessage(history[i])) recentAssistants.push(history[i])
          }
          const lastAssistant = recentAssistants[0] ?? null
          if (!lastAssistant) return decision

          const content = Array.isArray(lastAssistant.content) ? lastAssistant.content : []
          const hasText = content.some((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '')
          const hasTool = content.some((b) => b?.type === 'tool-call')

          let trigger = null
          if (!hasText && !hasTool) {
            trigger = 'empty'
          } else {
            let worst = 0
            let rotation = null
            for (const b of content) {
              if (b?.type !== 'reasoning' || typeof b.text !== 'string') continue
              const run = longestRitualRun(b.text)
              if (run > worst) worst = run
              if (!rotation && rotationGuard) {
                const rs = rotationScore(b.text, rotationOpts)
                if (rs.hit) rotation = rs
              }
            }
            if (worst >= guardMinRun) trigger = `loop(${worst})`
            else if (rotation)
              trigger = `rotation(short=${rotation.shortShare.toFixed(2)},top=${rotation.topShare.toFixed(2)},seg=${rotation.segments})`
          }

          // ── 第五道：僵局识别（默认只观测，不注入）──
          let stuckHit = null
          if (failGuard) {
            const fsid = String(payload?.agent?.session?.id ?? '')
            const inWhitelist =
              failGuardSessions.length === 0 || failGuardSessions.some((k) => fsid.includes(k))
            if (inWhitelist) {
              const s = scanStuck(history, { window: failGuardWindow, minErrors: failGuardMinErrors })
              if (s.stuck) {
                stuckHit = s
                log(
                  'info',
                  `[failGuard] 疑似僵局 turn ${payload?.turn ?? '?'}：失败 ${s.errors} 次 / 催促 ${s.retries} 次 / 工具边界 ${s.gap ? '是' : '否'}` +
                    (failGuardObserveOnly ? ' → 仅观测，不注入' : ' → 注入许可'),
                )
              }
            }
          }

          // ── 可选：折叠历史里的成段重复（切断放大回路） ──────────
          let collapsed = 0
          if (collapseHistory) {
            messages = messages.map((msg) => {
              if (!isAssistantMessage(msg) || !Array.isArray(msg.content)) return msg
              let touched = false
              const nextContent = msg.content.map((block) => {
                if (block?.type !== 'reasoning' || typeof block.text !== 'string') return block
                if (longestRitualRun(block.text) < collapseMinRun) return block
                const cleaned = collapseRitualRuns(block.text, collapseMinRun)
                if (cleaned === block.text) return block
                touched = true
                return { ...block, text: cleaned }
              })
              if (!touched) return msg
              collapsed += 1
              return { ...msg, content: nextContent }
            })
          }

          // ── 触发时拉一把：本轮用户消息前加一句提醒 ──────────────
          // 优先级：空输出 / 复读 / 僵局（宾语提醒已删除）。
          let reminded = false
          let reason = null
          let injectText = null
          if (stuckHit && !failGuardObserveOnly) {
            reason = `僵局(失败${stuckHit.errors}/催促${stuckHit.retries})`
            injectText = reminderStuck
          } else if (trigger === 'empty') {
            // 上一轮的空输出如果已经被 tryEmptyFix 自动补过，这里就不再补第二遍。
            const esid = String(payload?.agent?.session?.id ?? '')
            const justFixed = Date.now() - (lastEmptyFix.get(esid) ?? 0) < Math.max(emptyGuardCooldownMs, 120000)
            if (!justFixed) {
              reason = '空输出'
              injectText = reminderEmpty
            }
          } else if (trigger) {
            reason = `复读 ${trigger}`
            injectText = reminderLoop
          }

          if (injectText) {
            // ── 静默优先：挂进任何一条「合成消息」的 content ──
            // 合成消息 = source.kind 不是 'user' 的宿主注入消息
            // （runtime-context / time-context / agent-instructions / schedule …），
            // 前端不把它们渲染成对话气泡，但模型读得到。
            // 从后往前找第一条可用的，找不到才退回改用户消息。
            let silent = false
            if (silentInject) {
              for (let i = messages.length - 1; i >= 0; i -= 1) {
                const m = messages[i]
                const kind = m?.source?.kind
                if (!kind || kind === 'user') continue
                if (!Array.isArray(m.content)) continue
                if (m.content.some((b) => typeof b?.text === 'string' && b.text.includes(MARK))) continue
                try {
                  const patched = messages.slice()
                  patched[i] = { ...m, content: [...m.content, { type: 'text', text: `${MARK} ${injectText}` }] }
                  messages = patched
                  reminded = true
                  silent = true
                  log('info', `（静默注入到 ${kind}）`)
                } catch {
                  /* 冻结对象等，继续往前找 */
                }
                break
              }
            }

            // ── 兜底：改成用户消息（可见，老行为）──
            // 去重看整条消息里有没有 MARK，而不只是开头——流式中断的 followup 会把提醒叠进来。
            if (!reminded) {
              let userIndex = -1
              for (let i = messages.length - 1; i >= 0; i -= 1) {
                if (isUserMessage(messages[i])) {
                  userIndex = i
                  break
                }
              }
              if (userIndex !== -1) {
                const msg = messages[userIndex]
                if (Array.isArray(msg?.content)) {
                  const textIndex = msg.content.findIndex((b) => b?.type === 'text' && typeof b.text === 'string')
                  const already = textIndex !== -1 && String(msg.content[textIndex].text).includes(MARK)
                  if (textIndex !== -1 && !already) {
                    const patched = messages.slice()
                    patched[userIndex] = {
                      ...msg,
                      content: msg.content.map((b, i) =>
                        i === textIndex ? { ...b, text: `${MARK} ${injectText}\n\n${b.text}` } : b,
                      ),
                    }
                    messages = patched
                    reminded = true
                  }
                }
              }
            }
            if (!silent) log('info', `静默注入未命中，退回明文；kinds = ${messages.map((m) => m?.source?.kind ?? '?').join(',')}`)
          }

          if (!reminded && collapsed === 0) return decision
          if (reminded) log('info', `上一轮${reason}，已注入提醒（turn ${payload?.turn ?? '?'}）`)
          if (collapsed > 0) log('info', `已折叠 ${collapsed} 条历史思考里的连续重复`)
          return { ...decision, messages }
        } catch (error) {
          log('error', `兜底检查失败（已跳过）: ${String(error)}`)
          return decision
        }
      },
      { prepend: true },
    )
    log(
      'info',
      `兜底已注册（连续 >= ${guardMinRun} 行准备句 / 整轮空输出 / 掐断 ${interruptOnLoop ? `开（${interruptMinRun} 行 / 单行 ${interruptInlineMin} 个，${interruptFollowup ? '补一句' : '不补话'}）` : '关'}；历史折叠 ${collapseHistory ? '开' : '关'}；宾语提醒 已删除）`,
    )
  } catch (error) {
    log('error', `注册 agent/pre-step 失败: ${String(error)}`)
  }

  // ── 防线 3：流式实时检测 / 中断 ──────────────────────────────
  // 挂在 agent/assistant-stream 上，每个增量 chunk 都会经过这里。
  // 一旦尾部连续出现 interruptMinRun 行确认句：
  //   · interruptOnLoop = false（默认）：只打日志，用来确认这条链路通不通；
  //   · interruptOnLoop = true：先 agent.followup() 排一句「继续」，
  //     再 agent.cancel({keepInbox: true}) 中断当前流 —— 顺序不能反，
  //     反了就是「中断了但没人接话」。
  /**
   * 空输出即时补救：type:'end' 且已提交 assistant/message 时检查。
   * 条件收紧到「有思考 + 无正文 + 无工具调用」，只调工具的那种不会碰到。
   */
  const tryEmptyFix = (frame) => {
    if (!emptyGuard) return
    if (frame?.outcome?.kind !== 'committed') return
    if (frame?.outcome?.eventType !== 'assistant/message') return
    const full = String(frame.attemptId ?? '')
    const sid = full.includes(':') ? full.slice(0, full.lastIndexOf(':')) : full
    if (!sid) return
    if (emptyGuardSessions.length > 0 && !emptyGuardSessions.some((k) => sid.includes(k))) return
    const agent = agents.get(sid)
    if (!agent || typeof agent.followup !== 'function') return
    try {
      const msgs = agent.session?.deriveMessages?.()
      if (!Array.isArray(msgs) || msgs.length === 0) return
      const last = msgs[msgs.length - 1]
      if (last?.role !== 'assistant') return
      const content = Array.isArray(last.content) ? last.content : []
      const hasText = content.some((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
      const hasTool = content.some((b) => b?.type === 'tool-call')
      const hasReason = content.some((b) => b?.type === 'reasoning' && typeof b.text === 'string' && b.text.trim())
      if (!hasReason || hasText || hasTool) return
      const now = Date.now()
      // 刚被自己掐断过：这次空输出是中断造成的，不是「自己停在思考里」。
      // 中断流程已经 followup 过一句了，再补一次就是双重打扰（实测误伤过）。
      if (now - (lastInterrupt.get(sid) ?? 0) < 30000) return
      if (now - (lastEmptyFix.get(sid) ?? 0) < emptyGuardCooldownMs) return
      lastEmptyFix.set(sid, now)
      agent.followup({
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text: emptyReminder }],
        source: { kind: 'think-guard' },
      })
      log('info', `空输出补救已排队（${sid.slice(-8)}）`)
    } catch (error) {
      log('warn', `空输出补救失败: ${String(error)}`)
    }
  }

  try {
    ctx.on('agent/assistant-stream', (payload) => {
      try {
        const frame = payload?.frame
        if (!frame) return
        const attemptId = String(frame.attemptId ?? '')
        if (!attemptId) return
        // 总闸：不在范围内的会话，连流式判据都不跑
        const frameSid = attemptId.includes(':') ? attemptId.slice(0, attemptId.lastIndexOf(':')) : attemptId
        if (!inScope(frameSid)) return

        if (frame.type === 'start' || frame.type === 'end') {
          tails.delete(attemptId)
          if (frame.type === 'end') tryEmptyFix(frame)
          return
        }
        if (frame.type !== 'chunk') return

        const chunk = frame.chunk
        if (!chunk || chunk.type !== 'reasoning-delta' || typeof chunk.text !== 'string') return

        // 维护「最近若干完整行 + 一个未完成行」的滚动窗口
        const st = tails.get(attemptId) ?? { pending: '', lines: [], stopped: false, tail: '', n: 0 }
        // 同一次尝试只中断一次：取消在下一个 chunk 边界才生效，
        // 不锁住的话后续 chunk 会继续命中，塞进十几条重复提醒。
        if (st.stopped) return
        const parts = (st.pending + chunk.text).split('\n')
        st.pending = parts.pop() ?? ''
        if (parts.length > 0) {
          st.lines.push(...parts)
          if (st.lines.length > 80) st.lines = st.lines.slice(-80)
        }
        // B 型判据要整段尾部，单独留一份（比行窗口长）
        st.tail = ((st.tail ?? '') + chunk.text).slice(-(rotationOpts.tailChars + 2000))
        st.n = (st.n ?? 0) + 1
        tails.set(attemptId, st)
        if (tails.size > 64) {
          const firstKey = tails.keys().next().value
          if (firstKey !== attemptId) tails.delete(firstKey)
        }

        let run = 0
        for (let i = st.lines.length - 1; i >= 0; i -= 1) {
          const l = String(st.lines[i] ?? '').trim()
          if (!l) continue
          if (isRitual(l)) run += 1
          else break
        }

        // B 型：每 16 个 chunk 看一次尾窗（每 chunk 都算太贵）
        let rotation = null
        if (rotationGuard && run < interruptMinRun && st.n % 16 === 0) {
          const rs = rotationScore(st.tail, rotationOpts)
          if (rs.hit) rotation = rs
        }

        // 第三种形态：行内堆叠——所有「好。」塞在同一行里用空格分隔，
        // 不产生换行，上面两条判据都抓不到（实测一行塞过几百个）。
        let inline = 0
        if (run < interruptMinRun && !rotation && st.pending.length > 200) {
          inline = (st.pending.match(/好\s*[。，、]/g) ?? []).length
        }

        // 第四种形态（0.6.0）：频次复读。用与投影层清洗同一把尺子看尾窗，
        // 专抓归一化后为空的形态（`（——）**）**`）——11-25 12:00 实录 1,094 行，
        // 旧的 run 计数恒为 0，一句都不算。每 4 个 chunk 算一次。
        let loopHit = 0
        if (run < interruptMinRun && !rotation && inline < interruptInlineMin && st.n % 4 === 0) {
          const tailLines = st.lines.slice(-40).map((s) => String(s ?? '').trim()).filter(Boolean)
          if (tailLines.length >= loopWindow) loopHit = findLoopLines(tailLines, loopCfg).length
        }

        if (run < interruptMinRun && !rotation && inline < interruptInlineMin && loopHit < interruptLoopMin) return

        const kind =
          run >= interruptMinRun
            ? `连续 ${run} 行确认句`
            : rotation
              ? `短句轮换(short=${rotation.shortShare.toFixed(2)},top=${rotation.topShare.toFixed(2)},seg=${rotation.segments})`
              : loopHit >= interruptLoopMin
                ? `频次复读（尾窗 ${loopHit} 行重复短行）`
                : `行内堆叠（单行 ${inline} 个「好。」）`

        const sid = attemptId.includes(':') ? attemptId.slice(0, attemptId.lastIndexOf(':')) : attemptId
        log(
          'info',
          `流式命中：${kind}（turn ${frame.turn ?? '?'} step ${frame.step ?? '?'}，${
            interruptOnLoop ? '将中断' : '仅观测'
          }）`,
        )
        if (!interruptOnLoop) return

        const now = Date.now()
        if (now - (lastInterrupt.get(sid) ?? 0) < interruptCooldownMs) {
          log('info', '冷却期内，跳过本次中断')
          return
        }

        const agent = agents.get(sid)
        if (!agent || typeof agent.followup !== 'function' || typeof agent.cancel !== 'function') {
          log('warn', '拿不到可取消的 Agent（未登记），跳过中断')
          return
        }

        lastInterrupt.set(sid, now)
        st.stopped = true
        if (interruptFollowup) {
          try {
            agent.followup({
              // 落成 user/message 时必须带齐 role 和 id：
              // 缺 role → 上游反序列化 400；缺 id → 本地加载时报
              // "session event at seq N lacks an identified message"。两个都实测踩过。
              role: 'user',
              id: randomUUID(),
              content: [{ type: 'text', text: interruptMessage }],
              // 非 'user' 的 kind：这条是守卫自己说的话，不该被渲染成用户输入的正文。
              source: { kind: 'think-guard' },
            })
          } catch (error) {
            log('error', `followup 失败: ${String(error)}`)
          }
        }
        try {
          agent.cancel({ kind: 'hook', reason: 'think-guard: reasoning repetition' }, { keepInbox: true })
        } catch (error) {
          log('error', `cancel 失败: ${String(error)}`)
        }
        log(
          'info',
          `已中断 turn ${frame.turn ?? '?'} step ${frame.step ?? '?'}${interruptFollowup ? '，并排入续写提醒' : '，不追加提醒'}`,
        )
      } catch (error) {
        try {
          ctx.logger?.warn?.(`think-guard: 流式检测失败（已跳过）: ${String(error)}`)
        } catch {}
      }
    })
    log(
      'info',
      `流式检测已注册（连续 >= ${interruptMinRun} 行确认句命中；中断 ${
        interruptOnLoop ? `开（冷却 ${Math.round(interruptCooldownMs / 1000)}s）` : '关，仅观测'
      }）`,
    )
  } catch (error) {
    log('error', `注册 agent/assistant-stream 失败: ${String(error)}`)
  }
}

// 供离线脚本 / 单元测试复用同一套判据，保证「清理脚本」和「运行时守卫」用一把尺子。
export { scanStuck }


// 供离线测试使用（宿主加载时忽略多余导出）
export { cleanMessages, cleanThinking, cleanBlock, findLoopLines, findRepeatLines, readMask, lineKeyMatch, LOOP_KEY_JUNK, MASK_PATH, LOOP_DEFAULTS }
