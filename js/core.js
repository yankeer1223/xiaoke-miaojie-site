/* 小可秒记 · 纯逻辑层（无 DOM、无 IndexedDB、无网络）
 * ================================================================
 * 这里只放"给什么算什么"的纯函数：解析、识别、时间范围、排序、分组、金额、统计聚合、
 * 本机偏好读写。界面层（js/app-v2.js）负责 DOM 与数据库，把数据传进来即可。
 *
 * 写法是 UMD：浏览器里是 window.MiaojiaCore，Node 里可以 require 来做单元测试。
 * 同一个函数只在这一处实现，app-v2.js 只做转发，避免两边逻辑漂移。
 * ================================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MiaojiaCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ---------- 常量 ---------- */
  // 记账侧没认出分类时的兜底
  const UNKNOWN_CAT = { name: '待分类', icon: '❓' };

  // 时间范围的合法值（明细页用 all/thisMonth/lastMonth，统计页多一个 week）
  const RANGES = ['all', 'today', 'week', 'thisMonth', 'lastMonth', 'day'];
  const RANGE_LABELS = { all: '全部', today: '今日', week: '本周', thisMonth: '本月', lastMonth: '上月', day: '指定日期' };

  const DAY_MS = 86400000;

  /* ---------- 文本 ---------- */
  // 安全转义（插入 HTML 文本或属性前统一走这里）
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 时间格式化：10月4日 12:30
  function fmtTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // 金额显示：整钱不带小数点，其余保留两位再去掉尾随 0
  function fmtAmount(n) {
    return Number(n).toFixed(2).replace(/\.00$/, '');
  }

  // 顺手记行内复制：完整内容按 标题 → 正文 / 清单项目 → 备注 拼接，跳过空项
  function noteCopyText(note) {
    const n = note || {};
    const items = Array.isArray(n.items)
      ? n.items.map((it) => ({
        text: String((it && it.text) || '').trim(),
        done: !!(it && it.done),
      })).filter((it) => it.text)
      : [];
    const explicitTitle = String(n.title || '').trim();
    const title = explicitTitle || String(n.text || '').trim();
    let body = explicitTitle ? String(n.text || '').trim() : '';
    if (body === '清单' && items.length) body = '';
    if (body === '提醒' && n.category === '提醒') body = '';
    const remark = n.remark != null
      ? String(n.remark || '').trim()
      : (Array.isArray(n.tags) ? n.tags.map(String).filter(Boolean).join('、') : '');
    const checklist = items.map((it) => `${it.done ? '☑' : '☐'} ${it.text}`).join('\n');
    return [title, body, checklist, remark].filter(Boolean).join('\n');
  }

  // 明细外层快捷复制只取独立正文；没有独立正文时不显示入口
  function noteBodyCopyText(note) {
    const n = note || {};
    if (!String(n.title || '').trim()) return '';
    const body = String(n.text || '').trim();
    if (body === '清单' && Array.isArray(n.items) && n.items.length) return '';
    if (body === '提醒' && n.category === '提醒') return '';
    return body;
  }

  /* ---------- 日期与范围 ---------- */
  // 这一天的 0 点，用来按天分组
  function dayKey(ts) {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  // 把用户选中的自然日与“当前时刻”组合：历史日期仍保留当下时分秒，排序更自然
  function combineDayAndTime(dayTs, nowTs) {
    const now = nowTs == null ? Date.now() : nowTs;
    const d = new Date(dayTs == null ? now : dayTs);
    const n = new Date(now);
    d.setHours(n.getHours(), n.getMinutes(), n.getSeconds(), n.getMilliseconds());
    return d.getTime();
  }

  // 某个月的 1 号 0 点
  function monthStart(ts) {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }

  // 本周的周一 0 点（国内习惯，周一为一周之始）
  function weekStart(ts) {
    const d = new Date(ts);
    const offset = (d.getDay() + 6) % 7;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset).getTime();
  }

  // 某个时间范围的起点和终点（都含）；all 的起点是 null，表示不设下限
  function rangeWindow(range, nowTs) {
    const now = nowTs == null ? Date.now() : nowTs;
    if (range === 'today') {
      const from = dayKey(now);
      return { from, to: from + DAY_MS - 1 };
    }
    if (range === 'day') {
      const from = dayKey(now && typeof now === 'object' ? now.from : now);
      const to = dayKey(now && typeof now === 'object' ? (now.to == null ? now.from : now.to) : now);
      return { from, to: to + DAY_MS - 1 };
    }
    if (range === 'week') {
      const from = weekStart(now);
      return { from, to: from + 7 * DAY_MS - 1 };
    }
    if (range === 'thisMonth') {
      const from = monthStart(now);
      const d = new Date(from);
      return { from, to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() - 1 };
    }
    if (range === 'lastMonth') {
      const d = new Date(now);
      const from = new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime();
      const d2 = new Date(from);
      return { from, to: new Date(d2.getFullYear(), d2.getMonth() + 1, 1).getTime() - 1 };
    }
    return { from: null, to: dayKey(now) + DAY_MS - 1 };
  }

  // 这条记录在不在选中的时间范围里
  function inRange(ts, range, nowTs) {
    if (!range || range === 'all') return true;
    const w = rangeWindow(range, nowTs);
    return ts >= w.from && ts <= w.to;
  }

  // 日期小标题：今天 / 昨天 / 前天 / 10月6日 周二
  function fmtDayLabel(ts, nowTs) {
    const d = new Date(ts);
    const now = nowTs == null ? Date.now() : nowTs;
    const days = Math.round((dayKey(now) - dayKey(ts)) / DAY_MS);
    if (days === 0) return '今天';
    if (days === 1) return '昨天';
    if (days === 2) return '前天';
    const week = '日一二三四五六'[d.getDay()];
    const nowD = new Date(now);
    if (d.getFullYear() === nowD.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 周${week}`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  }

  // 提醒时间的显示：今天 09:00 / 明天 09:00 / 10月8日 09:00
  function fmtRemind(ts, nowTs) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = nowTs == null ? Date.now() : nowTs;
    const pad = (n) => String(n).padStart(2, '0');
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const days = Math.round((dayKey(ts) - dayKey(now)) / DAY_MS);
    if (days === 0) return `今天 ${hm}`;
    if (days === 1) return `明天 ${hm}`;
    if (days === -1) return `昨天 ${hm}`;
    const nowD = new Date(now);
    if (d.getFullYear() === nowD.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }

  /* 到点、且还没弹过的提醒。
   * remindDone 是"已经弹过了"的标记，落在条目上——这样刷新页面不会重复弹，
   * 也不会因为页面一直开着就反复弹。 */
  function dueReminders(notes, nowTs) {
    const t = nowTs == null ? Date.now() : nowTs;
    return (notes || []).filter((n) => n && n.remindAt && !n.remindDone && n.remindAt <= t);
  }

  /* ---------- 分类识别 ---------- */
  function catsOfType(categories, type) {
    return (categories || []).filter((c) => (c.type || 'expense') === type);
  }

  /* 从备注里判断能否建议新建二级分类。
   * 只接受 2–6 个汉字或英文字母组成的短名称：
   * - 不猜长句，也不从句子中间抽词，避免「和同事喝奶茶」这类备注被误做成分类
   * - 数字、标点、空格、emoji 一律不触发
   * - 和父分类同名不触发
   * 返回值是清理后的名称；不适合时返回空字符串。 */
  function subcategoryCandidate(remark, parentName) {
    const text = String(remark == null ? '' : remark).trim();
    const parent = String(parentName == null ? '' : parentName).trim();
    if (!text || text === parent) return '';
    const chars = Array.from(text);
    if (chars.length < 2 || chars.length > 6) return '';
    if (!/^[\p{Script=Han}A-Za-z·]+$/u.test(text)) return '';
    return text;
  }

  // 根据文字匹配同类目里的分类；匹配不到返回 null（记账侧意味着待分类）
  // 取命中的最长关键词，避免「买菜」被「买」先抢走
  function matchCategory(text, categories, type) {
    let best = null;
    let bestLen = 0;
    for (const c of catsOfType(categories, type)) {
      for (const k of (c.keywords || [])) {
        if (k && text.includes(k) && k.length > bestLen) {
          best = c;
          bestLen = k.length;
        }
      }
    }
    return best;
  }

  /* ---------- 智能分叉解析（取最后一段数字为金额，其余文字进备注） ---------- */
  /* 中文输入法很容易打出全角符号和全角数字：＋８０００、－３２、１２．５
   * 不转成半角的话，整行会被当成"没有金额"→ 落成顺手记，用户会觉得"我明明写了 + 号" */
  function normalizeInput(s) {
    return String(s == null ? '' : s)
      .replace(/[＋﹢]/g, '+')
      .replace(/[－﹣−]/g, '-')
      .replace(/．/g, '.')
      .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
  }

  /* 收支兜底分类：写了「+」但认不出具体分类时，落这里而不是「待分类」
   * （待分类是给支出用的，收入混进去会不好处理） */
  function incomeFallbackName(categories) {
    const list = (categories || []).filter((c) => (c.type || 'expense') === 'expense' && c.kind === 'income');
    const other = list.find((c) => c.name === '其他收入');
    if (other) return other.name;
    return list.length ? list[0].name : '';
  }

  /* 解析一行输入：
   *   结尾带数字        → 记账（`咖啡 32`、`打车 12.5元`）
   *   带 + / - 号       → 明确指定收入 / 支出（`+8000 工资`、`-32 咖啡`、`工资 +8000`）
   *   没有数字          → 顺手记
   * 没写符号时看分类：命中的分类标了「收入类」就按收入算，
   * 所以「工资 8000」不用写 + 也知道是收入。
   */
  function parseInput(text, categories) {
    const trimmed = normalizeInput(text).trim();
    if (!trimmed) return null;

    let sign = '';
    let amount = 0;
    let remark = '';

    // 结尾的数字（可带正负号）：`咖啡 32`、`工资 +8000`、`32.5元`
    const tail = trimmed.match(/([+-])?\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块)?$/);
    // 开头的带符号数字：`+8000 工资`、`-32 咖啡`（这种结尾不是数字，上面那条匹配不到）
    const head = trimmed.match(/^([+-])\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块)?\s*(.*)$/);

    if (tail) {
      sign = tail[1] || '';
      amount = parseFloat(tail[2]);
      remark = trimmed.slice(0, tail.index).trim();
    } else if (head) {
      sign = head[1];
      amount = parseFloat(head[2]);
      remark = head[3].trim();
    } else {
      // 无金额 → 顺手记
      return { type: 'note', text: trimmed };
    }

    const cat = matchCategory(remark, categories, 'expense');
    const isIncome = sign === '+' ? true
      : sign === '-' ? false
        : !!(cat && cat.kind === 'income');
    const kind = isIncome ? 'income' : 'expense';

    let category = cat ? cat.name : '';
    if (!category) category = isIncome ? (incomeFallbackName(categories) || UNKNOWN_CAT.name) : UNKNOWN_CAT.name;
    const icon = cat ? cat.icon : (category === UNKNOWN_CAT.name ? UNKNOWN_CAT.icon : '📥');

    return {
      type: 'expense',   // 分支：记账（另一个分支是 note 顺手记）
      kind: kind,        // 收支
      amount: amount,
      remark: remark,
      category: category,
      autoCategory: category, // 系统自动认出来的分类，用来判断用户后来有没有改
      icon: icon,
      pending: kind === 'expense' && category === UNKNOWN_CAT.name, // 识别存疑 → 待分类兜底
    };
  }

  // 把解析结果整理成记账卡需要的数据
  // （无金额时用户手动切成记账，金额留空让他自己填，不能渲染成 undefined）
  function asExpenseData(parsed, categories) {
    if (parsed.type === 'expense') return parsed;
    const cat = matchCategory(parsed.text, categories, 'expense') || UNKNOWN_CAT;
    const kind = cat.kind === 'income' ? 'income' : 'expense';
    return {
      type: 'expense',
      kind: kind,
      amount: '',
      remark: parsed.text,
      category: cat.name,
      autoCategory: cat.name,
      icon: cat.icon,
      pending: kind === 'expense' && cat.name === UNKNOWN_CAT.name,
    };
  }

  // 记账那套分类里，只看收入类或只看支出类
  function catsOfKind(categories, kind) {
    return (categories || []).filter((c) => (c.type || 'expense') === 'expense' && (c.kind || 'expense') === kind);
  }

  /* ---------- 排序与分组 ---------- */
  // 某个分类在「分类管理」里的位置，找不到的排到最后
  function catSortIndex(name, type, categories) {
    const i = catsOfType(categories, type).findIndex((c) => c.name === name);
    return i < 0 ? 9999 : i;
  }

  // 两个列表共用的排序：按时间倒序 / 按分类（分类内部还是时间倒序）
  function sortByMode(list, mode, type, categories, catOf) {
    const arr = (list || []).slice();
    if (mode === 'category') {
      arr.sort((a, b) => catSortIndex(catOf(a), type, categories) - catSortIndex(catOf(b), type, categories) || b.date - a.date);
    } else {
      arr.sort((a, b) => b.date - a.date);
    }
    return arr;
  }

  // 按某个 key 分组（输入已排好序，所以组的先后顺序也是对的）
  function groupBy(list, keyOf) {
    const groups = [];
    (list || []).forEach((item) => {
      const key = keyOf(item);
      let g = groups.find((x) => x.key === key);
      if (!g) { g = { key, items: [] }; groups.push(g); }
      g.items.push(item);
    });
    return groups.map((g) => g.items);
  }

  /* ---------- 统计聚合 ---------- */
  // 汇总某个范围里的记账：支出 / 收入 / 结余 + 支出分类占比 + 每日趋势
  // 只统计 records 表（待分类和顺手记不计入），口径由调用方保证
  function summarize(records, range, nowTs) {
    const now = nowTs == null ? Date.now() : nowTs;
    const scope = range || 'all';
    const list = (records || []).filter((r) => inRange(r.date, scope, now));

    const result = {
      range: scope,
      count: list.length,
      expenseTotal: 0,
      incomeTotal: 0,
      balance: 0,
      byCategory: [],        // 支出分类（保留旧名字，兼容已有调用）
      byCategoryIncome: [],  // 收入分类
      byDay: [],
    };

    const expenseCats = new Map();
    const incomeCats = new Map();
    const dayTotals = new Map();

    list.forEach((r) => {
      const amount = Number(r.amount) || 0;
      const isIncome = r.kind === 'income'; // 收支字段用 kind，type 留给"记账/顺手记"这个分支
      if (isIncome) result.incomeTotal += amount;
      else result.expenseTotal += amount;

      const dk = dayKey(r.date);
      const day = dayTotals.get(dk) || { day: dk, expense: 0, income: 0 };
      if (isIncome) day.income += amount;
      else day.expense += amount;
      dayTotals.set(dk, day);

      // 支出 / 收入各自聚合，两个分母互不影响
      const name = r.category || '';
      const subcategory = String(r.subcategory || '').trim();
      const bucket = isIncome ? incomeCats : expenseCats;
      const category = bucket.get(name) || { amount: 0, subcategories: new Map() };
      category.amount += amount;
      category.subcategories.set(
        subcategory,
        (category.subcategories.get(subcategory) || 0) + amount
      );
      bucket.set(name, category);
    });

    result.balance = result.incomeTotal - result.expenseTotal;

    const catList = (map, total) => Array.from(map.entries())
      .map(([name, category]) => {
        const subcategories = Array.from(category.subcategories.entries())
          .map(([subcategory, amount]) => ({
            name: subcategory,
            amount,
            ratio: category.amount > 0 ? amount / category.amount : 0,
            isUnassigned: !subcategory,
          }))
          .sort((a, b) => {
            if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
            return b.amount - a.amount
              || String(a.name).localeCompare(String(b.name), 'zh');
          });
        return {
          name,
          amount: category.amount,
          ratio: total > 0 ? category.amount / total : 0,
          subcategories,
        };
      })
      .sort((a, b) => b.amount - a.amount || String(a.name).localeCompare(String(b.name), 'zh'));

    result.byCategory = catList(expenseCats, result.expenseTotal);
    result.byCategoryIncome = catList(incomeCats, result.incomeTotal);

    // 按天补零：范围内每天一根柱子，"全部"从最早一条记到today
    const w = rangeWindow(scope, now);
    let from = w.from;
    let to = w.to;
    if (from == null) {
      const days = Array.from(dayTotals.keys()).sort((a, b) => a - b);
      from = days.length ? days[0] : dayKey(now);
      to = dayKey(now);
    } else {
      to = dayKey(to);
    }
    const span = Math.round((to - from) / DAY_MS) + 1;
    if (span > 0 && span <= 400) {
      const filled = [];
      for (let i = 0; i < span; i++) {
        const dk = from + i * DAY_MS;
        filled.push(dayTotals.get(dk) || { day: dk, expense: 0, income: 0 });
      }
      result.byDay = filled;
    } else {
      // 跨度过长就不补零，只给有数据的天，免得一次渲染几千根柱子
      result.byDay = Array.from(dayTotals.values()).sort((a, b) => a.day - b.day);
    }

    return result;
  }

  // 每日支出图表的坐标范围、最高日和日均值。按自然日计算，零支出日也计入平均。
  function dayChartMetrics(days) {
    const list = Array.isArray(days) ? days : [];
    const values = list.map((d) => Math.max(0, Number(d.expense) || 0));
    const total = values.reduce((sum, value) => sum + value, 0);
    const max = values.reduce((value, current) => Math.max(value, current), 0);
    let axisMax = 0;
    if (max > 0) {
      const magnitude = Math.pow(10, Math.floor(Math.log10(max)));
      const ratio = max / magnitude;
      const factor = ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 5 ? 5 : 10;
      axisMax = factor * magnitude;
    }
    return {
      max,
      maxIndex: max > 0 ? values.indexOf(max) : -1,
      average: list.length ? total / list.length : 0,
      axisMax,
    };
  }

  /* ---------- 备份提醒 ---------- */
  // 只计算“该不该提醒”，不读存储，方便单测。
  function backupReminderState({
    lastBackupAt = 0,
    dirtyChanges = 0,
    recordCount = 0,
    noteCount = 0,
    lastReminderAt = 0,
    dismissedUntil = 0,
    now = Date.now(),
  } = {}) {
    const entryCount = Math.max(0, Number(recordCount) || 0)
      + Math.max(0, Number(noteCount) || 0);
    const hasData = entryCount > 0;
    const last = Math.max(0, Number(lastBackupAt) || 0);
    const changes = Math.max(0, Number(dirtyChanges) || 0);
    const ageDays = last ? Math.max(0, Math.floor((now - last) / 86400000)) : null;
    const neverBackedUp = hasData && !last && entryCount >= 5;
    const ageDue = hasData && !!last && now - last >= 7 * 86400000;
    const changesDue = hasData && changes >= 20;
    const needsBackup = neverBackedUp || ageDue || changesDue;
    const reason = changesDue ? 'changes' : (ageDue ? 'age' : (neverBackedUp ? 'never' : ''));
    const remindedToday = !!lastReminderAt && dayKey(lastReminderAt) === dayKey(now);
    const dismissed = Number(dismissedUntil) > now;
    return {
      entryCount,
      ageDays,
      needsBackup,
      canRemind: needsBackup && !remindedToday && !dismissed,
      reason,
    };
  }

  /* ---------- 月度预算 ---------- */
  function monthWindow(ts) {
    const d = new Date(ts == null ? Date.now() : ts);
    const from = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const to = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() - 1;
    const month = d.getMonth() + 1;
    return {
      from,
      to,
      key: `${d.getFullYear()}-${String(month).padStart(2, '0')}`,
      year: d.getFullYear(),
      month,
    };
  }

  function budgetMetric(spent, budget) {
    const used = Math.max(0, Number(spent) || 0);
    const limit = Math.max(0, Number(budget) || 0);
    const ratio = limit > 0 ? used / limit : 0;
    return {
      budget: limit,
      spent: used,
      ratio,
      percent: limit > 0 ? Math.round(ratio * 100) : 0,
      remaining: Math.max(0, limit - used),
      over: Math.max(0, used - limit),
      level: limit > 0 && ratio >= 1 ? 'over' : (limit > 0 && ratio >= 0.7 ? 'warn' : 'ok'),
    };
  }

  // 统计某个月的整月预算进度；分类预算只匹配当前仍存在的顶级支出分类。
  function monthlyBudgetProgress(records, categories, budget, monthTs) {
    const win = monthWindow(monthTs);
    const expenses = (records || []).filter((r) => r
      && r.kind !== 'income'
      && Number(r.date) >= win.from
      && Number(r.date) <= win.to);
    const topExpense = (categories || []).filter((c) => c
      && !c.parent
      && (c.type || 'expense') === 'expense'
      && (c.kind || 'expense') === 'expense');
    const byName = new Map(topExpense.map((c) => [c.name, c]));
    const byId = new Map(topExpense.map((c) => [c.id, c]));
    const spentByName = new Map();
    expenses.forEach((r) => {
      const name = r.category || '';
      spentByName.set(name, (spentByName.get(name) || 0) + (Number(r.amount) || 0));
    });
    const totalSpent = expenses.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const totalLimit = Math.max(0, Number(budget && budget.total) || 0);
    const configured = budget && Array.isArray(budget.categories) ? budget.categories : [];
    const seen = new Set();
    const categoryRows = [];
    configured.forEach((item) => {
      const id = item && item.categoryId;
      const amount = Math.max(0, Number(item && item.amount) || 0);
      const cat = byId.get(id);
      if (!cat || !amount || seen.has(id)) return;
      seen.add(id);
      const spent = spentByName.get(cat.name) || 0;
      categoryRows.push({
        categoryId: id,
        name: cat.name,
        icon: cat.icon || '',
        ...budgetMetric(spent, amount),
      });
    });
    categoryRows.sort((a, b) => (byName.get(a.name)?.order || 0) - (byName.get(b.name)?.order || 0));
    return {
      window: win,
      totalSpent,
      total: totalLimit > 0 ? budgetMetric(totalSpent, totalLimit) : null,
      categories: categoryRows,
    };
  }

  // 预算设置参考：最近最多 N 个完整自然月的月均支出；不含当前未结束月份。
  // 子分类已存成父分类名，天然汇总到父分类；收入和非正金额不计入，已删除分类不出现在分类行。
  function budgetHistoryAverages(records, categories, nowTs, maxMonths) {
    const now = new Date(nowTs == null ? Date.now() : nowTs);
    const currentStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const cap = Math.max(1, Math.min(12, Math.floor(Number(maxMonths) || 3)));
    const past = (records || []).filter((r) => r
      && r.kind !== 'income'
      && Number(r.amount) > 0
      && Number(r.date) < currentStart);
    if (!past.length) return { months: 0, total: 0, totalSpent: 0, categories: [] };

    const earliestTs = past.reduce((min, r) => Math.min(min, Number(r.date)), Infinity);
    const earliestDate = new Date(earliestTs);
    const earliestMonthStart = new Date(earliestDate.getFullYear(), earliestDate.getMonth(), 1).getTime();
    const earliestAllowed = new Date(now.getFullYear(), now.getMonth() - cap, 1).getTime();
    const windowStart = Math.max(earliestMonthStart, earliestAllowed);
    const windowDate = new Date(windowStart);
    const months = Math.max(0, (now.getFullYear() - windowDate.getFullYear()) * 12
      + (now.getMonth() - windowDate.getMonth()));
    if (!months) return { months: 0, total: 0, totalSpent: 0, categories: [] };

    const inWindow = past.filter((r) => Number(r.date) >= windowStart);
    const totalSpent = inWindow.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const topExpense = (categories || []).filter((c) => c
      && !c.parent
      && (c.type || 'expense') === 'expense'
      && (c.kind || 'expense') === 'expense');
    const spentByName = new Map();
    inWindow.forEach((r) => {
      const name = r.category || '';
      spentByName.set(name, (spentByName.get(name) || 0) + (Number(r.amount) || 0));
    });
    const categoryRows = topExpense.map((cat) => ({
      categoryId: cat.id,
      name: cat.name,
      icon: cat.icon || '',
      spent: spentByName.get(cat.name) || 0,
      order: cat.order || 0,
    })).filter((row) => row.spent > 0)
      .sort((a, b) => a.order - b.order)
      .map(({ order, ...row }) => ({
        ...row,
        average: row.spent / months,
      }));

    return {
      months,
      total: totalSpent / months,
      totalSpent,
      categories: categoryRows,
    };
  }

  // 本次支出让比例从节点以下跨到节点及以上时，只返回跨过的最高节点。
  function crossedBudgetNode(beforeSpent, afterSpent, budget, nodes) {
    const limit = Math.max(0, Number(budget) || 0);
    const before = Math.max(0, Number(beforeSpent) || 0);
    const after = Math.max(0, Number(afterSpent) || 0);
    if (!limit || after <= before) return null;
    const crossed = (Array.isArray(nodes) ? nodes : [])
      .map(Number)
      .filter((node) => Number.isFinite(node) && node > 0)
      .filter((node) => {
        const threshold = limit * node / 100;
        return before < threshold && after >= threshold;
      })
      .sort((a, b) => b - a);
    return crossed.length ? crossed[0] : null;
  }

  /* ---------- 本机偏好（只存"怎么看"，业务数据仍在 IndexedDB） ---------- */
  // 传一个 storage（浏览器里是 localStorage），测试时传假对象即可
  function createPrefs(storage) {
    const store = storage || null;

    function read(key) {
      try { return store ? store.getItem(key) : null; } catch (e) { return null; }
    }
    function write(key, value) {
      try { if (store) store.setItem(key, value); } catch (e) { /* 隐私模式就算了 */ }
    }
    function readList(key) {
      const raw = read(key);
      if (!raw) return [];
      try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr.map(String) : [];
      } catch (e) { return []; }
    }

    return {
      getSort(list) {
        return read('miaojia-sort-' + list) === 'category' ? 'category' : 'time';
      },
      hasSort(list) { return read('miaojia-sort-' + list) != null; },
      setSort(list, value) {
        write('miaojia-sort-' + list, value === 'category' ? 'category' : 'time');
      },

      getFilter(list) {
        const v = read('miaojia-filter-' + list);
        return RANGES.indexOf(v) > 0 ? v : 'all'; // 索引 0 是 all
      },
      hasFilter(list) { return read('miaojia-filter-' + list) != null; },
      setFilter(list, value) {
        write('miaojia-filter-' + list, RANGES.indexOf(value) >= 0 ? value : 'all');
      },

      // 折叠记忆：存被折叠起来的 groupKey 列表
      getCollapsed(list) { return readList('miaojia-collapse-' + list); },
      setCollapsed(list, keys) {
        const uniq = Array.from(new Set((keys || []).map(String)));
        write('miaojia-collapse-' + list, JSON.stringify(uniq));
      },
      clearCollapsed(list) { write('miaojia-collapse-' + list, '[]'); },

      getNotify() { return read('miaojia-notify') === 'on'; },
      setNotify(on) { write('miaojia-notify', on ? 'on' : 'off'); },

      // 零散的单值偏好（比如明细页上次看的是哪一类）
      getValue(key, fallback) {
        const v = read('miaojia-' + key);
        return v == null ? fallback : v;
      },
      setValue(key, value) { write('miaojia-' + key, String(value)); },
    };
  }

  return {
    UNKNOWN_CAT,
    RANGES,
    RANGE_LABELS,
    escapeHtml,
    fmtTime,
    fmtAmount,
    noteCopyText,
    noteBodyCopyText,
    dayKey,
    combineDayAndTime,
    monthStart,
    weekStart,
    rangeWindow,
    inRange,
    fmtDayLabel,
    fmtRemind,
    dueReminders,
    catsOfType,
    catsOfKind,
    subcategoryCandidate,
    normalizeInput,
    matchCategory,
    parseInput,
    asExpenseData,
    incomeFallbackName,
    catSortIndex,
    sortByMode,
    groupBy,
    summarize,
    dayChartMetrics,
    backupReminderState,
    monthWindow,
    budgetMetric,
    monthlyBudgetProgress,
    budgetHistoryAverages,
    crossedBudgetNode,
    createPrefs,
  };
});
