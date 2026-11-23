const topics = [
  { match: /停办|暂停|恢复办理|停机|停服|临时关闭/, name: '服务调整',
    angle: '哪些业务受影响，暂停前后怎么安排？',
    checks: ['核对暂停和恢复时间，以及适用地区、网点和业务范围。', '核对停办期间的线上渠道、替代网点或延期安排。'] },
  { match: /考试|统考|报名|招生|招考|准考证|志愿|录取|成考/, name: '报考安排',
    angle: '谁需要关注，下一步要准备什么？',
    checks: ['核对考试或报名年份、适用考生和官方时间表。', '核对报名入口、所需材料和逾期处理方式。'] },
  { match: /申领|申请|资格|条件|补贴|缴费|提取|政策|政策调整/, name: '资格与流程',
    angle: '谁符合条件，去哪里申请？',
    checks: ['核对适用对象、地区、资格条件和生效日期。', '核对办理入口、材料、费用及受理时限。'] },
];
const general = { name: '办事提醒', angle: '这件事影响谁，具体怎么处理？',
  checks: ['核对发布单位、适用地区、人群和最新版本。', '核对办理入口、关键时间、材料与咨询方式。'] };
const relevant = /公积金|政务|社保|医保|户籍|居住证|补贴|缴费|办事|办理|报名|考试|统考|招考|招生|录取|准考证|志愿|成考|车管|出入境|不动产/;
const normalized = value => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
const bySource = { notice: '手动提供的线索', activity: '头条创作活动', hotspot: '头条热点', article: '本账号已发布文章' };
const sourcePriority = { notice: 16, activity: 12, hotspot: 8, article: 4 };
const lists = {
  activity: 'https://mp.toutiao.com/profile_v4/activity/task-list',
  hotspot: 'https://mp.toutiao.com/profile_v4/activity/hot-spot',
};

export const DEFAULT_TOPIC_RULES = topics;
export const DEFAULT_RELEVANT_FILTER = relevant;
export const GENERAL_TOPIC_RULE = general;

export function topicSourceUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const clean = new URLSearchParams();
    for (const key of ['id', 'article_id', 'content_id', 'forum_id', 'activity_id', 'task_id']) {
      const id = url.searchParams.get(key);
      if (/^\d{1,32}$/.test(id || '')) clean.set(key, id);
    }
    url.search = clean.toString();
    url.hash = '';
    return url.href.length <= 500 ? url.href : null;
  } catch { return null; }
}

export function makeTopicCards({
  notices = [], activity = [], hotspot = [], articles = [],
  filter = DEFAULT_RELEVANT_FILTER, customTopics = DEFAULT_TOPIC_RULES, generalRule = GENERAL_TOPIC_RULE,
} = {}) {
  const cards = new Map();
  const ruleList = Array.isArray(customTopics) ? customTopics : DEFAULT_TOPIC_RULES;
  const fallbackRule = generalRule || GENERAL_TOPIC_RULE;
  for (const [kind, items] of Object.entries({ notice: notices, activity, hotspot, article: articles })) {
    for (const item of items) {
      const title = typeof item.title === 'string' ? item.title.trim().slice(0, 180) : '';
      if (!title || (kind !== 'notice' && filter && !filter.test(title))) continue;
      const itemUrl = topicSourceUrl(item.url);
      const url = itemUrl || lists[kind];
      if (!url) continue;
      const key = normalized(title);
      if (!key) continue;
      const rule = ruleList.find(topic => topic.match.test(title)) || fallbackRule;
      const source = { kind, label: bySource[kind] + (itemUrl ? '' : '列表'), title, url, date: item.date || null };
      const card = cards.get(key);
      if (card) {
        if (!card.sources.some(entry => entry.kind === kind && entry.url === url)) card.sources.push(source);
        continue;
      }
      const priority = sourcePriority[kind] + Number(rule !== fallbackRule) * 2 + Number(/\d{1,2}月|\d{4}年|截止/.test(title));
      cards.set(key, { key, title, category: rule.name, angle: rule.angle, checks: rule.checks, priority, sources: [source] });
    }
  }
  return [...cards.values()].sort((a, b) => b.priority - a.priority)
    .map(({ priority, ...card }) => ({ ...card, fromPriorWork: card.sources.some(source => source.kind === 'article') }));
}
