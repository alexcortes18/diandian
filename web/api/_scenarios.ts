// Talk scenarios: pure data, no Node imports. Used by /api/talk and by the Talk screen.
// Traditional characters, Taiwan usage. Levels: 0 Novice 1 · 1 Novice 2 · 2 Level 1 · 3 Level 2.
import type { Scenario } from '../src/engine/types.js';

export const SCENARIOS: Scenario[] = [
  {
    key: 'ordering-bubble-tea',
    title: 'Order bubble tea',
    titleZh: '點飲料',
    level: 0,
    goal: 'Order a drink with your size, sugar and ice level, and pay.',
    opening: '你好！請問要喝什麼？',
    words: ['珍珠奶茶', '大杯', '中杯', '甜度', '半糖', '冰塊', '少冰', '多少錢', '外帶', '內用'],
  },
  {
    key: 'night-market',
    title: 'Night market snacks',
    titleZh: '逛夜市',
    level: 0,
    goal: 'Ask what a snack is, how much it costs, and buy two.',
    opening: '來喔！要不要吃雞排？很好吃喔！',
    words: ['這個', '什麼', '好吃', '辣', '不要', '兩個', '一共', '便宜', '小吃', '謝謝'],
  },
  {
    key: 'convenience-store',
    title: 'At the convenience store',
    titleZh: '在便利商店',
    level: 0,
    goal: 'Buy something, say whether you need a bag, and pay with your card.',
    opening: '歡迎光臨！要不要袋子？',
    words: ['便利商店', '袋子', '悠遊卡', '發票', '載具', '加熱', '咖啡', '找錢', '收據', '刷卡'],
  },
  {
    key: 'mrt-and-taxi',
    title: 'MRT and taxi',
    titleZh: '搭捷運、坐計程車',
    level: 1,
    goal: 'Ask how to get to Taipei 101 and tell the taxi driver where to go.',
    opening: '你好，你要去哪裡？',
    words: ['捷運', '計程車', '站', '轉車', '出口', '到', '多久', '左轉', '右轉', '停'],
  },
  {
    key: 'asking-directions',
    title: 'Ask for directions',
    titleZh: '問路',
    level: 1,
    goal: 'Find the nearest bank and understand left, right and straight on.',
    opening: '你好，需要幫忙嗎？',
    words: ['請問', '附近', '銀行', '怎麼走', '一直走', '對面', '旁邊', '遠', '近', '路口'],
  },
  {
    key: 'restaurant',
    title: 'Eat at a restaurant',
    titleZh: '在餐廳吃飯',
    level: 1,
    goal: 'Get a table for two, order two dishes and ask for the bill.',
    opening: '歡迎光臨！請問幾位？',
    words: ['幾位', '菜單', '點菜', '推薦', '牛肉麵', '不要太辣', '飲料', '買單', '好吃', '服務生'],
  },
  {
    key: 'weekend-small-talk',
    title: 'Small talk about the weekend',
    titleZh: '聊週末',
    level: 1,
    goal: 'Say what you did last weekend and ask what your friend did.',
    opening: '週末過得怎麼樣？你做了什麼？',
    words: ['週末', '昨天', '朋友', '看電影', '爬山', '休息', '好玩', '累', '一起', '下次'],
  },
  {
    key: 'making-plans',
    title: 'Make plans with a friend',
    titleZh: '跟朋友約時間',
    level: 2,
    goal: 'Agree on a day, a time and a place to meet for dinner.',
    opening: '欸，這個星期五晚上你有空嗎？要不要一起吃飯？',
    words: ['有空', '星期', '幾點', '見面', '約', '地方', '可以', '沒問題', '改天', '不見不散'],
  },
  {
    key: 'doctor-pharmacy',
    title: 'At the clinic or pharmacy',
    titleZh: '看醫生、去藥局',
    level: 2,
    goal: 'Describe a cold (headache, sore throat, fever) and ask how to take the medicine.',
    opening: '你好，你哪裡不舒服？',
    words: ['不舒服', '感冒', '頭痛', '喉嚨痛', '發燒', '咳嗽', '藥', '一天三次', '飯後', '健保卡'],
  },
  {
    key: 'renting-apartment',
    title: 'Rent an apartment',
    titleZh: '租房子',
    level: 3,
    goal: 'Ask about rent, deposit, what is included and when you can move in.',
    opening: '你好，你是來看房子的嗎？這間套房一個月一萬二。',
    words: ['租', '房租', '押金', '套房', '房東', '水電費', '網路', '家具', '搬進來', '合約'],
  },
];

export function findScenario(key: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.key === key);
}
