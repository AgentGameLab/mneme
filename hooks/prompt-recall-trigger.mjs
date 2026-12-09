// Single source of truth for the UserPromptSubmit recall population.
// The live hook and its evaluation-set builder both import this module.

const TRIVIAL_ACK_RE = /^(?:好的?|ok(?:ay)?|收到|谢谢|多谢|推进|继续|嗯+|行|可以|明白了?|了解|got it|thanks?|thank you|sure|yep)[\s\p{P}]*$/iu

const TRIGGERS = [
  // How-to / where-is / operations.
  /\bhow\s+(?:to|do|does|can)\b/i,
  /\bwhere\s+(?:is|are|do|does)\b/i,
  /\bwhat(?:'s| is)\s+the\s+(?:path|port|config|command|key|token|url|endpoint)\b/i,
  /怎么(?:启|跑|运行|开|连|装|配|改|修|登|连接|设置)/,
  /(?:在|放在|位于|装在)哪/,
  /如何(?:启动|运行|配置|连接|登录|使用|安装)/,

  // Memory-system diagnostics often state a symptom instead of using a
  // generic question phrase. Route those explicitly so recall can inspect
  // its own prior evidence.
  /\bmneme\b|个人记忆|长期记忆|跨项目记忆|记忆系统|记忆库|召回|注入/i,

  // Infrastructure / config nouns.
  /\b(?:path|port|token|api[\s_-]?key|env|environment|config|settings?)\b/i,
  /\b(?:daemon|service|process|script|binary|executable)\b/i,
  /\b(?:restart|start|stop|spawn|launch)\b/i,
  /(?:路径|目录|位置|端口|凭证|密钥|环境变量|配置|脚本|工具|命令|启动|重启|守护进程)/,
]

const DOMAIN_TRIGGERS = [
  /文案|文风|口播|剧情|世界观|台词|故事|叙事|润色|宣传语|商店页|包装文案|\b(?:copywriting|narrative|worldview|lore|tone)\b/i,
  /美术|画风|色调|配色|立绘|分镜|构图|场景|视觉|概念图|效果图|材质|\b(?:art\s*style|palette|visual|concept\s*art|storyboard)\b/i,
  /玩法|机制|关卡|数值|卡牌|棋门|织间|系统设计|游戏设计|命名|起名|定名|策略|战略|定位|路线图|受众|发行|宣发|\b(?:gameplay|mechanic|game\s*design|naming|strategy|roadmap)\b/i,
  /偏好|风格|口味|审美|原则|红线|标准|验收|要求|拍板|决定|\b(?:preference|aesthetic|guideline|standard)\b/i,
]

// UserPromptSubmit carries more than what the user typed. In Claude Code,
// background-agent reports arrive as <task-notification>, messages from other
// sessions as <cross-session-message>, and app notices get prepended as
// <system-reminder>. Recalling on the raw prompt means recalling on that
// wrapper text: on one store, 631 of 688 fast-path queries over two weeks were
// wrapper text, and those reports are dense with exactly the infrastructure
// nouns the triggers below look for.
//
// Returns '' when nothing user-authored remains. Known trade-off: a user who
// pastes text that itself starts with one of these tags gets no recall for it.
const NOT_USER_INPUT = /^<(task-notification|cross-session-message)\b/

export function userPromptText(raw) {
  if (!raw || typeof raw !== 'string') return ''
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  // An unterminated block (truncated upstream) would otherwise survive whole
  // and be sent as the query.
  if (NOT_USER_INPUT.test(text) || text.startsWith('<system-reminder')) return ''
  return text
}

export function shouldTriggerPromptRecall(prompt) {
  if (typeof prompt !== 'string' || !prompt || TRIVIAL_ACK_RE.test(prompt.trim())) return false
  if (prompt.length > 1500) return false
  return DOMAIN_TRIGGERS.some(re => re.test(prompt)) || (prompt.length >= 4 && TRIGGERS.some(re => re.test(prompt)))
}

const ASCII_WORD = /[a-z0-9]/

export function matchLocationsInPrompt(prompt, locations, { limit = 5 } = {}) {
  if (typeof prompt !== 'string' || limit <= 0) return []
  const text = prompt.normalize('NFKC').toLowerCase()
  const matches = new Map()
  for (const location of locations) {
    for (const value of [location.name, ...(location.aliases || [])]) {
      if (typeof value !== 'string') continue
      const key = value.normalize('NFKC').toLowerCase().trim()
      if (key.length < 2 || key.length <= (matches.get(location.name)?.length || 0)) continue
      const ascii = /^[\x00-\x7f]+$/.test(key)
      for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) {
        if (ascii && ((ASCII_WORD.test(key[0]) && ASCII_WORD.test(text[at - 1] || ''))
          || (ASCII_WORD.test(key.at(-1)) && ASCII_WORD.test(text[at + key.length] || '')))) continue
        matches.set(location.name, { location, length: key.length })
        break
      }
    }
  }
  return [...matches.values()].sort((a, b) => b.length - a.length).slice(0, limit).map(match => match.location)
}

// Automatic injection needs a query anchor in each hit. Several FTS results
// are not independent relevance evidence. Explicit semantic recall is unchanged.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const questionWords = new Set([
  'how', 'what', 'where', 'why', 'does', 'the', 'this', 'that', 'please',
  '看下', '看看', '为何', '这么', '这么多', '一下', '这个', '那个', '什么',
  '怎么', '如何', '哪里', '在哪', '帮我', '需要', '问题', '为什么', '现在', '可以', '是否', '请问',
])

export function selectPromptRecallHits(query, hits, maxVecDistance) {
  const normalized = String(query).normalize('NFKC').toLowerCase()
  const words = [...segmenter.segment(normalized)]
    .filter(part => part.isWordLike)
    .map(part => part.segment)
  // ICU can split domain words such as 端口 into single characters.
  const bigrams = [...normalized.matchAll(/\p{Script=Han}+/gu)].flatMap(([run]) => {
    const chars = [...run]
    return chars.slice(1).map((char, index) => chars[index] + char)
  })
  const terms = [...new Set([...words, ...bigrams])]
    .filter(term => [...term].length >= 2 && !questionWords.has(term))
  if (!terms.length) return []
  return hits.filter(hit => {
    if (hit.vec_distance != null && (
      !Number.isFinite(hit.vec_distance) || hit.vec_distance < 0 || hit.vec_distance > maxVecDistance
    )) return false
    const text = [hit.summary, ...(Array.isArray(hit.tags) ? hit.tags : []), hit.content]
      .filter(Boolean).join(' ').normalize('NFKC').toLowerCase()
    return terms.some(term => text.includes(term))
  })
}
