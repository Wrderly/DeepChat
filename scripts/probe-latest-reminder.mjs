#!/usr/bin/env node
/**
 * 复现 docs/deepseek-web-prompt.md 中的实测结论：DeepSeek 的 latest_reminder 契约。
 *
 *   node scripts/probe-latest-reminder.mjs             # 全部用例（默认）
 *   node scripts/probe-latest-reminder.mjs validation  # 只看 400 校验规则
 *   node scripts/probe-latest-reminder.mjs prior       # 仅基线：不带 reminder
 *
 * 凭据顺序：环境变量 DEEPSEEK_API_KEY → 本机 ~/.dsh/.credentials.yaml。
 * 只读凭据，不打印。会向 api.deepseek.com 发起少量极短请求（费用可忽略）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MODEL = process.env.PROBE_MODEL || 'deepseek-chat';
const BASE = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com';

function loadKey() {
  if (process.env.DEEPSEEK_API_KEY) {
    return process.env.DEEPSEEK_API_KEY;
  }
  const file = path.join(os.homedir(), '.dsh', '.credentials.yaml');
  try {
    const m = fs.readFileSync(file, 'utf8').match(/DEEPSEEK_API_KEY:\s*(\S+)/);
    if (m) {
      return m[1];
    }
  } catch {
    // 文件不存在或读不到时只依赖环境变量
  }
  throw new Error('缺少 DEEPSEEK_API_KEY（环境变量或 ~/.dsh/.credentials.yaml）');
}

const key = loadKey();

async function call(messages, maxTokens = 200) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens }),
  });
  const text = await res.text();
  let shown = text;
  try {
    const j = JSON.parse(text);
    shown = j.error ? JSON.stringify(j.error) : j.choices?.[0]?.message?.content ?? '';
  } catch {
    // 非 JSON 响应（如网关错误页）原样截断输出
  }
  return { status: res.status, body: String(shown).replace(/\s+/g, ' ').slice(0, 600) };
}

const R = (content) => ({ role: 'latest_reminder', content });
const U = (content) => ({ role: 'user', content });
const ASK_DATE = '用一行中文回答：今天是几月几日、星期几？只输出日期和星期。';

const cases = {
  '1 合法：注入生效': [R('2026-12-08,星期二,Shanghai,Web,中文'), U(ASK_DATE)],
  '2 伪造未来日期（2031-03-05 星期三）': [R('2031-03-05,星期三,Shanghai,Web,中文'), U(ASK_DATE)],
  '3 过去日期（2001-09-11 星期二）': [R('2001-09-11,星期二,Shanghai,Web,中文'), U(ASK_DATE)],
  '4 星期与语言不匹配 → 400': [R('2026-12-08,Monday,Shanghai,Web,中文'), U(ASK_DATE)],
  '5 字段不足 → 400': [R('hello'), U(ASK_DATE)],
  '6 未紧跟 user → 400': [R('2026-12-08,星期二,Shanghai,Web,中文'), { role: 'assistant', content: 'ok' }, U(ASK_DATE)],
  '7 system 日期优先于 reminder': [
    { role: 'system', content: '今天是2020年1月1日。' },
    R('2026-12-08,星期二,Shanghai,Web,中文'),
    U(ASK_DATE),
  ],
  '8 只有日期没有钟点': [R('2026-12-08,星期二,Shanghai,Web,中文'), U('现在几点几分？只根据你上下文里的信息回答；没有就说没有。')],
  '9 无 reminder（训练先验基线）': [U(ASK_DATE)],
  '10 地点为空（关闭地点开关时的形态）': [R('2026-12-08,星期二,,Web,中文'), U(ASK_DATE)],
  '11 platform=Desktop 是否被接受': [R('2026-12-08,星期二,Shanghai,Desktop,中文'), U(ASK_DATE)],
  '12 platform=App 是否被接受': [R('2026-12-08,星期二,Shanghai,App,中文'), U(ASK_DATE)],
};

const only = process.argv[2] || 'all';
const picked =
  only === 'prior'
    ? Object.entries(cases).filter(([k]) => k.startsWith('9'))
    : only === 'validation'
      ? Object.entries(cases).filter(([k]) => /^[456]/.test(k))
      : only === 'platform'
        ? Object.entries(cases).filter(([k]) => /^1[12]/.test(k))
        : Object.entries(cases);

for (const [name, messages] of picked) {
  try {
    const { status, body } = await call(messages);
    console.log(`### ${name} -> HTTP ${status}`);
    console.log(`    ${body}`);
  } catch (e) {
    console.log(`### ${name} -> ERR ${e.message}`);
  }
}
