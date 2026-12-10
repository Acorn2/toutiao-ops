import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTopicCards, topicSourceUrl } from '../workspace/topic-rules.js';

test('办事选题合并多来源和旧稿，保留独立年份、核查事项和真实链接', () => {
  const cards = makeTopicCards({
    notices: [{ title: '某市公积金暂停办理', url: 'https://example.gov.cn/notice/1?utm_source=feed' }],
    activity: [{ title: '某市公积金，暂停办理' }, { title: '新剧开播' }],
    hotspot: [{ title: '新年户籍业务办理', url: 'https://mp.toutiao.com/profile_v4/activity/forum-detail?forum_id=12&tracking=sample' }],
    articles: [{ title: '某市公积金暂停办理', url: 'https://www.toutiao.com/item/123/', date: '11-18 08:00' },
      { title: '某市2026年招考报名', url: 'https://www.toutiao.com/item/124/' },
      { title: '某市2027年招考报名', url: 'https://www.toutiao.com/item/125/' }],
  });
  assert.equal(cards.length, 4);
  assert.equal(cards[0].category, '服务调整');
  assert.equal(cards[0].fromPriorWork, true);
  assert.equal(cards[0].sources.length, 3);
  assert.equal(cards[0].sources[0].url, 'https://example.gov.cn/notice/1');
  assert.match(cards[0].checks[0], /恢复时间/);
  assert.equal(cards[1].sources[0].url, 'https://mp.toutiao.com/profile_v4/activity/forum-detail?forum_id=12');
  assert.ok(cards.slice(2).every(card => card.category === '报考安排'));
});

test('选题只接收可核查的 HTTPS 来源，过滤不可追溯旧稿和非办事热点', () => {
  assert.equal(topicSourceUrl('javascript:alert(1)'), null);
  assert.equal(topicSourceUrl('https://example.test:secret@example.org/'), null);
  assert.deepEqual(makeTopicCards({ articles: [{ title: '医保办理流程' }], hotspot: [{ title: '球赛看点' }] }), []);
});

test('支持自定义垂类选题规则与过滤正则，实现领域解耦', () => {
  const techTopics = [
    { match: /大模型|AI|开源|发布|算力/, name: 'AI 前沿',
      angle: '技术突破在哪里，对开发者有什么影响？',
      checks: ['核对模型开源许可与官方性能指标。', '核对复现门槛与部署环境要求。'] },
  ];
  const cards = makeTopicCards({
    hotspot: [{ title: '新一代开源大模型发布', url: 'https://mp.toutiao.com/profile_v4/activity/forum-detail?forum_id=88' }],
    filter: /大模型|AI|算力/,
    customTopics: techTopics,
  });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].category, 'AI 前沿');
  assert.match(cards[0].angle, /技术突破/);
  assert.equal(cards[0].sources[0].url, 'https://mp.toutiao.com/profile_v4/activity/forum-detail?forum_id=88');
});
